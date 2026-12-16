//! Settings update preflight and provider secret binding tests.

use crate::*;

fn settings_request() -> UpdateSettingsRequest {
    UpdateSettingsRequest {
        settings: RuntimeSettings::default(),
        paperless_token: None,
        paperless_token_for_active_archive: false,
        notification_webhook_url: None,
        provider_secrets: None,
    }
}

#[test]
fn settings_update_checks_the_effective_metadata_provider() {
    let mut request = settings_request();
    let vision = request
        .settings
        .ai
        .providers
        .iter_mut()
        .find(|p| p.kind == AiProviderKind::Mineru)
        .unwrap();
    vision.enabled = true;
    request.settings.ai.default_provider = vision.name.clone();
    let error = prepare_settings_update(&mut request).expect_err("metadata would inherit MinerU");
    assert_eq!(error.status, StatusCode::BAD_REQUEST);
    assert!(error.message.contains("metadata"));
    request.settings.workflow.enabled_stages = vec![Stage::Ocr];
    prepare_settings_update(&mut request).expect("OCR-only setup");
    request
        .settings
        .workflow
        .enabled_stages
        .push(Stage::Metadata);
    request
        .settings
        .ai
        .stage_models
        .push(archivist_core::StageModelOverride {
            stage: Stage::Metadata,
            provider: "ollama".into(),
            model: String::new(),
        });
    prepare_settings_update(&mut request).expect("dedicated text provider");
    request.settings.ai.default_provider = "ollama".into();
    request.settings.ai.stage_models[0].provider = "mineru".into();
    assert!(prepare_settings_update(&mut request).is_err());
}

#[test]
fn settings_update_rejects_blank_or_repeated_model_ids_in_one_picker() {
    let mut request = settings_request();
    request.settings.ai.model_catalog[0].model_id = "  ".into();
    let error = prepare_settings_update(&mut request).expect_err("blank ID");
    assert_eq!(error.status, StatusCode::BAD_REQUEST);
    assert!(error.message.contains("catalog"));

    let mut request = settings_request();
    let catalog = &mut request.settings.ai.model_catalog;
    let mut duplicate = catalog[0].clone();
    duplicate.model_id = format!("  {} ", duplicate.model_id);
    duplicate.label = Some("Second label".into());
    catalog.push(duplicate);
    let error =
        prepare_settings_update(&mut request).expect_err("same provider kind, capability and ID");
    assert_eq!(error.status, StatusCode::BAD_REQUEST);
    assert!(error.message.contains("catalog"));
}

#[test]
fn settings_update_retains_distinct_models_and_trimmed_minimax_metadata() {
    use archivist_core::{AiProviderKind, MINIMAX_M3_MODEL, ModelCapability};
    let mut request = settings_request();
    let catalog = &mut request.settings.ai.model_catalog;
    let mut entry = catalog
        .iter()
        .find(|item| item.model_id == MINIMAX_M3_MODEL && item.capability == ModelCapability::Text)
        .expect("text preset")
        .clone();
    entry.label = Some("Personal label".into());
    entry.model_id = format!("  {MINIMAX_M3_MODEL}\t");
    *catalog = vec![entry.clone()];
    entry.model_id = MINIMAX_M3_MODEL.to_lowercase();
    catalog.push(entry.clone());
    entry.provider_kind = AiProviderKind::Openai;
    catalog.push(entry);
    prepare_settings_update(&mut request).expect("distinct model IDs, providers and capabilities");
    let catalog = &request.settings.ai.model_catalog;
    assert_eq!(catalog.len(), 4, "only the missing vision preset is added");
    assert_eq!(catalog[0].model_id, MINIMAX_M3_MODEL);
    assert_eq!(catalog[0].label.as_deref(), Some("Personal label"));
    assert_eq!(catalog[1].model_id, MINIMAX_M3_MODEL.to_lowercase());
    assert_eq!(catalog[3].capability, ModelCapability::Vision);
}

#[test]
fn settings_update_checks_submitted_budgets_before_normalization() {
    for (amount, threshold) in [(-1.0, 80), (17.5, 0), (17.5, 101), (1_000_000_001.0, 95)] {
        let mut request = settings_request();
        request.settings.ui.monthly_cost_budget_usd = Some(amount);
        request.settings.ui.cost_budget_warning_percent = threshold;
        let error =
            prepare_settings_update(&mut request).expect_err("invalid budget must be rejected");
        assert_eq!(error.status, StatusCode::BAD_REQUEST);
        assert!(error.message.contains("budget"));
    }
    for amount in [None, Some(0.0), Some(17.5), Some(1_000_000_000.0)] {
        let mut request = settings_request();
        request.settings.ui.monthly_cost_budget_usd = amount;
        prepare_settings_update(&mut request).expect("budget in range must be accepted");
        assert_eq!(
            request.settings.ui.monthly_cost_budget_usd,
            amount.filter(|value| *value > 0.0)
        );
    }
}

