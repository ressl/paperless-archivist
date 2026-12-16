//! Dashboard, cost budget and statistics endpoints.

use crate::*;

#[derive(Debug, Deserialize)]
pub(crate) struct DashboardQuery {
    pub(crate) range: Option<String>,
}

pub(crate) async fn dashboard(
    State(state): State<AppState>,
    _auth: Authenticated,
    Query(query): Query<DashboardQuery>,
) -> ApiResult<Json<Value>> {
    let range = query
        .range
        .as_deref()
        .unwrap_or(DashboardRange::default().key())
        .parse::<DashboardRange>()
        .unwrap_or_default();
    let counts = get_backlog_counts(&state.pool).await?;
    let settings = get_runtime_settings(&state.pool).await?;
    let now = Timestamp::now();
    let start = dashboard_range_start(&state.pool, range, now).await?;
    let mut stats = get_dashboard_stats(&state.pool, range, &counts, now, start).await?;
    let bucket_entries = provider_bucket_entries(&state.pool, start, now, range).await?;
    enrich_dashboard_costs(&mut stats, &settings, &bucket_entries);
    let budget = dashboard_cost_budget(&state.pool, &settings, now).await?;

    Ok(Json(
        json!({ "counts": counts, "stats": stats, "budget": budget }),
    ))
}

/// Month-to-date AI cost against the configured monthly budget (#450).
/// Independent of the selected dashboard range: budgets are calendar-month
/// (UTC). `None` when no budget is configured. The cost uses the same
/// estimate as the dashboard KPIs (recorded AI usage x per-provider token
/// prices), so Document Chat answers, which are not recorded as AI
/// pipeline calls, are not included.
pub(crate) async fn dashboard_cost_budget(
    pool: &DbPool,
    settings: &RuntimeSettings,
    now: Timestamp,
) -> Result<Option<Value>> {
    let Some(budget_usd) = settings.ui.monthly_cost_budget_usd else {
        return Ok(None);
    };
    let month_start = now.start_of_month();
    let mut usage = archivist_db::provider_usage_between(pool, month_start, now).await?;
    enrich_provider_usage_costs(&mut usage, settings);
    let month_to_date = month_to_date_cost(&usage);
    let unpriced = usage
        .iter()
        .filter(|item| item.estimated_cost_usd.is_none())
        .map(|item| item.request_count)
        .sum();
    Ok(Some(cost_budget_json(
        budget_usd,
        settings.ui.cost_budget_warning_percent,
        month_to_date,
        month_start,
        unpriced,
    )))
}

/// Reject budget values outside the documented domain instead of silently
/// clamping them on save (#450).
pub(crate) fn validate_cost_budget_settings(ui: &archivist_core::UiSettings) -> ApiResult<()> {
    if let Some(budget) = ui.monthly_cost_budget_usd
        && !(budget.is_finite() && (0.0..=1_000_000_000.0).contains(&budget))
    {
        return Err(ApiError::bad_request(
            "monthly cost budget must be between 0 and 1000000000 USD",
        ));
    }
    if !(1..=100).contains(&ui.cost_budget_warning_percent) {
        return Err(ApiError::bad_request(
            "cost budget warning percentage must be between 1 and 100",
        ));
    }
    Ok(())
}

/// Sum of the priced usage rows; `None` when no row has a price, so an
/// unpriced setup reports "unknown" instead of a misleading $0. (#450)
pub(crate) fn month_to_date_cost(usage: &[ProviderUsageStats]) -> Option<f64> {
    let priced = usage
        .iter()
        .filter_map(|item| item.estimated_cost_usd)
        .collect::<Vec<_>>();
    if priced.is_empty() {
        None
    } else {
        Some(priced.iter().sum())
    }
}

pub(crate) fn cost_budget_json(
    budget_usd: f64,
    warning_percent: u8,
    month_to_date_cost_usd: Option<f64>,
    month_start: Timestamp,
    unpriced_request_count: i64,
) -> Value {
    let (level, percent_used) =
        archivist_core::cost_budget_level(budget_usd, warning_percent, month_to_date_cost_usd);
    json!({
        "monthly_budget_usd": budget_usd,
        "warning_percent": warning_percent,
        "month_start": month_start,
        "month_to_date_cost_usd": month_to_date_cost_usd,
        "unpriced_request_count": unpriced_request_count,
        "percent_used": percent_used,
        "level": level,
    })
}

