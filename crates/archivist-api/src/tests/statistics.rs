//! Statistics range/bucket and inventory date filter tests.

use crate::*;

#[tokio::test]
#[ignore = "requires DATABASE_URL pointing to a disposable PostgreSQL 18 database"]
async fn statistics_prices_shared_models_and_counts_only_measured_durations() -> anyhow::Result<()>
{
    use crate::test_support::{TestApi, harness_user, security_db_state};
    let state = security_db_state().await.expect("disposable database");
    let pool = state.pool.clone();
    let (_, admin) = harness_user(&pool, "usage-example", &[Role::Admin]).await;
    let old: Option<Value> = sqlx::query_scalar("select value from settings where key='runtime'")
        .fetch_optional(&pool)
        .await?;
    let mut settings = RuntimeSettings::default();
    let provider = |name: &str, input, output| AiProviderSettings {
        name: name.into(),
        cost_per_1m_input_tokens_usd: Some(input),
        cost_per_1m_output_tokens_usd: Some(output),
        ..AiProviderSettings::ollama_default()
    };
    settings.ai.providers = vec![provider("ollama", 2.0, 3.0), provider("Zürich", 5.0, 7.0)];
    sqlx::query("insert into settings (key, value) values ('runtime',$1) on conflict (key) do update set value=excluded.value")
        .bind(serde_json::to_value(&settings)?).execute(&pool).await?;
    sqlx::query(
        r#"with sample as (
             insert into pipeline_runs (paperless_document_id,mode,trigger_tag,status,stages)
             values (51,'manual_review','manual','succeeded','["ocr","metadata"]') returning id
           )
           insert into ai_artifacts (run_id,provider,model,stage,input_hash,created_at,input_tokens,output_tokens,duration_ms)
           select id,provider,model,stage,'usage','2021-01-04T09:04:00Z',src,dest,ms
           from sample cross join (values
             ('ollama','shared','ocr',500000,0,100),
             ('ollama','shared','ocr',500000,0,null),
             ('ollama','solo','metadata',0,1000000,300),
             ('ZÜRICH','shared','ocr',1000000,0,400),
             ('ZÜRICH','shared','metadata',0,1000000,500),
             ('Unpriced','shared','metadata',1000000,1000000,200)
           ) as r(provider,model,stage,src,dest,ms)"#
    ).execute(&pool).await?;
    let api = TestApi::new(state);
    let response = api
        .send(
            Method::GET,
            "/api/statistics?from=2021-01-04&to=2021-01-05&bucket=day",
            &admin,
            None,
        )
        .await;
    if let Some(old) = old {
        sqlx::query("update settings set value=$1 where key='runtime'")
            .bind(old)
            .execute(&pool)
            .await?;
    } else {
        sqlx::query("delete from settings where key='runtime'")
            .execute(&pool)
            .await?;
    }
    assert_eq!(response.status, StatusCode::OK);
    let body = response.body;
    assert_eq!(body["summary"]["request_count"], 6);
    assert_eq!(body["summary"]["avg_duration_ms"], 300.0);
    assert_eq!(body["summary"]["estimated_cost_usd"], 17.0);
    assert_eq!(body["summary"]["unpriced_request_count"], 1);
    for key in ["by_provider", "by_model", "by_stage", "time_series"] {
        let rows = body[key].as_array().unwrap();
        assert_eq!(
            rows.iter()
                .filter_map(|r| r["estimated_cost_usd"].as_f64())
                .sum::<f64>(),
            17.0,
            "{key}"
        );
        assert_eq!(
            rows.iter()
                .map(|r| r["unpriced_request_count"].as_i64().unwrap())
                .sum::<i64>(),
            1,
            "{key}"
        );
    }
    assert_eq!(body["by_model"][0]["model"], "shared");
    assert_eq!(body["by_model"][0]["estimated_cost_usd"], 14.0);
    assert_eq!(body["by_stage"][1]["stage"], "ocr");
    assert_eq!(body["by_stage"][1]["estimated_cost_usd"], 7.0);
    assert!(body["time_series"][1]["avg_duration_ms"].is_null());
    Ok(())
}

