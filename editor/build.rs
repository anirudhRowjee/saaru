// The UI is embedded from web/dist. Without it saaru still builds (e.g. in CI),
// and the editor serves a page explaining how to build the UI.
fn main() {
    println!("cargo:rerun-if-changed=web/dist");
    if !std::path::Path::new("web/dist/index.html").exists() {
        println!("cargo:warning=editor/web/dist is missing, so --live-editor will have no UI: run `npm install && npm run build` in editor/web");
    }
}