pub(crate) async fn dashboard_live(
    State(state): State<AppState>,
    _auth: Authenticated,
) -> ApiResult<Json<Value>> {
    let settings = get_runtime_settings(&state.pool).await?;
    Ok(Json(json!(
        get_dashboard_live_status(&state.pool, &settings).await?
    )))
}

#[derive(Debug, Deserialize)]
pub(crate) struct StatisticsQuery {
    /// RFC3339 / `YYYY-MM-DD` start (inclusive). Defaults to `to - 30 days`.
    pub(crate) from: Option<String>,
    /// RFC3339 / `YYYY-MM-DD` end (exclusive). A bare date means the END of
    /// that day (next UTC midnight), so the named day is fully covered (#301).
    /// Defaults to now.
    pub(crate) to: Option<String>,
    /// Bucket granularity: hour | day | week | month. Defaults to day.
    pub(crate) bucket: Option<String>,
}

/// How a bare `YYYY-MM-DD` statistics bound anchors within its day. RFC3339
/// inputs carry their own time and are unaffected.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StatBound {
    /// Inclusive range start: the named day's first instant (00:00:00 UTC).
    Start,
    /// Exclusive range end: the NEXT day's first instant, so the named day is
    /// fully covered. Anchoring `to` at its own midnight made the current day
    /// invisible (`to=<today>` excluded everything after 00:00) and turned
    /// `from == to` into an empty range. #301
    End,
}

pub(crate) fn parse_stat_datetime(raw: &str, bound: StatBound) -> Option<Timestamp> {
    if let Ok(dt) = raw.parse::<Timestamp>() {
        return Some(dt);
    }
    // Accept a bare date (YYYY-MM-DD) interpreted as UTC midnight.
    let mut date = archivist_core::parse_date(raw).ok()?;
    if bound == StatBound::End {
        date = date.next_day()?;
    }
    Some(Timestamp::from_utc(date.midnight()))
}

/// Resolve the statistics range from the raw query parameters. Defaults:
/// `to` = `now`, `from` = `to` - 30 days — so the default view always ends at
/// the current instant and includes today's data.
///
/// Defaults apply only when a bound is absent (or blank); a value that is
/// present but unparseable is rejected with 400 instead of being silently
/// swapped for the default, which hid typos behind a wrong-looking range. #312
pub(crate) fn resolve_stat_range(
    from: Option<&str>,
    to: Option<&str>,
    now: Timestamp,
) -> Result<(Timestamp, Timestamp), ApiError> {
    let to = match to.map(str::trim).filter(|raw| !raw.is_empty()) {
        None => now,
        Some(raw) => parse_stat_datetime(raw, StatBound::End).ok_or_else(|| {
            ApiError::bad_request("'to' must be an RFC3339 timestamp or a YYYY-MM-DD date")
        })?,
    };
    let from = match from.map(str::trim).filter(|raw| !raw.is_empty()) {
        None => to - Duration::days(30),
        Some(raw) => parse_stat_datetime(raw, StatBound::Start).ok_or_else(|| {
            ApiError::bad_request("'from' must be an RFC3339 timestamp or a YYYY-MM-DD date")
        })?,
    };
    if from >= to {
        return Err(ApiError::bad_request("'from' must be before 'to'"));
    }
    Ok((from, to))
}

/// Hard ceiling for the zero-filled statistics axis (#312). Covers 90 days of
/// hour buckets (2160) with headroom and ~6.8 years of day buckets; past the
/// cap (e.g. hour buckets over a multi-year span) the series simply stay
/// sparse.
pub(crate) const MAX_STATISTICS_BUCKETS: usize = 2500;

