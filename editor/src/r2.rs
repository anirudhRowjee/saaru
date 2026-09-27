// Uploading processed photos to Cloudflare R2 through its S3-compatible API.
// Client setup follows ~/projects/r2fs.
use crate::images::Processed;
use crate::site::EditorConfig;
use aws_sdk_s3::primitives::ByteStream;
use sha2::{Digest, Sha256};

pub struct R2 {
    client: aws_sdk_s3::Client,
    bucket: String,
    public_base_url: String,
    key_prefix: String,
}

impl R2 {
    /// Needs `r2_bucket` and `public_base_url` in the `.saaru.json` editor block,
    /// and ACCOUNT_ID / ACCESS_KEY_ID / ACCESS_KEY_SECRET in the environment or `.env`.
    pub async fn from_env(cfg: &EditorConfig) -> Result<R2, String> {
        let bucket = cfg.r2_bucket.clone().ok_or("set editor.r2_bucket in .saaru.json")?;
        let public_base_url = cfg
            .public_base_url
            .clone()
            .ok_or("set editor.public_base_url in .saaru.json")?;
        let env = |k: &str| std::env::var(k).map_err(|_| format!("set {k} in the environment or .env"));
        let (account_id, key_id, secret) = (env("ACCOUNT_ID")?, env("ACCESS_KEY_ID")?, env("ACCESS_KEY_SECRET")?);

        // R2_ENDPOINT points at another S3-compatible server (e.g. a local one for testing).
        let custom_endpoint = std::env::var("R2_ENDPOINT").ok();
        let endpoint = custom_endpoint
            .clone()
            .unwrap_or_else(|| format!("https://{account_id}.r2.cloudflarestorage.com"));
        log::info!("R2 endpoint {endpoint}");
        let config = aws_config::from_env()
            .endpoint_url(endpoint)
            .credentials_provider(aws_sdk_s3::config::Credentials::new(key_id, secret, None, None, "R2"))
            .region("auto")
            .load()
            .await;
        let s3_config = aws_sdk_s3::config::Builder::from(&config)
            .force_path_style(custom_endpoint.is_some())
            // R2 doesn't accept every checksum the SDK adds by default; only send required ones.
            .request_checksum_calculation(aws_sdk_s3::config::RequestChecksumCalculation::WhenRequired)
            .response_checksum_validation(aws_sdk_s3::config::ResponseChecksumValidation::WhenRequired)
            .build();
        Ok(R2 {
            client: aws_sdk_s3::Client::from_conf(s3_config),
            bucket,
            public_base_url: public_base_url.trim_end_matches('/').to_string(),
            key_prefix: cfg.key_prefix.trim_matches('/').to_string(),
        })
    }

    pub fn public_url(&self, key: &str) -> String {
        format!("{}/{key}", self.public_base_url)
    }

    /// Every object under the key prefix.
    pub async fn list(&self) -> Result<Vec<StoredObject>, String> {
        let mut out = Vec::new();
        let prefix = if self.key_prefix.is_empty() { String::new() } else { format!("{}/", self.key_prefix) };
        let mut pages = self
            .client
            .list_objects_v2()
            .bucket(&self.bucket)
            .prefix(prefix)
            .into_paginator()
            .send();
        while let Some(page) = pages.next().await {
            let page = page.map_err(|e| format!("listing R2 failed: {}", aws_sdk_s3::error::DisplayErrorContext(e)))?;
            for obj in page.contents() {
                let Some(key) = obj.key() else { continue };
                out.push(StoredObject {
                    url: self.public_url(key),
                    key: key.to_string(),
                    size: obj.size().unwrap_or(0).max(0) as u64,
                    last_modified: obj.last_modified().map(|t| t.to_string()),
                });
            }
        }
        Ok(out)
    }

