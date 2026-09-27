use crate::images;
use crate::r2::R2;
use crate::site::{self, Site};
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Multipart, Query, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use rust_embed::RustEmbed;
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;

pub struct AppState {
    pub site: Site,
    pub r2: Result<R2, String>,
    pub preview: crate::preview::Upstream,
    pub render: crate::Renderer,
}

type AppResult<T> = Result<T, ApiError>;

pub struct ApiError(StatusCode, String);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "error": self.1 }))).into_response()
    }
}

fn bad_request(msg: impl Into<String>) -> ApiError {
    ApiError(StatusCode::BAD_REQUEST, msg.into())
}

fn internal(msg: impl ToString) -> ApiError {
    ApiError(StatusCode::INTERNAL_SERVER_ERROR, msg.to_string())
}

const MAX_UPLOAD_BYTES: usize = 60 * 1024 * 1024;

pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/api/config", get(config))
        .route("/api/posts", get(list_posts))
        .route("/api/post", get(read_post).put(write_post))
        .route("/api/post/new", post(new_post))
        .route("/api/check-blocks", post(check_blocks))
        .route("/api/dirs", get(list_dirs))
        .route("/api/templates", get(list_templates))
        .route("/api/code-languages", get(code_languages))
        .route("/api/unused", get(unused_images))
        .route("/api/unused/delete", post(delete_unused))
        .route(
            "/api/upload",
            post(upload).layer(DefaultBodyLimit::max(MAX_UPLOAD_BYTES)),
        )
        .fallback(static_or_preview)
        .with_state(state)
}

async fn config(State(s): State<Arc<AppState>>) -> Json<serde_json::Value> {
    Json(json!({
        // Preview pages are served through the editor's own origin (see preview.rs).
        "preview_base": "",
        "r2_ready": s.r2.is_ok(),
        "r2_error": s.r2.as_ref().err(),
        "new_post_dir": s.site.editor.new_post_dir,
        "key_prefix": s.site.editor.key_prefix,
        "default_template": s.site.default_template,
    }))
}

async fn list_posts(State(s): State<Arc<AppState>>) -> AppResult<Json<Vec<site::PostSummary>>> {
    let s = s.clone();
    let posts = tokio::task::spawn_blocking(move || s.site.list_posts())
        .await
        .map_err(internal)?;
    Ok(Json(posts))
}

#[derive(Deserialize)]
struct PathQuery {
    path: String,
}

async fn read_post(State(s): State<Arc<AppState>>, Query(q): Query<PathQuery>) -> AppResult<Json<serde_json::Value>> {
    let file = s.site.post_path(&q.path).map_err(bad_request)?;
    let source = tokio::fs::read_to_string(&file)
        .await
        .map_err(|e| ApiError(StatusCode::NOT_FOUND, format!("can't read {}: {e}", q.path)))?;
    Ok(Json(json!({
        "path": q.path,
        "source": source,
        "preview_url": Site::preview_url(&q.path),
    })))
}