/// Floor `ts` to the statistics bucket unit, mirroring Postgres
/// `date_trunc(unit, ts)` under a UTC session: weeks start on the ISO Monday,
/// months on the 1st.
pub(crate) fn statistics_bucket_floor(ts: Timestamp, bucket: &str) -> Timestamp {
    let date = ts.date();
    match bucket {
        "hour" => ts.start_of_hour(),
        "week" => {
            let monday = date - Duration::days(i64::from(date.weekday().number_days_from_monday()));
            Timestamp::from_utc(monday.midnight())
        }
        "month" => ts.start_of_month(),
        _ => Timestamp::from_utc(date.midnight()),
    }
}

/// The start of the bucket after `cursor`: hour/day/week step by a fixed
/// span, month advances to the 1st of the next month (mirroring
/// `dashboard_bucket_labels`).
pub(crate) fn statistics_bucket_next(cursor: Timestamp, bucket: &str) -> Option<Timestamp> {
    match bucket {
        "hour" => cursor.checked_add(Duration::hours(1)),
        "week" => cursor.checked_add(Duration::days(7)),
        "month" => cursor.next_month(),
        _ => cursor.checked_add(Duration::days(1)),
    }
}

/// Every bucket start covering `[from, to)`, used to zero-fill the statistics
/// time series so quiet periods chart as 0 instead of being skipped (the SQL
/// GROUP BY only yields non-empty buckets). #312
///
/// The axis never extends before the first bucket that actually holds data:
/// the "all time" preset sends a far-past sentinel `from`, and mirroring the
/// dashboard — whose "all" range starts at the earliest record — keeps that
/// meaning "the recorded span", not decades of empty buckets. Without any
/// data the requested range itself is enumerated, so the default view still
/// renders a flat zero axis. Spans past `MAX_STATISTICS_BUCKETS` return an
/// empty list and the series simply stay sparse.
pub(crate) fn statistics_bucket_starts(
    from: Timestamp,
    to: Timestamp,
    bucket: &str,
    earliest_data: Option<Timestamp>,
) -> Vec<Timestamp> {
    let mut cursor = statistics_bucket_floor(from, bucket);
    if let Some(earliest) = earliest_data {
        cursor = cursor.max(earliest);
    }
    let mut starts = Vec::new();
    while cursor < to {
        if starts.len() >= MAX_STATISTICS_BUCKETS {
            return Vec::new();
        }
        starts.push(cursor);
        match statistics_bucket_next(cursor, bucket) {
            Some(next) if next > cursor => cursor = next,
            _ => break,
        }
    }
    starts
}

#[derive(Default, Clone)]
pub(crate) struct UsageAgg {
    pub(crate) request_count: i64,
    pub(crate) input_tokens: i64,
    pub(crate) output_tokens: i64,
    duration_sum_ms: i64,
    duration_count: i64,
    cost_usd: Option<f64>,
    unpriced_request_count: i64,
}

impl UsageAgg {
    fn add(&mut self, row: &archivist_db::StatisticsUsageRow, cost: Option<f64>) {
        self.request_count += row.request_count;
        self.input_tokens += row.input_tokens;
        self.output_tokens += row.output_tokens;
        // Older artifacts may lack a duration. Only measured calls
        // contribute to the denominator, including a real zero.
        self.duration_sum_ms += row.duration_sum_ms;
        self.duration_count += row.duration_count;
        if let Some(cost) = cost {
            *self.cost_usd.get_or_insert(0.0) += cost;
        } else {
            self.unpriced_request_count += row.request_count;
        }
    }
    pub(crate) fn avg_ms(&self) -> Option<f64> {
        (self.duration_count > 0).then(|| self.duration_sum_ms as f64 / self.duration_count as f64)
    }
    fn to_json(&self, key_field: &str, key: &str) -> Value {
        json!({
            key_field: key,
            "request_count": self.request_count,
            "input_tokens": self.input_tokens,
            "output_tokens": self.output_tokens,
            "avg_duration_ms": self.avg_ms(),
            "estimated_cost_usd": self.cost_usd,
            "unpriced_request_count": self.unpriced_request_count,
        })
    }
}

