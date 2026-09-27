//! The travel-post editor behind `saaru --live-editor`.
//!
//! It reads and writes plain markdown in the site's src/ directory, and
//! uploads dropped photos to R2. saaru's --live-reload re-renders each post
//! as it's saved, and the editor's preview pane shows the result.
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

mod api;
mod images;
mod preview;
mod r2;
mod site;

/// Renders markdown to HTML exactly as saaru does.
pub type Renderer = Arc<dyn Fn(&str) -> String + Send + Sync>;

pub struct Options {
    /// The saaru site directory (containing src/, templates/ and .saaru.json)
    pub site: PathBuf,
    pub port: u16,
    /// saaru's live-reload server. The preview pane loads it through the
    /// editor's own origin, so the two panes can scroll together.
    pub preview_url: String,
    pub open_browser: bool,
    /// saaru's renderer, used to check the editor won't change how a block renders
    pub render: Renderer,
}

/// Run the editor server until the process exits. Blocks the calling thread.
pub fn run(opts: Options) -> Result<(), String> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .thread_name("saaru-edit")
        .enable_all()
        .build()
        .map_err(|e| format!("couldn't start the editor runtime: {e}"))?;
    runtime.block_on(serve(opts))
}

async fn serve(opts: Options) -> Result<(), String> {
    let site = site::Site::open(&opts.site)?;
    // Secrets come from the environment, or a .env in the site or current directory.
    let _ = dotenvy::from_path(site.root.join(".env"));
    let _ = dotenvy::dotenv();

    let r2 = r2::R2::from_env(&site.editor).await;
    match &r2 {
        Ok(_) => log::info!("[EDITOR] R2 ready; photos go to bucket {:?}", site.editor.r2_bucket.as_deref().unwrap_or("")),
        Err(e) => log::warn!("[EDITOR] R2 not configured, photo uploads are disabled: {e}"),
    }

    let state = Arc::new(api::AppState {
        site,
        r2,
        preview: preview::Upstream::new(&opts.preview_url)?,
        render: opts.render,
    });

    // Localhost only: the editor can write files and spend R2 credentials.
    let addr = SocketAddr::from(([127, 0, 0, 1], opts.port));
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .map_err(|e| format!("can't listen on {addr}: {e}"))?;
    // localhost rather than 127.0.0.1: Imgur refuses images on 127.0.0.1 pages.
    let url = format!("http://localhost:{}/", opts.port);
    log::info!("[EDITOR] Editing posts at {url}");
    if opts.open_browser && cfg!(target_os = "macos") {
        let _ = std::process::Command::new("open").arg(&url).spawn();
    }
    axum::serve(listener, api::router(state)).await.map_err(|e| e.to_string())
}