async fn write_post(State(s): State<Arc<AppState>>, Query(q): Query<PathQuery>, body: String) -> AppResult<Json<serde_json::Value>> {
    let file = s.site.post_path(&q.path).map_err(bad_request)?;
    if !file.exists() {
        return Err(bad_request(format!("{} doesn't exist", q.path)));
    }
    s.site
        .validate_post(&body)
        .map_err(|e| ApiError(StatusCode::UNPROCESSABLE_ENTITY, format!("not saved, saaru would fail on this post: {e}")))?;
    // Write in place (not via rename) so saaru's watcher sees a data change on this file.
    tokio::fs::write(&file, body.as_bytes()).await.map_err(internal)?;
    log::info!("saved {}", q.path);
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct CheckRequest {
    frontmatter: String,
    blocks: Vec<CheckBlock>,
    trailing: String,
}

#[derive(Deserialize)]
struct CheckBlock {
    raw: String,
    leading: String,
    /// What the editor would write for this block if it were edited
    serialized: String,
}

/// For each block: can the editor rewrite it without changing the rendered
/// page? Checked by rendering the whole post with saaru's renderer, with and
/// without the block swapped for the editor's version (whole posts, so
/// footnotes and link references resolve). Blocks that fail are edited as
/// raw source.
async fn check_blocks(State(s): State<Arc<AppState>>, Json(req): Json<CheckRequest>) -> AppResult<Json<Vec<bool>>> {
    let render = s.render.clone();
    let result = tokio::task::spawn_blocking(move || {
        let doc = |swap: Option<usize>| {
            let mut out = req.frontmatter.clone();
            for (i, b) in req.blocks.iter().enumerate() {
                out.push_str(&b.leading);
                out.push_str(if swap == Some(i) { &b.serialized } else { &b.raw });
            }
            out.push_str(&req.trailing);
            out
        };
        let original = normalize_html(&render(&doc(None)));
        req.blocks
            .iter()
            .enumerate()
            .map(|(i, b)| b.raw == b.serialized || normalize_html(&render(&doc(Some(i)))) == original)
            .collect::<Vec<_>>()
    })
    .await
    .map_err(internal)?;
    Ok(Json(result))
}

/// Collapse whitespace outside <pre> blocks; browsers render those runs the same.
fn normalize_html(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut rest = html;
    while !rest.is_empty() {
        let (text, pre) = match rest.find("<pre") {
            Some(start) => {
                let end = rest[start..].find("</pre>").map(|e| start + e + 6).unwrap_or(rest.len());
                (&rest[..start], &rest[start..end])
            }
            None => (rest, ""),
        };
        let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
        out.push_str(&collapsed.replace("> <", "><"));
        out.push_str(pre);
        rest = &rest[text.len() + pre.len()..];
    }
    out
}

async fn list_dirs(State(s): State<Arc<AppState>>) -> AppResult<Json<Vec<String>>> {
    let s = s.clone();
    Ok(Json(tokio::task::spawn_blocking(move || s.site.list_dirs()).await.map_err(internal)?))
}

/// Page templates in templates/, for the frontmatter form.
async fn list_templates(State(s): State<Arc<AppState>>) -> AppResult<Json<Vec<String>>> {
    let mut names: Vec<String> = std::fs::read_dir(&s.site.template_dir)
        .map_err(internal)?
        .filter_map(Result::ok)
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.ends_with(".jinja") || n.ends_with(".html"))
        .collect();
    names.sort();
    Ok(Json(names))
}

/// Languages used in code fences across the site, most used first.
async fn code_languages(State(s): State<Arc<AppState>>) -> AppResult<Json<Vec<String>>> {
    let s = s.clone();
    let sources = tokio::task::spawn_blocking(move || s.site.all_post_sources()).await.map_err(internal)?;
    Ok(Json(fence_languages(&sources)))
}

fn fence_languages(markdown: &str) -> Vec<String> {
    let mut counts: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for line in markdown.lines() {
        let t = line.trim_start();
        let Some(rest) = t.strip_prefix("```").or_else(|| t.strip_prefix("~~~")) else { continue };
        let lang: String = rest
            .trim()
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || "+#._-".contains(*c))
            .collect();
        if !lang.is_empty() {
            *counts.entry(lang.to_ascii_lowercase()).or_default() += 1;
        }
    }
    let mut langs: Vec<(String, usize)> = counts.into_iter().collect();
    langs.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    langs.into_iter().map(|(l, _)| l).collect()
}

#[derive(Deserialize)]
struct NewPost {
    title: String,
    slug: String,
    #[serde(default)]
    description: String,
    /// Folder under src/; "" for src/ itself
    #[serde(default)]
    dir: String,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    collections: Vec<String>,
}