/// Comprehensive Statistics page data: summary + time-series + per-provider /
/// per-model / per-stage breakdowns + pipeline throughput, over a custom range.
pub(crate) async fn statistics(
    State(state): State<AppState>,
    _auth: Authenticated,
    Query(query): Query<StatisticsQuery>,
) -> ApiResult<Json<Value>> {
    let now = Timestamp::now();
    let (from, to) = resolve_stat_range(query.from.as_deref(), query.to.as_deref(), now)?;
    let bucket = match query.bucket.as_deref().unwrap_or("day") {
        b @ ("hour" | "day" | "week" | "month") => b.to_owned(),
        _ => {
            return Err(ApiError::bad_request(
                "bucket must be hour, day, week or month",
            ));
        }
    };

    let usage = statistics_usage_rows(&state.pool, from, to, &bucket).await?;
    let throughput = statistics_throughput_rows(&state.pool, from, to, &bucket).await?;
    let settings = get_runtime_settings(&state.pool).await?;

    let mut total = UsageAgg::default();
    let mut by_provider: std::collections::BTreeMap<String, UsageAgg> = Default::default();
    let mut by_model: std::collections::BTreeMap<String, UsageAgg> = Default::default();
    let mut by_stage: std::collections::BTreeMap<String, UsageAgg> = Default::default();
    let mut series: std::collections::BTreeMap<Timestamp, UsageAgg> = Default::default();

    for row in &usage {
        // Price at the provider boundary, before merging a model or stage
        // that may be shared by providers with different token rates.
        let cost = provider_cost(
            &settings,
            &row.provider,
            row.input_tokens,
            row.output_tokens,
        );
        total.add(row, cost);
        by_provider
            .entry(row.provider.clone())
            .or_default()
            .add(row, cost);
        by_model
            .entry(row.model.clone())
            .or_default()
            .add(row, cost);
        by_stage
            .entry(row.stage.clone())
            .or_default()
            .add(row, cost);
        series.entry(row.bucket).or_default().add(row, cost);
    }

    // Pipeline throughput per bucket: succeeded / failed / cancelled.
    let mut throughput_series: std::collections::BTreeMap<Timestamp, (i64, i64, i64)> =
        Default::default();
    let (mut tot_ok, mut tot_fail, mut tot_cancel) = (0_i64, 0_i64, 0_i64);
    for row in &throughput {
        let entry = throughput_series.entry(row.bucket).or_default();
        match row.status.as_str() {
            "succeeded" => {
                entry.0 += row.job_count;
                tot_ok += row.job_count;
            }
            "failed" => {
                entry.1 += row.job_count;
                tot_fail += row.job_count;
            }
            _ => {
                entry.2 += row.job_count;
                tot_cancel += row.job_count;
            }
        }
    }

    // Zero-fill the shared bucket axis so both charts plot every bucket of
    // the range and quiet periods show as 0 instead of being compressed
    // away. #312
    let earliest_data = series.keys().chain(throughput_series.keys()).min().copied();
    for bucket_start in statistics_bucket_starts(from, to, &bucket, earliest_data) {
        series.entry(bucket_start).or_default();
        throughput_series.entry(bucket_start).or_default();
    }

    let to_series = |s: &std::collections::BTreeMap<Timestamp, UsageAgg>| -> Vec<Value> {
        s.iter()
            .map(|(bucket, agg)| agg.to_json("bucket", &bucket.to_rfc3339()))
            .collect()
    };

    Ok(Json(json!({
        "from": from.to_rfc3339(),
        "to": to.to_rfc3339(),
        "bucket": bucket,
        "summary": {
            "request_count": total.request_count,
            "input_tokens": total.input_tokens,
            "output_tokens": total.output_tokens,
            "avg_duration_ms": total.avg_ms(),
            "estimated_cost_usd": total.cost_usd,
            "unpriced_request_count": total.unpriced_request_count,
            "jobs_succeeded": tot_ok,
            "jobs_failed": tot_fail,
            "jobs_cancelled": tot_cancel,
        },
        "time_series": to_series(&series),
        "throughput_series": throughput_series.iter().map(|(bucket, (ok, fail, cancel))| json!({
            "bucket": bucket.to_rfc3339(),
            "succeeded": ok,
            "failed": fail,
            "cancelled": cancel,
        })).collect::<Vec<_>>(),
        "by_provider": by_provider.iter().map(|(name, agg)| agg.to_json("provider", name)).collect::<Vec<_>>(),
        "by_model": by_model.iter().map(|(name, agg)| agg.to_json("model", name)).collect::<Vec<_>>(),
        "by_stage": by_stage.iter().map(|(name, agg)| agg.to_json("stage", name)).collect::<Vec<_>>(),
    })))
}

