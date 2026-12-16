//! OCR stage: renders document pages and runs the vision model over them.

use anyhow::{Result, anyhow};
use archivist_ai::{DEFAULT_OCR_SYSTEM_PROMPT, ImageInput, VisionRequest};
use archivist_config::AppConfig;
use archivist_core::{DocumentPatch, RuntimeSettings, Stage, detect_document_language};
use archivist_db::{
    AiArtifactInput, DbPool, JobRecord, get_active_prompt, insert_metered_ai_artifact,
    record_document_language,
};
use archivist_ocr::{normalize_and_validate_ocr_pages, render_document_pages, strip_code_fences};
use archivist_paperless::PaperlessClient;
use serde_json::json;
use tracing::{info, warn};

use crate::apply::handle_patch_result;
use crate::hash_bytes;
use crate::job_supervisor::with_lease_keepalive;
use crate::lease::{job_lease_seconds, lease_keepalive_interval};
use crate::providers::{
    StageProvider, build_vision_client, provider_for_stage, run_vision_with_fallback,
};

/// Cache identity covers the actual rendered input and effective request.
fn page_cache_key(
    archive: &str,
    provider: &StageProvider,
    request: &VisionRequest,
    settings: &RuntimeSettings,
) -> String {
    let images: Vec<_> = request
        .images
        .iter()
        .map(|image| (&image.mime_type, hash_bytes(&image.bytes)))
        .collect();
    let key = json!({
        "version": 2, "archive": archive, "images": images,
        "provider": provider.name, "kind": provider.kind, "base_url": provider.base_url,
        "model": request.model, "prompt": request.prompt, "temperature": request.temperature,
        "reasoning": request.reasoning_effort, "tokens": request.max_output_tokens,
        "context": request.num_ctx, "fallback": settings.ai.fallback_vision_model,
        "min_chars": settings.ocr.min_chars,
    });
    hash_bytes(key.to_string().as_bytes())
}

