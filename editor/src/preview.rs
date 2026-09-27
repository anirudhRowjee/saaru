// The preview pane loads saaru's pages through the editor's own server, so
// they share its origin and the editor can scroll the preview in step with
// the text. Every path the editor doesn't serve itself (posts, /static,
// saaru's live-reload channel) is passed through to saaru untouched.
use axum::body::Body;
use axum::extract::Request;
use axum::http::{header, HeaderValue, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use hyper_util::client::legacy::{connect::HttpConnector, Client};
use hyper_util::rt::TokioExecutor;

pub struct Upstream {
    client: Client<HttpConnector, Body>,
    authority: axum::http::uri::Authority,
}

impl Upstream {
    pub fn new(url: &str) -> Result<Upstream, String> {
        let uri: Uri = url.parse().map_err(|e| format!("bad preview URL {url:?}: {e}"))?;
        match (uri.scheme_str(), uri.authority()) {
            (Some("http"), Some(authority)) => Ok(Upstream {
                client: Client::builder(TokioExecutor::new()).build_http(),
                authority: authority.clone(),
            }),
            _ => Err(format!("preview URL must be http://host:port, got {url:?}")),
        }
    }

    pub async fn forward(&self, mut req: Request) -> Response {
        let path = req.uri().path_and_query().map(|p| p.as_str()).unwrap_or("/").to_string();
        let uri = Uri::builder()
            .scheme("http")
            .authority(self.authority.clone())
            .path_and_query(path)
            .build();
        let Ok(uri) = uri else {
            return StatusCode::BAD_REQUEST.into_response();
        };
        *req.uri_mut() = uri;
        req.headers_mut()
            .insert(header::HOST, HeaderValue::from_str(self.authority.as_str()).unwrap());
        match self.client.request(req).await {
            // Streamed through untouched (the live-reload long-poll stays open).
            Ok(res) => res.map(Body::new),
            Err(e) => (
                StatusCode::BAD_GATEWAY,
                format!("saaru's live-reload server isn't reachable at {} ({e})", self.authority),
            )
                .into_response(),
        }
    }
}