fn provider_cost(
    settings: &RuntimeSettings,
    name: &str,
    input_tokens: i64,
    output_tokens: i64,
) -> Option<f64> {
    let provider = settings
        .ai
        .providers
        .iter()
        .find(|p| archivist_core::catalog_names_equal(&p.name, name))?;
    // Keep historical configurations with invalid rates out of estimates.
    if !provider.valid_token_prices() {
        return None;
    }
    let cost = input_tokens as f64 / 1_000_000.0 * provider.cost_per_1m_input_tokens_usd?
        + output_tokens as f64 / 1_000_000.0 * provider.cost_per_1m_output_tokens_usd?;
    cost.is_finite().then_some(cost)
}

pub(crate) fn enrich_provider_usage_costs(
    usage: &mut [ProviderUsageStats],
    settings: &RuntimeSettings,
) {
    for item in usage {
        item.estimated_cost_usd = provider_cost(
            settings,
            &item.provider,
            item.input_tokens,
            item.output_tokens,
        );
    }
}

pub(crate) fn enrich_dashboard_costs(
    stats: &mut DashboardStats,
    settings: &RuntimeSettings,
    entries: &[ProviderBucketEntry],
) {
    enrich_provider_usage_costs(&mut stats.provider_usage, settings);
    stats.kpis.cost_in_range_usd = month_to_date_cost(&stats.provider_usage);
    stats.cost_breakdown_by_provider = priced_series(
        &mut stats.provider_usage,
        &mut stats.cost_series,
        settings,
        entries,
    );
}

fn priced_series(
    rows: &mut [ProviderUsageStats],
    series: &mut [archivist_core::DashboardCostBucket],
    settings: &RuntimeSettings,
    entries: &[ProviderBucketEntry],
) -> Vec<DashboardProviderCostSummary> {
    let any_price = rows.iter().any(|row| row.estimated_cost_usd.is_some());
    let bucket_count = series.len();
    let bucket_index: HashMap<Timestamp, usize> = series
        .iter_mut()
        .enumerate()
        .map(|(idx, bucket)| {
            bucket.cost_usd = (bucket.request_count == 0 && any_price).then_some(0.0);
            (bucket.bucket, idx)
        })
        .collect();

    // The cost panel has one row per provider/model. Latency histories stay
    // stage-specific, even when both stages share the same model.
    let mut summaries = std::collections::BTreeMap::new();
    let mut usage_index = HashMap::new();
    for (idx, usage) in rows.iter_mut().enumerate() {
        usage.latency_history = vec![None; bucket_count];
        usage_index.insert(
            (
                usage.provider.clone(),
                usage.model.clone(),
                usage.stage.clone(),
            ),
            idx,
        );
        let summary = summaries
            .entry((usage.provider.clone(), usage.model.clone()))
            .or_insert_with(|| DashboardProviderCostSummary {
                provider: usage.provider.clone(),
                model: usage.model.clone(),
                request_count: 0,
                input_tokens: 0,
                output_tokens: 0,
                cost_usd: None,
                sparkline: vec![None; bucket_count],
            });
        summary.request_count += usage.request_count;
        summary.input_tokens += usage.input_tokens;
        summary.output_tokens += usage.output_tokens;
        if let Some(cost) = usage.estimated_cost_usd {
            *summary.cost_usd.get_or_insert(0.0) += cost;
        }
    }

    for entry in entries {
        let Some(&idx) = bucket_index.get(&entry.bucket) else {
            continue;
        };
        if let Some(&row) = usage_index.get(&(
            entry.provider.clone(),
            entry.model.clone(),
            entry.stage.clone(),
        )) {
            rows[row].latency_history[idx] = entry.avg_duration_ms;
        }
        if let Some(cost) = provider_cost(
            settings,
            &entry.provider,
            entry.input_tokens,
            entry.output_tokens,
        ) {
            *series[idx].cost_usd.get_or_insert(0.0) += cost;
            if let Some(summary) = summaries.get_mut(&(entry.provider.clone(), entry.model.clone()))
            {
                *summary.sparkline[idx].get_or_insert(0.0) += cost;
            }
        }
    }
    summaries.into_values().collect()
}