fn utc(y: i32, m: u32, d: u32, h: u8, min: u8, s: u8) -> Timestamp {
    Timestamp::from_utc(
        archivist_core::calendar_date(y, m, d)
            .unwrap()
            .with_hms(h, min, s)
            .unwrap(),
    )
}

#[test]
fn stat_bare_date_to_covers_the_whole_day() {
    // #301: a bare `to` date is the EXCLUSIVE end of that day, a bare
    // `from` its first instant. RFC3339 inputs keep their own time.
    assert_eq!(
        parse_stat_datetime("2026-06-11", StatBound::Start),
        Some(utc(2026, 6, 11, 0, 0, 0))
    );
    assert_eq!(
        parse_stat_datetime("2026-06-11", StatBound::End),
        Some(utc(2026, 6, 12, 0, 0, 0))
    );
    assert_eq!(
        parse_stat_datetime("2026-06-11T08:30:00Z", StatBound::End),
        Some(utc(2026, 6, 11, 8, 30, 0))
    );
    assert_eq!(parse_stat_datetime("not-a-date", StatBound::End), None);
}

#[test]
fn inventory_date_filters_parse_or_reject() {
    // #315: absent/blank means "no filter"; present-but-garbage is a 400
    // (same contract as the statistics range, #312) instead of silently
    // matching nothing against the typed date column.
    assert_eq!(
        parse_inventory_date_filter("date_from", None).unwrap(),
        None
    );
    assert_eq!(
        parse_inventory_date_filter("date_from", Some("  ")).unwrap(),
        None
    );
    assert_eq!(
        parse_inventory_date_filter("date_from", Some("2026-06-11")).unwrap(),
        archivist_core::calendar_date(2026, 6, 11)
    );
    assert!(parse_inventory_date_filter("date_to", Some("11.06.2026")).is_err());
    assert!(parse_inventory_date_filter("date_to", Some("2026-13-40")).is_err());
}

#[test]
fn statistics_default_view_includes_today() {
    // Default view (no from/to): `to` is "now", so data recorded earlier
    // today is inside the half-open [from, to) window. #301
    let now = utc(2026, 6, 11, 15, 45, 0);
    let (from, to) = resolve_stat_range(None, None, now).expect("default range");
    assert_eq!(to, now);
    assert_eq!(from, now - Duration::days(30));
    let earlier_today = utc(2026, 6, 11, 0, 5, 0);
    assert!(from <= earlier_today && earlier_today < to);

    // The UI used to send `to=<today>` as a bare date; that must also
    // cover the whole current day instead of cutting off at midnight.
    let (_, to) = resolve_stat_range(None, Some("2026-06-11"), now).expect("bare to");
    assert_eq!(to, utc(2026, 6, 12, 0, 0, 0));
    assert!(now < to);
}

#[test]
fn statistics_single_day_range_is_valid() {
    // #301: `from == to` on a bare date means "exactly that day", not an
    // empty range rejected with 400.
    let now = utc(2026, 6, 11, 15, 45, 0);
    let (from, to) =
        resolve_stat_range(Some("2026-06-10"), Some("2026-06-10"), now).expect("single-day range");
    assert_eq!(from, utc(2026, 6, 10, 0, 0, 0));
    assert_eq!(to, utc(2026, 6, 11, 0, 0, 0));

    // Inverted bounds are still rejected.
    assert!(resolve_stat_range(Some("2026-06-11"), Some("2026-06-10"), now).is_err());
}

#[test]
fn statistics_unparseable_bounds_are_rejected() {
    // #312: defaults only apply to ABSENT bounds; garbage is a 400, not a
    // silent fallback to the default range.
    let now = utc(2026, 6, 11, 15, 45, 0);
    assert!(resolve_stat_range(Some("not-a-date"), None, now).is_err());
    assert!(resolve_stat_range(None, Some("2026-13-77"), now).is_err());

    // Blank values count as absent, not as garbage.
    let (from, to) = resolve_stat_range(Some(" "), Some(""), now).expect("blank = defaults");
    assert_eq!(to, now);
    assert_eq!(from, now - Duration::days(30));
}

