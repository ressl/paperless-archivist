use std::collections::{BTreeMap, HashSet};
use std::time::Duration;

use anyhow::{Context, Result, anyhow};
use archivist_core::DocumentPatch;
pub use archivist_core::{
    PaperlessCustomField, PaperlessDocumentSummary, PaperlessNamedEntity, PaperlessTag,
};
use bytes::Bytes;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderValue};
use secrecy::{ExposeSecret, SecretString};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use thiserror::Error;
use url::Url;

/// Typed surface for Paperless-ngx integration failures. The worker uses
/// `is_transient()` to decide whether a job should be retried with backoff
/// or marked permanent — this avoids substring matching on error text. See
/// `archivist-worker::classify_processing_failure`.
#[derive(Debug, Error)]
pub enum PaperlessError {
    /// Network-layer failure: DNS, TCP, TLS or socket close. Always transient.
    #[error("paperless network failure: {0}")]
    Network(String),

    /// Request timed out before Paperless answered. Always transient.
    #[error("paperless request timed out: {0}")]
    Timeout(String),

    /// Paperless returned a 5xx response. Treated as transient.
    #[error("paperless server error: status={status}, body={body}")]
    Server { status: u16, body: String },

    /// Paperless returned a 4xx response. Treated as permanent — a client
    /// fix (auth, payload, missing object) is needed before retrying.
    #[error("paperless client error: status={status}, body={body}")]
    Client { status: u16, body: String },

    /// Response shape or pagination violated an invariant. Permanent.
    #[error("paperless protocol violation: {0}")]
    Protocol(String),
}

impl PaperlessError {
    /// Whether the worker should retry this failure with backoff.
    pub fn is_transient(&self) -> bool {
        match self {
            Self::Network(_) | Self::Timeout(_) | Self::Server { .. } => true,
            Self::Client { .. } | Self::Protocol(_) => false,
        }
    }

    /// Build a typed error from an unsuccessful HTTP status. Any `5xx` —
    /// including non-standard codes such as Cloudflare 520/521/525 or
    /// 507/508 — is treated as a transient server error so the worker
    /// retries instead of mis-classifying it as permanent.
    ///
    /// A `404` is normally a permanent client error (the object is gone), but
    /// when Paperless is briefly unreachable — e.g. mid-restart after an
    /// OOMKill — the fronting gateway/proxy answers with a *gateway* 404 whose
    /// body is the Go `net/http` default `404 page not found`, not the DRF
    /// `{"detail":"Not found."}` a genuine missing object produces. That gateway
    /// 404 is transient, so we classify it as a server error and let the worker
    /// retry instead of permanently parking the job. See #245.
    fn from_status(status: u16, body: String) -> Self {
        if (500..600).contains(&status) || (status == 404 && is_gateway_not_found(&body)) {
            Self::Server { status, body }
        } else {
            Self::Client { status, body }
        }
    }
}

/// True when a 404 body looks like an infrastructure/gateway "not found"
/// (e.g. Go's `404 page not found`, or an HTML/empty error page) rather than a
/// genuine Paperless/DRF missing-object response, which is JSON carrying a
/// `detail` field. Conservative: only bodies that are clearly NOT a DRF error
/// are treated as gateway 404s, so real missing-object 404s stay permanent.
fn is_gateway_not_found(body: &str) -> bool {
    let trimmed = body.trim();
    if trimmed.eq_ignore_ascii_case("404 page not found") {
        return true;
    }
    // A genuine DRF 404 is JSON with a "detail" key; anything that does not
    // parse as such (plain text, HTML, empty) is treated as a gateway 404.
    match serde_json::from_str::<serde_json::Value>(trimmed) {
        Ok(value) => value.get("detail").is_none(),
        Err(_) => true,
    }
}

impl From<reqwest::Error> for PaperlessError {
    fn from(error: reqwest::Error) -> Self {
        if error.is_timeout() {
            Self::Timeout(error.without_url().to_string())
        } else if error.is_connect() || error.is_request() || error.is_body() {
            Self::Network(error.without_url().to_string())
        } else if let Some(status) = error.status() {
            let code = status.as_u16();
            if status.is_server_error() {
                Self::Server {
                    status: code,
                    body: error.without_url().to_string(),
                }
            } else {
                Self::Client {
                    status: code,
                    body: error.without_url().to_string(),
                }
            }
        } else {
            Self::Network(error.without_url().to_string())
        }
    }
}

/// Multiplier applied to the configured (JSON-tuned) request timeout to derive
/// the per-request budget for full-body original downloads. The base timeout is
/// sized for small JSON calls; a large scanned PDF streamed over a slow link
/// needs considerably more headroom before it should be considered transient.
const DOWNLOAD_TIMEOUT_MULTIPLIER: u32 = 10;
/// Fields of [`PaperlessDocumentSummary`] requested from document lists. #408
const DOCUMENT_SUMMARY_FIELDS: &str =
    "id,title,created,modified,tags,correspondent,document_type,original_file_name";