    pub async fn delete(&self, keys: &[String]) -> Result<(), String> {
        use aws_sdk_s3::types::{Delete, ObjectIdentifier};
        for chunk in keys.chunks(1000) {
            let objects = chunk
                .iter()
                .map(|k| ObjectIdentifier::builder().key(k).build().map_err(|e| e.to_string()))
                .collect::<Result<Vec<_>, _>>()?;
            let delete = Delete::builder().set_objects(Some(objects)).quiet(true).build().map_err(|e| e.to_string())?;
            let out = self
                .client
                .delete_objects()
                .bucket(&self.bucket)
                .delete(delete)
                .send()
                .await
                .map_err(|e| format!("R2 delete failed: {}", aws_sdk_s3::error::DisplayErrorContext(e)))?;
            if let Some(err) = out.errors().first() {
                return Err(format!("R2 couldn't delete {}: {}", err.key().unwrap_or("?"), err.message().unwrap_or("unknown error")));
            }
            log::info!("[EDITOR] deleted {} unused images from R2", chunk.len());
        }
        Ok(())
    }

    /// Upload unless an identical image is already there; returns its public URL.
    pub async fn upload(&self, post: &str, filename: &str, photo: &Processed) -> Result<String, String> {
        let key = object_key(&self.key_prefix, post, filename, photo);
        let exists = self.client.head_object().bucket(&self.bucket).key(&key).send().await.is_ok();
        if exists {
            log::info!("{key} already in R2, skipping upload");
        } else {
            self.client
                .put_object()
                .bucket(&self.bucket)
                .key(&key)
                .body(ByteStream::from(photo.bytes.clone()))
                .content_type(photo.content_type)
                .cache_control("public, max-age=31536000, immutable")
                .send()
                .await
                .map_err(|e| format!("R2 upload failed: {}", aws_sdk_s3::error::DisplayErrorContext(e)))?;
            log::info!("uploaded {key} ({} KB)", photo.bytes.len() / 1024);
        }
        Ok(self.public_url(&key))
    }
}

#[derive(serde::Serialize)]
pub struct StoredObject {
    pub key: String,
    pub url: String,
    pub size: u64,
    pub last_modified: Option<String>,
}

/// `{prefix}/{post path}/{content hash}-{name}.{ext}`, e.g.
/// `images/blog/experiences/hampi/510787356d-img-0042.jpg`. The same image
/// always maps to the same key, so dropping it twice doesn't upload twice.
/// `post` is the post's path under src/ (the `.md` is dropped).
pub fn object_key(prefix: &str, post: &str, filename: &str, photo: &Processed) -> String {
    let hash = hex::encode(&Sha256::digest(&photo.bytes)[..5]);
    let stem = std::path::Path::new(filename)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("image");
    let name = sanitize(stem, 40);
    let name = if name.is_empty() { "image".to_string() } else { name };
    let post = post.strip_suffix(".md").unwrap_or(post);
    let mut parts: Vec<String> = Vec::new();
    if !prefix.is_empty() {
        parts.push(prefix.to_string());
    }
    parts.extend(post.split('/').map(|seg| sanitize(seg, 80)).filter(|seg| !seg.is_empty()));
    parts.push(format!("{hash}-{name}.{}", photo.ext));
    parts.join("/")
}

fn sanitize(s: &str, max: usize) -> String {
    let mut out = String::new();
    for c in s.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
        if out.len() >= max {
            break;
        }
    }
    out.trim_end_matches('-').to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn photo(bytes: &[u8]) -> Processed {
        Processed { bytes: bytes.to_vec(), ext: "jpg", content_type: "image/jpeg", width: 1, height: 1 }
    }

    #[test]
    fn keys_are_stable_and_clean() {
        let k = object_key("images", "blog/experiences/hampi-2026.md", "IMG_0042 (1).HEIC", &photo(b"abc"));
        assert_eq!(k, "images/blog/experiences/hampi-2026/ba7816bf8f-img-0042-1.jpg");
        assert_eq!(k, object_key("images", "blog/experiences/hampi-2026.md", "IMG_0042 (1).HEIC", &photo(b"abc")));
        assert_ne!(k, object_key("images", "blog/experiences/hampi-2026.md", "IMG_0042 (1).HEIC", &photo(b"abd")));
        assert_eq!(object_key("", "../Notes/p.md", "../../..", &photo(b"abc")), "notes/p/ba7816bf8f-image.jpg");
    }
}
