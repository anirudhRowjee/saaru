// The saaru site on disk: its config, safe path handling inside src/, and
// checks that stop the editor from writing a post saaru would crash on.
use gray_matter::{engine::YAML, Matter};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};

/// The `"editor"` block of `.saaru.json`. saaru itself ignores it.
#[derive(Deserialize, Debug, Clone)]
#[serde(default)]
pub struct EditorConfig {
    pub r2_bucket: Option<String>,
    pub public_base_url: Option<String>,
    pub key_prefix: String,
    pub max_edge_px: u32,
    pub jpeg_quality: u8,
    /// Default folder (under src/) for new travel posts
    pub new_post_dir: String,
}

impl Default for EditorConfig {
    fn default() -> Self {
        EditorConfig {
            r2_bucket: None,
            public_base_url: None,
            key_prefix: "images".into(),
            max_edge_px: 2400,
            jpeg_quality: 85,
            new_post_dir: "blog/experiences".into(),
        }
    }
}

pub struct Site {
    pub root: PathBuf,
    pub src_dir: PathBuf,
    pub template_dir: PathBuf,
    pub default_template: Option<String>,
    pub editor: EditorConfig,
}

impl Site {
    pub fn open(root: &Path) -> Result<Site, String> {
        let root = root
            .canonicalize()
            .map_err(|e| format!("can't open site {}: {e}", root.display()))?;
        let src_dir = root
            .join("src")
            .canonicalize()
            .map_err(|_| format!("{} has no src/ directory", root.display()))?;
        let json: serde_json::Value = match std::fs::read_to_string(root.join(".saaru.json")) {
            Ok(s) => serde_json::from_str(&s).map_err(|e| format!(".saaru.json is not valid JSON: {e}"))?,
            Err(_) => serde_json::Value::Null,
        };
        let editor = match json.get("editor") {
            Some(v) => serde_json::from_value(v.clone()).map_err(|e| format!("bad \"editor\" block in .saaru.json: {e}"))?,
            None => EditorConfig::default(),
        };
        let default_template = json["metadata"]["templates"]["default"].as_str().map(String::from);
        Ok(Site {
            template_dir: root.join("templates"),
            src_dir,
            root,
            default_template,
            editor,
        })
    }

    /// Resolve a post path relative to src/, refusing anything that could
    /// escape it or that isn't a markdown file.
    pub fn post_path(&self, rel: &str) -> Result<PathBuf, String> {
        let rel_path = Path::new(rel);
        if rel.is_empty() || rel_path.extension().and_then(|e| e.to_str()) != Some("md") {
            return Err("path must name a .md file".into());
        }
        if !rel_path.components().all(|c| matches!(c, Component::Normal(_))) {
            return Err("path must be relative to src/ without '..'".into());
        }
        let full = self.src_dir.join(rel_path);
        // Symlinks could still point outside src/; check the real location.
        let real_parent = full
            .parent()
            .and_then(|p| p.canonicalize().ok())
            .ok_or_else(|| format!("directory for {rel} does not exist"))?;
        if !real_parent.starts_with(&self.src_dir) {
            return Err("path escapes src/".into());
        }
        if full.exists() {
            let real = full.canonicalize().map_err(|e| e.to_string())?;
            if !real.starts_with(&self.src_dir) {
                return Err("path escapes src/".into());
            }
        }
        Ok(full)
    }

    /// Where saaru's live-reload server serves the rendered post.
    pub fn preview_url(rel: &str) -> String {
        format!("/{}", Path::new(rel).with_extension("html").display())
    }

    /// Folders under src/ (relative, "" for src/ itself), for placing new posts.
    pub fn list_dirs(&self) -> Vec<String> {
        let mut dirs: Vec<String> = walkdir::WalkDir::new(&self.src_dir)
            .into_iter()
            .filter_map(Result::ok)
            .filter(|e| e.file_type().is_dir())
            .filter_map(|e| e.path().strip_prefix(&self.src_dir).ok().map(|p| p.to_string_lossy().into_owned()))
            .collect();
        dirs.sort();
        dirs
    }

    /// The text of every post, for finding which uploaded images are still used.
    pub fn all_post_sources(&self) -> String {
        let mut all = String::new();
        for entry in walkdir::WalkDir::new(&self.src_dir).into_iter().filter_map(Result::ok) {
            if entry.file_type().is_file() && entry.path().extension().and_then(|e| e.to_str()) == Some("md") {
                all.push_str(&std::fs::read_to_string(entry.path()).unwrap_or_default());
                all.push('\n');
            }
        }
        all
    }

    pub fn list_posts(&self) -> Vec<PostSummary> {
        let mut posts = Vec::new();
        for entry in walkdir::WalkDir::new(&self.src_dir).into_iter().filter_map(Result::ok) {
            let path = entry.path();
            if !entry.file_type().is_file() || path.extension().and_then(|e| e.to_str()) != Some("md") {
                continue;
            }
            let Ok(rel) = path.strip_prefix(&self.src_dir) else { continue };
            let source = std::fs::read_to_string(path).unwrap_or_default();
            let fm = parse_frontmatter(&source).ok().flatten().unwrap_or_default();
            posts.push(PostSummary {
                path: rel.to_string_lossy().into_owned(),
                title: fm.title,
                date: fm.date,
                tags: fm.tags.unwrap_or_default(),
                collections: fm.collections.unwrap_or_default(),
            });
        }
        posts.sort_by(|a, b| a.path.cmp(&b.path));
        posts
    }