/// Hard ceiling on the size of a downloaded original. The body is streamed and
/// aborted once this is exceeded so a malicious or accidentally huge document
/// cannot exhaust worker memory. 128 MB covers real scanned PDFs while keeping
/// the OCR per-job memory peak within a 1 GiB worker at concurrency 2 (see the
/// calibration note in archivist-ocr). #283
const MAX_DOWNLOAD_BYTES: u64 = 128 * 1024 * 1024;

/// Cap for a proxied thumbnail. Paperless thumbnails are small WebP/PNG
/// renders (tens of KB); anything bigger is not a thumbnail. #445
pub const MAX_THUMBNAIL_BYTES: u64 = 4 * 1024 * 1024;

/// Cap for a proxied inline preview. The API buffers the body per request, so
/// this stays far below the worker's OCR download cap. #445
pub const MAX_PREVIEW_BYTES: u64 = 32 * 1024 * 1024;

/// A binary preview fetched from Paperless with a vetted content type. #445
#[derive(Debug, Clone)]
pub struct PaperlessPreview {
    pub bytes: Bytes,
    /// One of the allow-listed media types from [`preview_content_type`].
    pub content_type: &'static str,
}

/// Map an upstream Content-Type onto a fixed allow-list, so the proxy never
/// reflects an arbitrary (e.g. `text/html`) type into the Archivist origin.
/// Parameters and case are ignored. `allow_pdf` is false for thumbnails. #445
pub fn preview_content_type(raw: Option<&str>, allow_pdf: bool) -> Option<&'static str> {
    let essence = raw?.split(';').next()?.trim().to_ascii_lowercase();
    match essence.as_str() {
        "image/webp" => Some("image/webp"),
        "image/png" => Some("image/png"),
        "image/jpeg" => Some("image/jpeg"),
        "application/pdf" if allow_pdf => Some("application/pdf"),
        _ => None,
    }
}

/// Accumulate a streamed download chunk against the byte cap, returning the
/// updated running total or an error. Extracted so the bound is unit-testable
/// without a 250 MB transfer. #256.
fn accumulate_download_size(running_total: u64, chunk_len: u64, cap: u64) -> Result<u64> {
    let total = running_total.saturating_add(chunk_len);
    if total > cap {
        return Err(anyhow!(
            "Paperless original exceeds the {cap}-byte download cap"
        ));
    }
    Ok(total)
}

/// Resolve a pagination `next` link against the configured base URL. Only
/// the path and query are taken from `next`; scheme, host and port always come
/// from the configured base, because Paperless behind a TLS-terminating proxy
/// commonly advertises `http://internal-host/...` links. The path must stay
/// under the configured `<base>/api/` prefix, so a `next` link can never steer
/// the (token-bearing) client to another endpoint or host. #398
fn rebase_next_page_url(base_url: &Url, next: &str) -> Result<Url> {
    let parsed = Url::parse(next)
        .or_else(|_| base_url.join(next))
        .context("parse Paperless next page URL")?;
    let api_prefix = format!("{}/api/", base_url.path().trim_end_matches('/'));
    if !parsed.path().starts_with(&api_prefix) {
        return Err(PaperlessError::Protocol(format!(
            "Paperless pagination next URL left the API prefix {api_prefix}"
        ))
        .into());
    }
    let mut rebased = base_url.clone();
    rebased.set_path(parsed.path());
    rebased.set_query(parsed.query());
    rebased.set_fragment(None);
    Ok(rebased)
}

#[derive(Clone)]
pub struct PaperlessClient {
    base_url: Url,
    client: reqwest::Client,
    download_timeout: Duration,
}

impl PaperlessClient {
    pub fn archive_identity(&self) -> String {
        archivist_core::paperless_archive_identity(self.base_url.as_str())
            .expect("validated Paperless base URL")
    }

    pub fn new(base_url: &str, token: SecretString, timeout_seconds: u64) -> Result<Self> {
        archivist_core::paperless_archive_identity(base_url).map_err(|error| anyhow!(error))?;
        let mut base_url = Url::parse(base_url).context("parse Paperless base URL")?;
        if !base_url.path().ends_with('/') {
            base_url.set_path(&format!("{}/", base_url.path().trim_end_matches('/')));
        }

        let mut headers = HeaderMap::new();
        let auth = format!("Token {}", token.expose_secret());
        headers.insert(
            AUTHORIZATION,
            HeaderValue::from_str(&auth).context("build Paperless auth header")?,
        );
        headers.insert(ACCEPT, HeaderValue::from_static("application/json"));

        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(timeout_seconds))
            // Defense-in-depth against SSRF: never follow redirects. Paperless API
            // calls all use trailing-slash URLs so DRF does not 301 them; refusing
            // redirects stops a 3xx to a loopback/metadata address from being
            // chased after the base URL was validated (#177).
            .redirect(reqwest::redirect::Policy::none())
            // No connect-time IP-pinning: the DNS-rebinding TOCTOU is an
            // accepted residual risk for this operator-configured Paperless host
            // (the pinning resolver was reverted, see #183).
            .default_headers(headers)
            .build()
            .context("build Paperless HTTP client")?;