async fn new_post(State(s): State<Arc<AppState>>, Json(req): Json<NewPost>) -> AppResult<Json<serde_json::Value>> {
    if req.title.trim().is_empty() {
        return Err(bad_request("title is required"));
    }
    if !site::valid_slug(&req.slug) {
        return Err(bad_request("slug may only use lowercase letters, digits and dashes"));
    }
    let dir = req.dir.trim_matches('/');
    let rel = if dir.is_empty() { format!("{}.md", req.slug) } else { format!("{dir}/{}.md", req.slug) };
    // post_path rejects '..' and anything outside src/ before a directory is created.
    let file = s.site.post_path(&rel).or_else(|e| {
        if dir.split('/').all(|seg| !seg.is_empty() && seg != "." && seg != "..") && !dir.starts_with('/') {
            std::fs::create_dir_all(s.site.src_dir.join(dir)).map_err(|e| e.to_string())?;
            s.site.post_path(&rel)
        } else {
            Err(e)
        }
    });
    let file = file.map_err(bad_request)?;
    let clean = |items: &[String]| -> Vec<String> {
        items.iter().map(|t| t.trim().to_string()).filter(|t| !t.is_empty()).collect()
    };
    let today = chrono::Local::now().format("%Y-%m-%d").to_string();
    let source = site::new_post_source(
        req.title.trim(),
        req.description.trim(),
        &today,
        &clean(&req.tags),
        &clean(&req.collections),
    );
    s.site.validate_post(&source).map_err(internal)?;
    // create_new: never overwrite an existing post.
    let mut f = tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&file)
        .await
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::AlreadyExists {
                ApiError(StatusCode::CONFLICT, format!("{rel} already exists"))
            } else {
                internal(e)
            }
        })?;
    tokio::io::AsyncWriteExt::write_all(&mut f, source.as_bytes()).await.map_err(internal)?;
    log::info!("[EDITOR] created {rel}");
    Ok(Json(json!({ "path": rel })))
}

/// Uploaded images that no post in src/ refers to any more.
async fn find_unused(s: &Arc<AppState>) -> AppResult<Vec<crate::r2::StoredObject>> {
    let r2 = s.r2.as_ref().map_err(|e| ApiError(StatusCode::SERVICE_UNAVAILABLE, format!("R2 isn't configured: {e}")))?;
    let objects = r2.list().await.map_err(|e| ApiError(StatusCode::BAD_GATEWAY, e))?;
    let s2 = s.clone();
    let sources = tokio::task::spawn_blocking(move || s2.site.all_post_sources()).await.map_err(internal)?;
    // Match on the key rather than the full URL, so posts that link the same
    // object through another domain (or r2.dev) still count as using it.
    Ok(objects.into_iter().filter(|o| !sources.contains(&o.key)).collect())
}

async fn unused_images(State(s): State<Arc<AppState>>) -> AppResult<Json<serde_json::Value>> {
    let unused = find_unused(&s).await?;
    Ok(Json(json!({ "images": unused })))
}

#[derive(Deserialize)]
struct DeleteRequest {
    keys: Vec<String>,
}

async fn delete_unused(State(s): State<Arc<AppState>>, Json(req): Json<DeleteRequest>) -> AppResult<Json<serde_json::Value>> {
    // Re-check against the posts right now: only delete keys that are still unused.
    let unused: std::collections::HashSet<String> = find_unused(&s).await?.into_iter().map(|o| o.key).collect();
    if let Some(k) = req.keys.iter().find(|k| !unused.contains(*k)) {
        return Err(ApiError(StatusCode::CONFLICT, format!("{k} is in use by a post (or doesn't exist), so nothing was deleted")));
    }
    let r2 = s.r2.as_ref().map_err(|e| ApiError(StatusCode::SERVICE_UNAVAILABLE, e.clone()))?;
    r2.delete(&req.keys).await.map_err(|e| ApiError(StatusCode::BAD_GATEWAY, e))?;
    Ok(Json(json!({ "deleted": req.keys.len() })))
}

#[derive(Deserialize)]
struct UploadQuery {
    post: String,
}