#[cfg(test)]
mod cost_tests {
    use super::*;

    #[test]
    fn missing_and_invalid_prices_are_distinct_from_a_configured_zero() {
        let mut settings = RuntimeSettings::default();
        let estimate =
            |settings: &RuntimeSettings| provider_cost(settings, "ollama", 1_000_000, 100);
        settings.ai.providers = vec![AiProviderSettings::ollama_default()];
        assert_eq!(estimate(&settings), Some(0.0));
        settings.ai.providers[0].cost_per_1m_input_tokens_usd = None;
        assert_eq!(estimate(&settings), None);
        for invalid in [-0.001, f64::INFINITY, f64::NAN] {
            settings.ai.providers[0].cost_per_1m_input_tokens_usd = Some(invalid);
            assert!(settings.ai.normalize_and_validate_providers().is_err());
            assert_eq!(estimate(&settings), None);
        }
        settings.ai.providers[0].cost_per_1m_input_tokens_usd = Some(0.000_01);
        settings.ai.normalize_and_validate_providers().unwrap();
        assert_eq!(estimate(&settings), Some(0.000_01));
    }

    #[test]
    fn each_bucket_uses_its_own_provider_prices_and_shared_model_rows_have_one_sparkline() {
        let mut settings = RuntimeSettings::default();
        let provider = |name: &str, rate: f64| AiProviderSettings {
            name: name.to_owned(),
            cost_per_1m_input_tokens_usd: Some(rate),
            cost_per_1m_output_tokens_usd: Some(0.0),
            ..AiProviderSettings::ollama_default()
        };
        settings.ai.providers = vec![provider("Fast", 1.0), provider("Deep", 9.0)];
        let a = Timestamp::now();
        let b = a + Duration::hours(1);
        let mut series = [a, b].map(|bucket| archivist_core::DashboardCostBucket {
            bucket,
            label: String::new(),
            cost_usd: None,
            request_count: if bucket == a { 2 } else { 1 },
            input_tokens: 1_000_000,
            output_tokens: 0,
        });
        let call =
            |bucket, provider: &str, stage: &str, input_tokens, latency| ProviderBucketEntry {
                bucket,
                provider: provider.to_owned(),
                model: "common".into(),
                stage: stage.to_owned(),
                input_tokens,
                output_tokens: 0,
                avg_duration_ms: Some(latency),
                request_count: 1,
            };
        let entries = [
            call(a, "fast", "ocr", 750_000, 50.0),
            call(a, "fast", "metadata", 250_000, 25.0),
            call(b, "deep", "metadata", 1_000_000, 200.0),
        ];
        let mut rows = entries.each_ref().map(|entry| ProviderUsageStats {
            provider: entry.provider.clone(),
            model: entry.model.clone(),
            stage: entry.stage.clone(),
            request_count: entry.request_count,
            avg_duration_ms: entry.avg_duration_ms.unwrap(),
            p95_duration_ms: 0,
            input_tokens: entry.input_tokens,
            output_tokens: entry.output_tokens,
            estimated_cost_usd: None,
            feedback_count: 0,
            positive_feedback: 0,
            negative_feedback: 0,
            acceptance_rate: None,
            latency_history: Vec::new(),
        });
        enrich_provider_usage_costs(&mut rows, &settings);
        let summary = priced_series(&mut rows, &mut series, &settings, &entries);
        assert_eq!(month_to_date_cost(&rows), Some(10.0));
        assert_eq!(series.map(|bucket| bucket.cost_usd), [Some(1.0), Some(9.0)]);
        assert_eq!(summary.len(), 2);
        let fast = summary.iter().find(|row| row.provider == "fast").unwrap();
        assert_eq!(fast.request_count, 2);
        assert_eq!(fast.sparkline, vec![Some(1.0), None]);
        assert_eq!(rows[0].latency_history, vec![Some(50.0), None]);
        assert_eq!(rows[1].latency_history, vec![Some(25.0), None]);
    }
}