/// Store a summary even when the selected policy drops the raw pages. Use
/// the same counters as the entries recorded for individual requests.
fn vision_response(pages: Vec<serde_json::Value>) -> serde_json::Value {
    let mut response = json!({});
    response["pages"] = serde_json::Value::Array(pages);
    let (input, output) = archivist_db::ai_response_token_usage(Some(&response));
    if input > 0 || output > 0 {
        response["usage"] = json!({ "prompt_tokens": input, "completion_tokens": output });
    }
    response
}
pub(crate) async fn process_ocr(
    pool: &DbPool,
    config: &AppConfig,
    paperless: &PaperlessClient,
    settings: &RuntimeSettings,
    job: &JobRecord,
    lease_owner: &str,
) -> Result<()> {
    // #413: download (up to 10x the Paperless timeout) plus pdfinfo/pdftoppm
    // rendering (30s + 10s/page) used to run before the first lease renewal
    // and could outlive the 300s default lease, letting another replica
    // reclaim the job mid-render. Keep the lease alive every third of a lease
    // window for the whole pre-page setup.
    let lease_seconds = job_lease_seconds(settings);
    let setup = with_lease_keepalive(
        async {
            // Independent GETs — fetch the document bytes and the document
            // detail concurrently instead of serially.
            let (original, document) = tokio::try_join!(
                paperless.download_original(job.paperless_document_id),
                paperless.get_document(job.paperless_document_id),
            )?;
            let pages = render_document_pages(
                &original,
                document.original_file_name.as_deref(),
                settings
                    .effective_tuning_for_stage(Stage::Ocr)
                    .ocr_page_limit,
            )
            .await?;
            anyhow::Ok((original, pages, document))
        },
        || archivist_db::bump_job_lease(pool, job.id, lease_owner, lease_seconds),
        lease_keepalive_interval(lease_seconds),
    )
    .await?;
    let Some(setup) = setup else {
        warn!(
            job_id = %job.id,
            document_id = job.paperless_document_id,
            "OCR lease lost during download/render; stopping so a replica isn't double-applied"
        );
        return Ok(());
    };
    let (original, pages, document) = setup?;
    // The original download bytes (up to the download cap) are only needed for
    // rendering and the artifact input hash. Compute the hash now and drop the
    // bytes so they aren't held in memory for the whole per-page vision loop —
    // that loop already holds the rendered pages plus per-page base64 copies.
    // #283
    let input_hash = hash_bytes(&original);
    drop(original);
    if pages.is_empty() {
        return Err(anyhow!("document rendered zero OCR pages"));
    }
    let page_bytes: usize = pages.iter().map(|page| page.bytes.len()).sum();
    info!(
        job_id = %job.id,
        document_id = job.paperless_document_id,
        pages = pages.len(),
        page_bytes,
        "rendered OCR input pages"
    );

    let provider = provider_for_stage(settings, Stage::Ocr, true)?;
    let prompt = get_active_prompt(pool, Stage::Ocr).await?;
    // Build the vision client once for the whole document: resolves+decrypts
    // the provider secret a single time and keeps one keep-alive/TLS-warm
    // connection pool across every page and the crash fallback.
    let vision_client = build_vision_client(pool, config, &provider).await?;
    let mut texts = Vec::new();
    let mut raw_responses = Vec::new();
    let mut models_used: Vec<String> = Vec::new();
    let mut any_fallback_used = false;
    let mut pages_from_cache: u32 = 0;
    let mut cache_writes = Vec::new();
    let archive = paperless.archive_identity();
    let started = std::time::Instant::now();
    for (index, page) in pages.iter().enumerate() {
        let page_prompt = prompt
            .as_ref()
            .map(|prompt| {
                format!(
                    "{}\n\nPage {}: transcribe exactly and return only OCR text.",
                    prompt.content,
                    index + 1
                )
            })
            .unwrap_or_else(|| {
                format!(
                    "{}\n\nPage {}: transcribe exactly and return only OCR text.",
                    DEFAULT_OCR_SYSTEM_PROMPT,
                    index + 1
                )
            });
        // Wire the runtime-configured Ollama context window into the vision
        // payload. This is the GGML_ASSERT crash fix (ollama/ollama#14401):
        // glm-ocr and similar vision models expand a single page into more
        // tokens than Ollama's 4096-token default holds, which kills the
        // runner with `GGML_ASSERT(a->ne[2] * 4 == b->ne[0])`. The default of
        // 16384 covers realistic single-page renders; operators can raise it
        // for huge multi-page documents or lower it on small Ollama hosts.
        // Remote providers (OpenAI / Anthropic / OpenAI-compatible) ignore
        // this field — see `build_ollama_vision_payload`.
        let request = VisionRequest {
            model: provider.model.clone(),
            temperature: 0.0,
            num_ctx: provider.vision_context(),
            reasoning_effort: Some(provider.reasoning_effort),
            max_output_tokens: provider.max_output_tokens,
            prompt: page_prompt,
            images: vec![ImageInput {
                mime_type: page.mime_type.clone(),
                bytes: page.bytes.clone(),
            }],
        };
        let page_hash = page_cache_key(&archive, &provider, &request, settings);
        if let Some(cached_text) = archivist_db::lookup_ocr_page_cache(
            pool,
            job.paperless_document_id,
            index as i32,
            &page_hash,
        )
        .await?
        {
            pages_from_cache += 1;
            info!(
                document_id = job.paperless_document_id,
                page_index = index,
                "served OCR page from cache, skipped vision call"
            );
            models_used.push(provider.model.clone());
            texts.push(cached_text);
            raw_responses.push(json!({"cached": true}));
            continue;
        }

        let page_started = std::time::Instant::now();
        let Some((response, model_used, fallback_used)) = run_vision_with_fallback(
            pool,
            config,
            &vision_client,
            &provider,
            settings,
            job,
            lease_owner,
            index,
            request,
        )
        .await?
        else {
            return Ok(());
        };
        archivist_db::record_provider_call(
            pool,
            job,
            "ocr_page",
            &provider.name,
            &model_used,
            response.duration_ms,
            &response.raw_response,
        )
        .await?;
        // Progress breadcrumb for the slow per-page vision calls — without this
        // the worker went silent for the whole OCR duration (only cache hits
        // logged), so a document stuck mid-OCR was invisible.
        info!(
            document_id = job.paperless_document_id,
            page_index = index,
            model = %model_used,
            fallback_used,
            duration_ms = page_started.elapsed().as_millis() as u64,
            "ocr page complete"
        );
        any_fallback_used |= fallback_used;

        // Strip fences before caching, but intentionally keep provider layout
        // markup raw. Document-level normalization runs after page assembly so
        // parser fixes also apply to cached pages and entities are never decoded twice.
        let page_text = strip_code_fences(&response.text);

        // A fallback is not a primary-model result. Let the next run try
        // the configured model again rather than pinning an outage forever.
        if !fallback_used {
            cache_writes.push((index, page_hash));
        }

        models_used.push(model_used);
        texts.push(page_text);
        raw_responses.push(response.raw_response);

        // Heartbeat the lease after each page. Multi-page vision OCR can run
        // far longer than the lease window `claim_jobs` grants, so without
        // this a second replica would reclaim the "stale" lease and re-OCR
        // the same document concurrently. Push `lease_until` forward by the
        // same window; if the bump finds no matching row our lease was lost
        // (another replica took over), so stop instead of double-applying.
        if !archivist_db::bump_job_lease(pool, job.id, lease_owner, job_lease_seconds(settings))
            .await?
        {
            warn!(
                job_id = %job.id,
                document_id = job.paperless_document_id,
                page_index = index,
                "OCR lease lost mid-document; stopping so a replica isn't double-applied"
            );
            return Ok(());
        }
    }
    let text = normalize_and_validate_ocr_pages(&texts, settings.ocr.min_chars)?;
    // A short or malformed document must not poison subsequent retries.
    for (index, hash) in cache_writes {
        if let Err(error) = archivist_db::upsert_ocr_page_cache(
            pool,
            job.paperless_document_id,
            index as i32,
            &hash,
            &texts[index],
            Some(&provider.name),
            Some(&models_used[index]),
        )
        .await
        {
            warn!(document_id = job.paperless_document_id, page_index = index, %error,
                "OCR page-cache write failed");
        }
    }
    let language_detection = detect_document_language(&text);
    record_document_language(
        pool,
        job.paperless_document_id,
        &language_detection,
        Some(job.run_id),
        Some(job.id),
        "worker",
    )
    .await?;

    insert_metered_ai_artifact(
        pool,
        AiArtifactInput {
            run_id: job.run_id,
            job_id: job.id,
            stage: Stage::Ocr,
            provider: &provider.name,
            model: &provider.model,
            prompt_id: prompt.as_ref().map(|prompt| prompt.id),
            input_hash: &input_hash,
            request: None,
            response: Some(vision_response(raw_responses)),
            normalized_output: Some(json!({
                "content_chars": text.chars().count(),
                "language": language_detection.language,
                "language_confidence": language_detection.confidence,
                "language_source": language_detection.source,
                "models_used_per_page": models_used,
                "vision_model_fallback_used": any_fallback_used,
                "pages_from_cache": pages_from_cache,
            })),
            duration_ms: started.elapsed().as_millis().min(i32::MAX as u128) as i32,
            storage_mode: settings.security.ai_artifact_storage,
        },
    )
    .await?;

    // Only a successful Paperless write publishes searchable text and the
    // duplicate hash. A reviewer may edit or discard this proposal.
    let patch = DocumentPatch {
        content: Some(text),
        title: None,
        tags: None,
        correspondent: None,
        document_type: None,
        created: None,
        custom_fields: None,
    };
    handle_patch_result(
        pool,
        paperless,
        settings,
        job,
        &document,
        patch,
        Vec::new(),
        None,
        lease_owner,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ocr_cache_varies_with_model_prompt_and_provider() {
        let settings = RuntimeSettings::default().normalized();
        let mut provider = provider_for_stage(&settings, Stage::Ocr, true).unwrap();
        let mut request = VisionRequest {
            model: provider.model.clone(),
            prompt: "read".into(),
            temperature: 0.0,
            images: vec![ImageInput {
                mime_type: "image/png".into(),
                bytes: vec![1, 2],
            }],
            num_ctx: None,
            reasoning_effort: None,
            max_output_tokens: None,
        };
        let first = page_cache_key("a", &provider, &request, &settings);
        assert_ne!(first, page_cache_key("b", &provider, &request, &settings));
        request.model.push_str("-other");
        let second = page_cache_key("a", &provider, &request, &settings);
        assert_ne!(first, second);
        request.prompt.push('!');
        let third = page_cache_key("a", &provider, &request, &settings);
        assert_ne!(second, third);
        provider.name.push('2');
        assert_ne!(third, page_cache_key("a", &provider, &request, &settings));
    }

    #[test]
    fn vision_response_counts_each_page_once_across_wire_shapes() {
        // OpenAI/Anthropic usage + Ollama top-level counters across pages.
        let pages = vec![
            json!({ "usage": { "prompt_tokens": 100, "input_tokens": 100, "completion_tokens": 40 } }),
            json!({ "prompt_eval_count": "7", "eval_count": "3" }),
            json!({ "usage": { "input_tokens": 5, "output_tokens": 2 } }),
            json!({ "cached": true }),
        ];
        let response = vision_response(pages);
        assert_eq!(
            response["usage"],
            json!({ "prompt_tokens": 112, "completion_tokens": 45 })
        );
        assert_eq!(
            archivist_db::ai_response_token_usage(Some(&response)),
            (112, 45)
        );
    }

    #[test]
    fn vision_response_omits_usage_without_tokens() {
        let pages = vec![json!({ "response": "text only" }), json!({})];
        assert!(vision_response(pages).get("usage").is_none());
    }
}