async fn upload(State(s): State<Arc<AppState>>, Query(q): Query<UploadQuery>, mut form: Multipart) -> AppResult<Json<serde_json::Value>> {
    let r2 = s.r2.as_ref().map_err(|e| ApiError(StatusCode::SERVICE_UNAVAILABLE, format!("R2 isn't configured: {e}")))?;
    let mut file: Option<(String, Bytes)> = None;
    while let Some(field) = form.next_field().await.map_err(|e| bad_request(e.to_string()))? {
        if field.name() == Some("file") {
            let name = field.file_name().unwrap_or("photo").to_string();
            let bytes = field.bytes().await.map_err(|e| bad_request(e.to_string()))?;
            file = Some((name, bytes));
        }
    }
    let (name, bytes) = file.ok_or_else(|| bad_request("no file field in upload"))?;

    let opts = images::Options { max_edge: s.site.editor.max_edge_px, jpeg_quality: s.site.editor.jpeg_quality };
    let started = std::time::Instant::now();
    let fname = name.clone();
    let processed = tokio::task::spawn_blocking(move || images::process(&bytes, &fname, &opts))
        .await
        .map_err(internal)?
        .map_err(|e| ApiError(StatusCode::UNPROCESSABLE_ENTITY, format!("{name}: {e}")))?;
    log::info!(
        "processed {name} -> {}x{} {} ({} KB) in {:?}",
        processed.width,
        processed.height,
        processed.ext,
        processed.bytes.len() / 1024,
        started.elapsed()
    );
    let url = r2.upload(&q.post, &name, &processed).await.map_err(|e| ApiError(StatusCode::BAD_GATEWAY, e))?;
    Ok(Json(json!({ "url": url, "width": processed.width, "height": processed.height })))
}

#[derive(RustEmbed)]
#[folder = "web/dist"]
#[allow_missing = true]
struct Assets;

/// The editor UI lives at `/` and `/assets/*`; everything else is saaru's site,
/// passed through for the preview pane.
async fn static_or_preview(State(s): State<Arc<AppState>>, req: axum::extract::Request) -> Response {
    let path = req.uri().path().to_string();
    if path == "/" {
        // Imgur refuses images on 127.0.0.1 pages, and the preview shares this
        // page's origin, so always use localhost.
        let host = req.headers().get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or("");
        if let Some(port) = host.strip_prefix("127.0.0.1:") {
            return axum::response::Redirect::temporary(&format!("http://localhost:{port}/")).into_response();
        }
        return match Assets::get("index.html") {
            Some(file) => ([(header::CONTENT_TYPE, "text/html; charset=utf-8")], file.data).into_response(),
            None => (
                StatusCode::NOT_FOUND,
                [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
                "<h1>The editor UI hasn't been built</h1><p>Run <code>npm install &amp;&amp; npm run build</code> in <code>editor/web</code>, then rebuild saaru.</p>",
            )
                .into_response(),
        };
    }
    if let Some(asset) = path.strip_prefix("/assets/").and_then(|p| Assets::get(&format!("assets/{p}"))) {
        return ([(header::CONTENT_TYPE, asset.metadata.mimetype().to_string())], asset.data).into_response();
    }
    s.preview.forward(req).await
}

#[cfg(test)]
mod tests {
    use super::{fence_languages, normalize_html};

    #[test]
    fn finds_fence_languages_most_used_first() {
        let md = "```rust\nx\n```\n\n```\nplain\n```\n```Python\n```\n  ~~~rust\n~~~\n```c++ {.numbered}\n```";
        assert_eq!(fence_languages(md), vec!["rust", "c++", "python"]);
    }

    #[test]
    fn normalizes_whitespace_but_not_code() {
        assert_eq!(normalize_html("<p>a\nb</p>\n<p>c</p>"), normalize_html("<p>a b</p><p>c</p>"));
        assert_ne!(normalize_html("<pre><code>a\nb</code></pre>"), normalize_html("<pre><code>a b</code></pre>"));
    }
}