    /// Everything saaru `unwrap()`s on while rendering a single post. A post
    /// that fails here would take down `saaru --live-reload`.
    pub fn validate_post(&self, source: &str) -> Result<(), String> {
        let fm = parse_frontmatter(source)?.ok_or("the post needs a --- frontmatter block ---")?;
        let template = fm.template.clone().or_else(|| self.default_template.clone());
        if let Some(t) = template {
            if !self.template_dir.join(&t).is_file() {
                return Err(format!("template {t:?} does not exist in templates/"));
            }
        }
        let rss = fm.tags.as_ref().is_some_and(|t| t.iter().any(|t| t == "publish_to_rss"));
        if let (true, Some(date)) = (rss, &fm.date) {
            chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d")
                .map_err(|_| format!("date {date:?} must be YYYY-MM-DD for RSS posts"))?;
        }
        Ok(())
    }
}

/// Mirrors saaru's `FrontMatter` (src/frontmatter.rs) so posts are checked
/// against exactly what saaru will deserialize.
#[derive(Deserialize, Default, Debug)]
#[allow(dead_code)] // fields are here so deserialization is checked, not all are read
pub struct FrontMatter {
    pub title: Option<String>,
    pub description: Option<String>,
    pub date: Option<String>,
    pub tags: Option<Vec<String>>,
    pub collections: Option<Vec<String>>,
    pub wip: Option<bool>,
    pub template: Option<String>,
    pub link: Option<String>,
    pub meta: Option<HashMap<String, String>>,
}

pub fn parse_frontmatter(source: &str) -> Result<Option<FrontMatter>, String> {
    let parsed = Matter::<YAML>::new().parse(source);
    match parsed.data {
        None => Ok(None),
        Some(data) => data
            .deserialize::<FrontMatter>()
            .map(Some)
            .map_err(|e| format!("frontmatter doesn't match what saaru expects: {e}")),
    }
}

#[derive(Serialize)]
pub struct PostSummary {
    pub path: String,
    pub title: Option<String>,
    pub date: Option<String>,
    pub tags: Vec<String>,
    pub collections: Vec<String>,
}

pub fn new_post_source(title: &str, description: &str, date: &str, tags: &[String], collections: &[String]) -> String {
    let q = |s: &str| serde_json::to_string(s).unwrap(); // JSON strings are valid YAML scalars
    let list = |key: &str, items: &[String]| {
        if items.is_empty() {
            String::new()
        } else {
            let lines: String = items.iter().map(|i| format!("  - {}\n", q(i))).collect();
            format!("{key}:\n{lines}")
        }
    };
    format!(
        "---\ntitle: {}\ndate: {date}\ndescription: {}\n{}{}---\n\n",
        q(title),
        q(description),
        list("collections", collections),
        list("tags", tags),
    )
}

pub fn valid_slug(slug: &str) -> bool {
    !slug.is_empty()
        && slug.len() <= 80
        && slug.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && !slug.starts_with('-')
}

#[cfg(test)]
mod tests {
    use super::*;

    fn site() -> (tempfile::TempDir, Site) {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("src/blog")).unwrap();
        std::fs::create_dir_all(dir.path().join("templates")).unwrap();
        std::fs::write(dir.path().join("templates/post.jinja"), "").unwrap();
        std::fs::write(
            dir.path().join(".saaru.json"),
            r#"{"metadata":{"templates":{"default":"post.jinja"}}}"#,
        )
        .unwrap();
        let site = Site::open(dir.path()).unwrap();
        (dir, site)
    }

    #[test]
    fn rejects_paths_outside_src() {
        let (dir, site) = site();
        assert!(site.post_path("blog/a.md").is_ok());
        assert!(site.post_path("../x.md").is_err());
        assert!(site.post_path("/etc/passwd.md").is_err());
        assert!(site.post_path("blog/../../x.md").is_err());
        assert!(site.post_path("blog/a.txt").is_err());
        assert!(site.post_path("missing/a.md").is_err());
        std::os::unix::fs::symlink(dir.path(), dir.path().join("src/escape")).unwrap();
        assert!(site.post_path("escape/x.md").is_err());
    }

    #[test]
    fn validates_like_saaru() {
        let (_dir, site) = site();
        assert!(site.validate_post("---\ntitle: ok\n---\nhi").is_ok());
        assert!(site.validate_post("no frontmatter").is_err());
        assert!(site.validate_post("---\ntitle: [unclosed\n---\n").is_err());
        assert!(site.validate_post("---\ntags: notalist\n---\n").is_err());
        assert!(site.validate_post("---\ntemplate: nope.jinja\n---\n").is_err());
        assert!(site
            .validate_post("---\ndate: June 2022\ntags:\n  - publish_to_rss\n---\n")
            .is_err());
    }

    #[test]
    fn new_post_frontmatter_is_valid() {
        let (_dir, site) = site();
        let tags = vec!["travel".to_string(), "photography".to_string()];
        let src = new_post_source("Hampi: \"boulders\"", "", "2026-09-25", &tags, &["travel".to_string()]);
        site.validate_post(&src).unwrap();
        let fm = parse_frontmatter(&src).unwrap().unwrap();
        assert_eq!(fm.title.as_deref(), Some("Hampi: \"boulders\""));
        assert_eq!(fm.collections.unwrap(), vec!["travel"]);
        assert_eq!(fm.tags.unwrap(), tags);
        // No tags or collections: the keys are left out entirely.
        let plain = new_post_source("Notes", "", "2026-09-25", &[], &[]);
        site.validate_post(&plain).unwrap();
        assert!(!plain.contains("tags") && !plain.contains("collections"));
    }
}