#[test]
fn statistics_bucket_floor_mirrors_date_trunc() {
    let ts = utc(2026, 6, 11, 15, 45, 7); // a Thursday
    assert_eq!(
        statistics_bucket_floor(ts, "hour"),
        utc(2026, 6, 11, 15, 0, 0)
    );
    assert_eq!(
        statistics_bucket_floor(ts, "day"),
        utc(2026, 6, 11, 0, 0, 0)
    );
    // date_trunc('week') floors to the ISO Monday.
    assert_eq!(
        statistics_bucket_floor(ts, "week"),
        utc(2026, 6, 8, 0, 0, 0)
    );
    assert_eq!(
        statistics_bucket_floor(ts, "month"),
        utc(2026, 6, 1, 0, 0, 0)
    );
}

#[test]
fn statistics_bucket_next_steps_each_granularity() {
    let monday = utc(2026, 6, 8, 0, 0, 0);
    assert_eq!(
        statistics_bucket_next(monday, "hour"),
        Some(utc(2026, 6, 8, 1, 0, 0))
    );
    assert_eq!(
        statistics_bucket_next(monday, "day"),
        Some(utc(2026, 6, 9, 0, 0, 0))
    );
    assert_eq!(
        statistics_bucket_next(monday, "week"),
        Some(utc(2026, 6, 15, 0, 0, 0))
    );
    assert_eq!(
        statistics_bucket_next(utc(2026, 6, 1, 0, 0, 0), "month"),
        Some(utc(2026, 7, 1, 0, 0, 0))
    );
    // Month rollover across the year boundary.
    assert_eq!(
        statistics_bucket_next(utc(2026, 12, 1, 0, 0, 0), "month"),
        Some(utc(2027, 1, 1, 0, 0, 0))
    );
}

#[test]
fn statistics_zero_fill_enumerates_the_requested_range() {
    // #312: every bucket of [from, to) appears, including empty interior /
    // trailing ones, mirroring dashboard_bucket_labels. With no data at
    // all the requested range itself is enumerated (flat zero axis).
    let from = utc(2026, 6, 9, 12, 0, 0);
    let to = utc(2026, 6, 11, 15, 45, 0);
    assert_eq!(
        statistics_bucket_starts(from, to, "day", None),
        vec![
            utc(2026, 6, 9, 0, 0, 0),
            utc(2026, 6, 10, 0, 0, 0),
            utc(2026, 6, 11, 0, 0, 0),
        ]
    );
    // The axis never starts before the first bucket holding data.
    assert_eq!(
        statistics_bucket_starts(from, to, "day", Some(utc(2026, 6, 10, 0, 0, 0))),
        vec![utc(2026, 6, 10, 0, 0, 0), utc(2026, 6, 11, 0, 0, 0)]
    );
}

#[test]
fn statistics_zero_fill_clamps_all_time_to_earliest_data() {
    // "all time" (far-past from): the axis starts at the earliest bucket
    // that actually has data, mirroring the dashboard's "all" range...
    let from = utc(2000, 1, 1, 0, 0, 0);
    let to = utc(2026, 6, 11, 15, 0, 0);
    let earliest = Some(utc(2026, 6, 9, 0, 0, 0));
    assert_eq!(
        statistics_bucket_starts(from, to, "day", earliest),
        vec![
            utc(2026, 6, 9, 0, 0, 0),
            utc(2026, 6, 10, 0, 0, 0),
            utc(2026, 6, 11, 0, 0, 0),
        ]
    );
    // ...stays sparse without any data (the sentinel span blows the cap)...
    assert!(statistics_bucket_starts(from, to, "day", None).is_empty());
    // ...and stays sparse when even the data span exceeds the cap.
    let ancient = Some(utc(2000, 2, 7, 0, 0, 0));
    assert!(statistics_bucket_starts(from, to, "hour", ancient).is_empty());
}