        let download_timeout =
            Duration::from_secs(timeout_seconds.saturating_mul(DOWNLOAD_TIMEOUT_MULTIPLIER as u64));

        Ok(Self {
            base_url,
            client,
            download_timeout,
        })
    }

    pub async fn test_connection(&self) -> Result<PaperlessStatus> {
        let mut url = self.url("api/documents/")?;
        url.query_pairs_mut().append_pair("page_size", "1");
        let target_url = url.to_string();
        let response = self
            .client
            .get(url)
            .send()
            .await
            .context("connect to Paperless")?;
        if !response.status().is_success() {
            let status = response.status();
            let hint = if matches!(status.as_u16(), 404..=406) {
                " Check that the Paperless Base URL points to the Paperless-ngx REST service and that the reverse proxy allows API requests with token authentication."
            } else {
                ""
            };
            return Err(anyhow!(
                "Paperless returned {status} for {target_url}.{hint}"
            ));
        }
        Ok(PaperlessStatus { ok: true })
    }

    pub async fn list_tags(&self) -> Result<Vec<PaperlessTag>> {
        self.get_catalog("api/tags/", |item: &PaperlessTag| item.id)
            .await
    }

    pub async fn list_correspondents(&self) -> Result<Vec<PaperlessNamedEntity>> {
        self.get_catalog("api/correspondents/", |item: &PaperlessNamedEntity| item.id)
            .await
    }

    pub async fn list_document_types(&self) -> Result<Vec<PaperlessNamedEntity>> {
        self.get_catalog("api/document_types/", |item: &PaperlessNamedEntity| item.id)
            .await
    }

    pub async fn list_custom_fields(&self) -> Result<Vec<PaperlessCustomField>> {
        self.get_catalog("api/custom_fields/", |item: &PaperlessCustomField| item.id)
            .await
    }

    /// List every document as a [`PaperlessDocumentSummary`] without its OCR
    /// `content` (see [`Self::document_summary_url`]). The inventory sync runs
    /// this every minute; it used to pull the complete OCR text of the whole
    /// archive although no list caller reads it. #408
    pub async fn list_documents(&self) -> Result<Vec<PaperlessDocumentSummary>> {
        self.get_paginated_url(self.document_summary_url()?, None)
            .await
    }

    /// List documents without their OCR `content`, for callers that only
    /// compare metadata, such as the consistency check. #386
    pub async fn list_documents_for_consistency(&self) -> Result<Vec<PaperlessDocumentSummary>> {
        self.list_documents().await
    }

    pub async fn list_documents_modified_since(
        &self,
        since: &str,
    ) -> Result<Vec<PaperlessDocumentSummary>> {
        let mut url = self.document_summary_url()?;
        url.query_pairs_mut().append_pair("modified__gt", since);
        self.get_paginated_url(url, None).await
    }

    /// `/api/documents/` restricted to the summary fields: `fields` limits the
    /// serializer on Paperless-ngx 2.x and `truncate_content` bounds the text
    /// on servers that ignore `fields`. Single-document `get_document` still
    /// returns the full `content`. #386, #408
    fn document_summary_url(&self) -> Result<Url> {
        let mut url = self.url("api/documents/")?;
        url.query_pairs_mut()
            .append_pair("page_size", "100")
            .append_pair("fields", DOCUMENT_SUMMARY_FIELDS)
            .append_pair("truncate_content", "true");
        Ok(url)
    }

    pub async fn get_document(&self, id: i32) -> Result<PaperlessDocumentDetail> {
        let url = self.url(&format!("api/documents/{id}/"))?;
        self.get_json(url).await
    }

    /// Download the document file. Despite the name, Paperless' `/download/`
    /// endpoint (without `original=true`) returns the archive PDF whenever one
    /// exists and the original upload otherwise, so the bytes may not match
    /// `original_file_name`; OCR classifies inputs by magic bytes. #405
    pub async fn download_original(&self, id: i32) -> Result<Bytes> {
        let url = self.url(&format!("api/documents/{id}/download/"))?;
        let (bytes, _) = self
            .download_capped(url, MAX_DOWNLOAD_BYTES, "original")
            .await?;
        Ok(bytes)
    }

    /// Fetch the Paperless thumbnail (`/thumb/`) for the review preview proxy.
    /// Capped at [`MAX_THUMBNAIL_BYTES`]; only allow-listed raster image
    /// types pass. #445
    pub async fn download_thumbnail(&self, id: i32) -> Result<PaperlessPreview> {
        let url = self.url(&format!("api/documents/{id}/thumb/"))?;
        let (bytes, content_type) = self
            .download_capped(url, MAX_THUMBNAIL_BYTES, "thumbnail")
            .await?;
        let content_type =
            preview_content_type(content_type.as_deref(), false).ok_or_else(|| {
                PaperlessError::Protocol(
                    "Paperless thumbnail has an unexpected content type".to_owned(),
                )
            })?;
        Ok(PaperlessPreview {
            bytes,
            content_type,
        })
    }

    /// Fetch the inline preview (`/preview/`: archive PDF, or the original
    /// when there is none) for the review preview proxy. Capped at
    /// [`MAX_PREVIEW_BYTES`], well below the OCR download cap, because the
    /// API buffers it per request. Only PDF and raster images pass. #445
    pub async fn download_preview(&self, id: i32) -> Result<PaperlessPreview> {
        let url = self.url(&format!("api/documents/{id}/preview/"))?;
        let (bytes, content_type) = self
            .download_capped(url, MAX_PREVIEW_BYTES, "preview")
            .await?;
        let content_type =
            preview_content_type(content_type.as_deref(), true).ok_or_else(|| {
                PaperlessError::Protocol(
                    "Paperless preview has an unsupported content type".to_owned(),
                )
            })?;
        Ok(PaperlessPreview {
            bytes,
            content_type,
        })
    }

    /// Stream a binary document endpoint into memory, enforcing `cap` both on
    /// the advertised Content-Length and on the bytes actually received, and
    /// return the upstream Content-Type alongside.
    async fn download_capped(
        &self,
        url: Url,
        cap: u64,
        label: &str,
    ) -> Result<(Bytes, Option<String>)> {
        // Override the JSON-tuned client timeout with a larger budget so big
        // originals streamed over slow links are not aborted prematurely.
        let response = self
            .client
            .get(url)
            .timeout(self.download_timeout)
            .send()
            .await
            .map_err(PaperlessError::from)?;
        let status = response.status();
        if !status.is_success() {
            let body = response.text().await.unwrap_or_default();
            return Err(PaperlessError::from_status(status.as_u16(), body).into());
        }
        // Reject early on an advertised oversize body, then stream and enforce
        // the cap as bytes arrive (Content-Length may be absent or lie), so we
        // never buffer an unbounded body in memory.
        if let Some(len) = response.content_length()
            && len > cap
        {
            return Err(anyhow!(
                "Paperless {label} is {len} bytes, exceeding the {cap}-byte download cap"
            ));
        }
        let content_type = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        let mut buffer: Vec<u8> = Vec::new();
        let mut total: u64 = 0;
        let mut response = response;
        while let Some(chunk) = response.chunk().await.map_err(PaperlessError::from)? {
            total = accumulate_download_size(total, chunk.len() as u64, cap)?;
            buffer.extend_from_slice(&chunk);
        }
        Ok((Bytes::from(buffer), content_type))
    }

    pub async fn patch_document(
        &self,
        id: i32,
        patch: &DocumentPatch,
    ) -> Result<PaperlessDocumentDetail> {
        if patch.is_empty() {
            return self.get_document(id).await;
        }
        let url = self.url(&format!("api/documents/{id}/"))?;
        let response = self
            .client
            .patch(url)
            .json(patch)
            .send()
            .await
            .map_err(PaperlessError::from)?;
        let status = response.status();
        if !status.is_success() {
            let body = response.text().await.unwrap_or_default();
            return Err(PaperlessError::from_status(status.as_u16(), body).into());
        }
        response
            .json()
            .await
            .context("decode Paperless patch response")
    }

    pub async fn ensure_tag(&self, name: &str) -> Result<PaperlessTag> {
        // Unicode-aware case folding so e.g. "Ärzte" and "ärzte" collapse to the
        // same tag instead of creating a near-duplicate in the German catalog.
        let wanted = archivist_core::fold_catalog_name(name);
        let tags = self.list_tags().await?;
        if let Some(tag) = tags
            .into_iter()
            .find(|tag| archivist_core::fold_catalog_name(&tag.name) == wanted)
        {
            return Ok(tag);
        }
        let url = self.url("api/tags/")?;
        let response = self
            .client
            .post(url)
            .json(&serde_json::json!({ "name": name }))
            .send()
            .await
            .map_err(PaperlessError::from)?;
        let status = response.status();
        if !status.is_success() {
            // A concurrent worker may have created the tag between our list and
            // POST, in which case Paperless rejects the duplicate name with a
            // 4xx. Refetch and reuse the existing tag instead of failing. Retry
            // the lookup with a short backoff: under read-replica lag the
            // winner's row may not be visible on the first refetch. #271
            if status.is_client_error() {
                for backoff_ms in [0_u64, 250, 750] {
                    if backoff_ms > 0 {
                        tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                    }
                    if let Some(tag) = self
                        .list_tags()
                        .await?
                        .into_iter()
                        .find(|tag| archivist_core::fold_catalog_name(&tag.name) == wanted)
                    {
                        return Ok(tag);
                    }
                }
            }
            let body = response.text().await.unwrap_or_default();
            return Err(PaperlessError::from_status(status.as_u16(), body).into());
        }
        response
            .json()
            .await
            .context("decode created Paperless tag")
    }

    /// Create-or-reuse a correspondent by name, mirroring [`Self::ensure_tag`].
    /// Used by the metadata stage to materialise an AI-proposed correspondent
    /// the document clearly names but that isn't in the closed-vocabulary
    /// allowlist yet (gated by `metadata.allow_new_correspondents`). The
    /// Unicode case-insensitive reuse stops "Brack AG" / "brack ag" from
    /// creating a near-duplicate, and the post-failure refetch handles a
    /// concurrent create (#271).
    pub async fn ensure_correspondent(&self, name: &str) -> Result<PaperlessNamedEntity> {
        let wanted = archivist_core::fold_catalog_name(name);
        let existing = self.list_correspondents().await?;
        if let Some(entity) = existing
            .into_iter()
            .find(|entity| archivist_core::fold_catalog_name(&entity.name) == wanted)
        {
            return Ok(entity);
        }
        let url = self.url("api/correspondents/")?;
        let response = self
            .client
            .post(url)
            .json(&serde_json::json!({ "name": name }))
            .send()
            .await
            .map_err(PaperlessError::from)?;
        let status = response.status();
        if !status.is_success() {
            if status.is_client_error() {
                for backoff_ms in [0_u64, 250, 750] {
                    if backoff_ms > 0 {
                        tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                    }
                    if let Some(entity) = self
                        .list_correspondents()
                        .await?
                        .into_iter()
                        .find(|entity| archivist_core::fold_catalog_name(&entity.name) == wanted)
                    {
                        return Ok(entity);
                    }
                }
            }
            let body = response.text().await.unwrap_or_default();
            return Err(PaperlessError::from_status(status.as_u16(), body).into());
        }
        response
            .json()
            .await
            .context("decode created Paperless correspondent")
    }

    pub async fn add_and_remove_tags(
        &self,
        id: i32,
        add_ids: &[i32],
        remove_ids: &[i32],
    ) -> Result<PaperlessDocumentDetail> {
        let current = self.get_document(id).await?;
        let mut tag_ids = current.tags.clone();
        tag_ids.retain(|tag_id| !remove_ids.contains(tag_id));
        for tag_id in add_ids {
            if !tag_ids.contains(tag_id) {
                tag_ids.push(*tag_id);
            }
        }
        tag_ids.sort_unstable();
        tag_ids.dedup();
        let mut old = current.tags.clone();
        old.sort_unstable();
        old.dedup();
        if tag_ids == old {
            return Ok(current);
        }
        self.patch_document(
            id,
            &DocumentPatch {
                content: None,
                title: None,
                tags: Some(tag_ids),
                correspondent: None,
                document_type: None,
                created: None,
                custom_fields: None,
            },
        )
        .await
    }

    async fn get_catalog<T>(&self, path: &str, id: fn(&T) -> i32) -> Result<Vec<T>>
    where
        T: for<'de> Deserialize<'de>,
    {
        let mut url = self.url(path)?;
        url.query_pairs_mut().append_pair("page_size", "100");
        self.get_paginated_url(url, Some(id)).await
    }

    async fn get_paginated_url<T>(
        &self,
        mut url: Url,
        catalog_id: Option<fn(&T) -> i32>,
    ) -> Result<Vec<T>>
    where
        T: for<'de> Deserialize<'de>,
    {
        // Hard cap on pages followed. Paperless paginates at <= 100 items/page,
        // so this tolerates millions of objects while still bounding a server
        // that hands out a cyclic or never-terminating `next` cursor.
        const MAX_PAGES: usize = 100_000;

        let mut items = Vec::new();
        let mut total = None;
        let mut seen = HashSet::new();

        for _ in 0..MAX_PAGES {
            let page: PaperlessPage<T> = self.get_json(url.clone()).await?;
            // Only complete catalogs can retire missing entries from the mirror.
            // Document scans can instead be incremental and never prune by absence.
            if let Some(id) = catalog_id {
                let expected = *total.get_or_insert(page.count);
                let received = items.len() + page.results.len();
                if page.count != expected
                    || (page.next.is_none() && received != expected)
                    || (page.next.is_some() && (page.results.is_empty() || received >= expected))
                {
                    return Err(PaperlessError::Protocol(
                        "Paperless catalog page counts are incomplete or inconsistent".to_owned(),
                    )
                    .into());
                }
                for entry in &page.results {
                    let key = id(entry);
                    if key <= 0 || !seen.insert(key) {
                        return Err(PaperlessError::Protocol(
                            "Paperless catalog contains an invalid or repeated ID".to_owned(),
                        )
                        .into());
                    }
                }
            }
            items.extend(page.results);
            let Some(next) = page.next else {
                return Ok(items);
            };
            let next_url = rebase_next_page_url(&self.base_url, &next)?;
            // Guard against a non-advancing cursor that would otherwise loop
            // forever while `items` grows without bound.
            if next_url == url {
                return Err(PaperlessError::Protocol(
                    "Paperless pagination next URL did not advance".to_owned(),
                )
                .into());
            }
            url = next_url;
        }

        Err(
            PaperlessError::Protocol(format!("Paperless pagination exceeded {MAX_PAGES} pages"))
                .into(),
        )
    }

    async fn get_json<T>(&self, url: Url) -> Result<T>
    where
        T: for<'de> Deserialize<'de>,
    {
        let response = self
            .client
            .get(url)
            .send()
            .await
            .map_err(PaperlessError::from)?;
        let status = response.status();
        if !status.is_success() {
            let body = response.text().await.unwrap_or_default();
            return Err(PaperlessError::from_status(status.as_u16(), body).into());
        }
        response.json().await.context("decode Paperless JSON")
    }

    fn url(&self, path: &str) -> Result<Url> {
        self.base_url
            .join(path.trim_start_matches('/'))
            .context("build Paperless URL")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PaperlessStatus {
    pub ok: bool,
}

#[derive(Debug, Deserialize)]
struct PaperlessPage<T> {
    count: usize,
    next: Option<String>,
    #[allow(dead_code)]
    previous: Option<String>,
    results: Vec<T>,
}

/// Preserve value and nested-array semantics while ignoring the order of
/// top-level Paperless custom fields, which are keyed by field id.
pub fn canonical_custom_fields(value: &Value) -> Value {
    let mut canonical = canonical_json(value);
    if let Value::Array(items) = &mut canonical
        && items
            .iter()
            .all(|item| item.get("field").is_some() || item.get("id").is_some())
    {
        items.sort_by_key(|item| {
            item.get("field")
                .or_else(|| item.get("id"))
                .map(Value::to_string)
                .unwrap_or_default()
        });
    }
    canonical
}

fn canonical_json(value: &Value) -> Value {
    match value {
        Value::Object(object) => {
            let sorted = object
                .iter()
                .map(|(key, value)| (key.clone(), canonical_json(value)))
                .collect::<BTreeMap<_, _>>();
            Value::Object(Map::from_iter(sorted))
        }
        Value::Array(items) => Value::Array(items.iter().map(canonical_json).collect()),
        other => other.clone(),
    }
}

pub fn document_date_equals(actual: Option<&str>, expected: &str) -> bool {
    actual.is_some_and(|value| {
        value == expected
            || (expected.len() == 10
                && value.get(..10) == Some(expected)
                && value.as_bytes().get(10) == Some(&b'T'))
    })
}

/// Return true when every field requested by `patch` already has the intended
/// value on the latest Paperless representation. Unrequested fields are
/// deliberately ignored: reconciliation proves our side effect landed without
/// treating unrelated Paperless edits as a reason to repeat it.
pub fn document_matches_patch(document: &PaperlessDocumentDetail, patch: &DocumentPatch) -> bool {
    if patch
        .content
        .as_ref()
        .is_some_and(|value| document.content.as_ref() != Some(value))
    {
        return false;
    }
    if patch
        .title
        .as_ref()
        .is_some_and(|value| document.title.as_ref() != Some(value))
    {
        return false;
    }
    if let Some(expected) = &patch.tags {
        let mut expected = expected.clone();
        let mut actual = document.tags.clone();
        expected.sort_unstable();
        expected.dedup();
        actual.sort_unstable();
        actual.dedup();
        if actual != expected {
            return false;
        }
    }
    if patch
        .correspondent
        .as_ref()
        .is_some_and(|value| document.correspondent != *value)
    {
        return false;
    }
    if patch
        .document_type
        .as_ref()
        .is_some_and(|value| document.document_type != *value)
    {
        return false;
    }
    if patch
        .created
        .as_ref()
        .is_some_and(|value| !document_date_equals(document.created.as_deref(), value))
    {
        return false;
    }
    if patch.custom_fields.as_ref().is_some_and(|value| {
        canonical_custom_fields(&document.custom_fields) != canonical_custom_fields(value)
    }) {
        return false;
    }
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PaperlessDocumentDetail {
    pub id: i32,
    pub title: Option<String>,
    #[serde(default)]
    pub created: Option<String>,
    #[serde(default)]
    pub modified: Option<String>,
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub tags: Vec<i32>,
    pub correspondent: Option<i32>,
    pub document_type: Option<i32>,
    #[serde(default)]
    pub custom_fields: serde_json::Value,
    #[serde(default, alias = "original_file_name")]
    pub original_file_name: Option<String>,
}

impl PaperlessDocumentDetail {
    /// Project a confirmed response onto the list fields used by inventory.
    /// The OCR index has its own acceptance rules and needs no copy here.
    pub fn inventory_summary(&self) -> PaperlessDocumentSummary {
        PaperlessDocumentSummary {
            id: self.id,
            title: self.title.clone(),
            created: self.created.clone(),
            modified: self.modified.clone(),
            content: None,
            tags: self.tags.clone(),
            correspondent: self.correspondent,
            document_type: self.document_type,
            original_file_name: self.original_file_name.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn reconciliation_accepts_equivalent_date_and_custom_field_order() {
        let document: super::PaperlessDocumentDetail = serde_json::from_value(serde_json::json!({
            "id": 7, "tags": [], "created": "2026-02-15T00:00:00Z",
            "custom_fields": [{"field":2,"value":[1,2]}, {"field":1,"value":"a"}]
        }))
        .unwrap();
        let mut patch: super::DocumentPatch = serde_json::from_value(serde_json::json!({
            "created": "2026-02-15",
            "custom_fields": [{"field":1,"value":"a"}, {"field":2,"value":[1,2]}]
        }))
        .unwrap();
        assert!(super::document_matches_patch(&document, &patch));
        patch.custom_fields.as_mut().unwrap()[1]["value"] = serde_json::json!([2, 1]);
        assert!(!super::document_matches_patch(&document, &patch));
    }

    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn catalog_pages_require_a_complete_consistent_set_of_ids() {
        use axum::{Json, Router, routing::get};
        let first = json!({"count":2, "next":"/api/correspondents/?page=2",
            "results":[{"id":7, "name":"First"}]});
        let last = json!({"count":2,"next":null,"results":[{"id":8, "name":"Last"}]});
        let empty = json!({"count":0,"next":null,"results":[]});
        for (start, end, expected) in [
            (first.clone(), last.clone(), Some(vec![7, 8])),
            (empty.clone(), empty.clone(), Some(vec![])),
            (last.clone(), empty.clone(), None),
            (
                first.clone(),
                json!({"count":3,"next":null,"results":[{"id":8, "name":"Last"},{"id":9,"name":"New"}]}),
                None,
            ),
            (
                first.clone(),
                json!({"count":2,"next":null,"results":[{"id":7, "name":"Repeated"}]}),
                None,
            ),
            (
                first.clone(),
                json!({"count":2,"next":null,"results":[{"id":0, "name":"Invalid"}]}),
                None,
            ),
            (first, empty, None),
        ] {
            let app = Router::new().route(
                "/api/correspondents/",
                get(move |uri: axum::http::Uri| {
                    let page = if uri.query() == Some("page=2") {
                        end.clone()
                    } else {
                        start.clone()
                    };
                    async move { Json(page) }
                }),
            );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            let client = PaperlessClient::new(
                &format!("http://{address}/"),
                SecretString::from("test".to_owned()),
                5,
            )
            .unwrap();
            let result = client.list_correspondents().await;
            task.abort();
            if let Some(ids) = expected {
                assert_eq!(
                    result.unwrap().iter().map(|row| row.id).collect::<Vec<_>>(),
                    ids
                );
            } else {
                assert!(matches!(
                    result.unwrap_err().downcast_ref::<PaperlessError>(),
                    Some(PaperlessError::Protocol(_))
                ));
            }
        }
    }

    /// #408: document lists (full and delta sync) request the summary fields
    /// only, so no OCR content crosses the wire during the minute-by-minute
    /// inventory sync.
    #[tokio::test]
    async fn document_lists_request_summary_fields_without_content() {
        use std::collections::HashMap as QueryMap;
        use std::sync::{Arc, Mutex};

        let seen: Arc<Mutex<Vec<QueryMap<String, String>>>> = Arc::default();
        let recorder = Arc::clone(&seen);
        let app = axum::Router::new().route(
            "/api/documents/",
            axum::routing::get(
                move |axum::extract::Query(query): axum::extract::Query<
                    QueryMap<String, String>,
                >| {
                    let recorder = Arc::clone(&recorder);
                    async move {
                        recorder.lock().unwrap().push(query);
                        axum::Json(json!({
                            "count": 1,
                            "next": null,
                            "previous": null,
                            "results": [{
                                "id": 7, "title": "Rechnung", "tags": [1],
                                "correspondent": null, "document_type": null,
                                "original_file_name": "scan.jpg"
                            }]
                        }))
                    }
                },
            ),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock Paperless");
        let address = listener.local_addr().expect("mock address");
        tokio::spawn(async move {
            axum::serve(listener, app)
                .await
                .expect("serve mock Paperless");
        });
        let client = PaperlessClient::new(
            &format!("http://{address}/"),
            SecretString::from("token".to_owned()),
            5,
        )
        .expect("client");

        let documents = client.list_documents().await.expect("full list");
        assert_eq!(documents[0].id, 7);
        assert!(documents[0].content.is_none());
        assert_eq!(documents[0].original_file_name.as_deref(), Some("scan.jpg"));
        client
            .list_documents_modified_since("2026-09-27T00:00:00Z")
            .await
            .expect("delta list");

        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 2);
        for query in seen.iter() {
            let fields = query.get("fields").expect("fields requested");
            assert!(!fields.split(',').any(|field| field == "content"));
            for needed in ["id", "tags", "modified", "original_file_name"] {
                assert!(fields.split(',').any(|field| field == needed), "{needed}");
            }
            assert_eq!(
                query.get("truncate_content").map(String::as_str),
                Some("true")
            );
        }
        assert_eq!(
            seen[1].get("modified__gt").map(String::as_str),
            Some("2026-09-27T00:00:00Z")
        );
    }

    #[test]
    fn next_page_url_is_rebased_onto_the_configured_origin() {
        // #398: TLS-terminating proxy advertises http + internal host.
        let base = Url::parse("https://paperless.example.com/").unwrap();
        let next = rebase_next_page_url(
            &base,
            "http://paperless-internal:8000/api/documents/?page=2&page_size=100",
        )
        .expect("scheme/host drift is tolerated");
        assert_eq!(
            next.as_str(),
            "https://paperless.example.com/api/documents/?page=2&page_size=100"
        );

        let prefixed = Url::parse("https://proxy.example.com/paperless/").unwrap();
        let next = rebase_next_page_url(&prefixed, "http://10.0.0.5/paperless/api/tags/?page=3")
            .expect("sub-path deployment keeps its prefix");
        assert_eq!(
            next.as_str(),
            "https://proxy.example.com/paperless/api/tags/?page=3"
        );

        let relative = rebase_next_page_url(&base, "/api/tags/?page=2").expect("relative link");
        assert_eq!(
            relative.as_str(),
            "https://paperless.example.com/api/tags/?page=2"
        );
    }

    #[test]
    fn next_page_url_outside_the_api_prefix_is_rejected() {
        let base = Url::parse("https://paperless.example.com/paperless/").unwrap();
        for next in [
            "https://attacker.example/admin/?page=2",
            "https://paperless.example.com/api/documents/?page=2",
            "https://paperless.example.com/paperless/api/../admin/",
            "/paperless/other/?page=2",
        ] {
            assert!(
                rebase_next_page_url(&base, next).is_err(),
                "{next} must be rejected"
            );
        }
    }

    fn reconciliation_document() -> PaperlessDocumentDetail {
        PaperlessDocumentDetail {
            id: 42,
            title: Some("Invoice".to_owned()),
            created: Some("2026-07-17".to_owned()),
            modified: Some("2026-07-17T06:00:00Z".to_owned()),
            content: Some("body".to_owned()),
            tags: vec![3, 1, 2],
            correspondent: Some(7),
            document_type: None,
            original_file_name: Some("invoice.pdf".to_owned()),
            custom_fields: json!([{"field": 9, "value": "paid"}]),
        }
    }

    #[test]
    fn requested_patch_fields_match_document_for_reconciliation() {
        let patch = DocumentPatch {
            content: Some("body".to_owned()),
            title: Some("Invoice".to_owned()),
            tags: Some(vec![1, 2, 3]),
            correspondent: Some(Some(7)),
            document_type: Some(None),
            created: Some("2026-07-17".to_owned()),
            custom_fields: Some(json!([{"field": 9, "value": "paid"}])),
        };

        assert!(document_matches_patch(&reconciliation_document(), &patch));
        assert!(document_matches_patch(
            &reconciliation_document(),
            &DocumentPatch {
                content: None,
                title: None,
                tags: None,
                correspondent: None,
                document_type: None,
                created: None,
                custom_fields: None,
            }
        ));
    }

    #[test]
    fn reconciliation_rejects_any_requested_field_mismatch() {
        let patch = DocumentPatch {
            content: None,
            title: Some("Different".to_owned()),
            tags: Some(vec![1, 2, 3]),
            correspondent: None,
            document_type: None,
            created: None,
            custom_fields: None,
        };

        assert!(!document_matches_patch(&reconciliation_document(), &patch));
    }

    #[test]
    fn download_size_accumulation_enforces_cap() {
        // Under the cap accumulates.
        assert_eq!(accumulate_download_size(0, 100, 1000).unwrap(), 100);
        assert_eq!(accumulate_download_size(900, 100, 1000).unwrap(), 1000);
        // The chunk that tips over the cap errors.
        assert!(accumulate_download_size(1000, 1, 1000).is_err());
        let message = accumulate_download_size(0, 2000, 1000)
            .unwrap_err()
            .to_string();
        assert!(message.contains("download cap"), "got: {message}");
    }

    #[test]
    fn gateway_404_is_transient() {
        // Go net/http default body returned by the proxy while Paperless is
        // mid-restart (#245).
        let err = PaperlessError::from_status(404, "404 page not found\n".to_owned());
        assert!(matches!(err, PaperlessError::Server { .. }));
        assert!(err.is_transient());
    }

    #[test]
    fn genuine_drf_404_is_permanent() {
        let err = PaperlessError::from_status(404, "{\"detail\":\"Not found.\"}".to_owned());
        assert!(matches!(err, PaperlessError::Client { .. }));
        assert!(!err.is_transient());
    }

    #[test]
    fn empty_or_html_404_is_transient() {
        assert!(PaperlessError::from_status(404, String::new()).is_transient());
        assert!(
            PaperlessError::from_status(404, "<html><body>404</body></html>".to_owned())
                .is_transient()
        );
    }

    #[test]
    fn other_4xx_stays_permanent() {
        // A 400/403 (auth/payload) is a genuine client fault regardless of body.
        assert!(!PaperlessError::from_status(400, "bad".to_owned()).is_transient());
        assert!(
            !PaperlessError::from_status(403, "{\"detail\":\"forbidden\"}".to_owned())
                .is_transient()
        );
    }

    #[test]
    fn server_5xx_still_transient() {
        assert!(PaperlessError::from_status(503, "down".to_owned()).is_transient());
    }
}