#[test]
fn provider_secret_names_are_canonicalized_before_persistence() {
    let settings = RuntimeSettings::default();
    let secrets = HashMap::from([(" OLLAMA ".to_owned(), "secret".to_owned())]);

    let canonical = canonicalize_provider_secrets(&settings, secrets)
        .expect("known provider name should canonicalize");

    assert_eq!(canonical.get("ollama").map(String::as_str), Some("secret"));
    assert_eq!(canonical.len(), 1);
}

#[test]
fn provider_secret_names_reject_unknown_and_duplicate_targets() {
    let settings = RuntimeSettings::default();
    let unknown = canonicalize_provider_secrets(
        &settings,
        HashMap::from([("missing".to_owned(), "secret".to_owned())]),
    )
    .expect_err("unknown secret target must fail before any write");
    assert_eq!(unknown.status, StatusCode::BAD_REQUEST);
    assert!(unknown.message.contains("missing"));

    let duplicate = canonicalize_provider_secrets(
        &settings,
        HashMap::from([
            ("ollama".to_owned(), "first".to_owned()),
            (" OLLAMA ".to_owned(), "second".to_owned()),
        ]),
    )
    .expect_err("two inputs resolving to one provider must fail atomically");
    assert_eq!(duplicate.status, StatusCode::BAD_REQUEST);
    assert!(duplicate.message.contains("ollama"));
}

#[test]
fn settings_update_preflight_rejects_before_secret_mapping_changes() {
    let mut settings = RuntimeSettings::default();
    let mut duplicate = settings.ai.providers[0].clone();
    duplicate.name = format!(" {} ", duplicate.name.to_uppercase());
    duplicate.secret_id = Some(Uuid::new_v4());
    settings.ai.providers.push(duplicate);
    let original_secret_ids = settings
        .ai
        .providers
        .iter()
        .map(|provider| provider.secret_id)
        .collect::<Vec<_>>();
    let submitted_secrets = HashMap::from([("ollama".to_owned(), "new-secret".to_owned())]);
    let mut request = UpdateSettingsRequest {
        paperless_token_for_active_archive: false,
        settings,
        paperless_token: Some("paperless-secret".to_owned()),
        notification_webhook_url: Some("https://hooks.example.test".to_owned()),
        provider_secrets: Some(submitted_secrets.clone()),
    };

    let error = prepare_settings_update(&mut request)
        .expect_err("duplicate provider names must stop the save preflight");

    assert_eq!(error.status, StatusCode::BAD_REQUEST);
    assert_eq!(request.provider_secrets.as_ref(), Some(&submitted_secrets));
    assert_eq!(
        request
            .settings
            .ai
            .providers
            .iter()
            .map(|provider| provider.secret_id)
            .collect::<Vec<_>>(),
        original_secret_ids
    );
}

#[test]
fn settings_update_preflight_validates_defaults_added_by_normalization() {
    let mut settings = RuntimeSettings::default();
    let custom = AiProviderSettings {
        name: "custom".to_owned(),
        kind: AiProviderKind::OpenaiCompatible,
        base_url: "https://custom.example.test/v1".to_owned(),
        default_text_model: Some("custom-model".to_owned()),
        default_vision_model: None,
        cost_per_1m_input_tokens_usd: None,
        cost_per_1m_output_tokens_usd: None,
        secret_id: None,
        enabled: true,
        tuning: ProviderTuning::default(),
    };
    settings.ai.providers = vec![custom];
    settings.ai.default_provider = "custom".to_owned();
    settings.ai.ollama_base_url = "   ".to_owned();
    let mut request = UpdateSettingsRequest {
        paperless_token_for_active_archive: false,
        settings,
        paperless_token: None,
        notification_webhook_url: None,
        provider_secrets: None,
    };

    let error = prepare_settings_update(&mut request)
        .expect_err("newly appended enabled defaults must be part of save validation");

    assert_eq!(error.status, StatusCode::BAD_REQUEST);
    assert!(error.message.contains("ollama"));
    assert!(error.message.contains("base URL"));
}

#[test]
fn default_provider_rejects_empty_legacy_base_url() {
    let mut settings = RuntimeSettings::default();
    settings.ai.ollama_base_url = "  ".to_owned();

    let error = provider_for_default_text(&settings)
        .expect_err("corrupt legacy settings must not fall back to localhost");

    assert!(error.to_string().contains("empty base URL"));
    assert!(error.to_string().contains("ollama"));
}
