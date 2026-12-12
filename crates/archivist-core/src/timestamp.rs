//! UTC timestamps shared by the API, audit hashes and PostgreSQL.
use std::fmt;
use std::ops::{Add, Sub};
use std::str::FromStr;

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use time::format_description::well_known::Rfc3339;
use time::macros::format_description;
use time::{Date, Duration, Month, OffsetDateTime, PrimitiveDateTime, UtcOffset};

pub fn calendar_date(year: i32, month: u32, day: u32) -> Option<Date> {
    Date::from_calendar_date(
        year,
        Month::try_from(u8::try_from(month).ok()?).ok()?,
        day.try_into().ok()?,
    )
    .ok()
}

pub fn parse_date(raw: &str) -> Result<Date, time::error::Parse> {
    Date::parse(
        raw,
        format_description!("[year]-[month padding:none]-[day padding:none]"),
    )
}

/// An instant in UTC. The JSON representation is also an input to both
/// versions of the audit hash. Preserve the original fractional digit groups.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Timestamp(OffsetDateTime);

impl Timestamp {
    pub fn now() -> Self {
        Self(OffsetDateTime::now_utc())
    }

    pub fn from_utc(value: PrimitiveDateTime) -> Self {
        Self(value.assume_utc())
    }

    pub fn date(self) -> Date {
        self.0.date()
    }

    pub fn hour(self) -> u8 {
        self.0.hour()
    }

    pub fn minute(self) -> u8 {
        self.0.minute()
    }

    pub fn unix_timestamp(self) -> i64 {
        self.0.unix_timestamp()
    }

    pub fn truncate_micros(self) -> Self {
        Self(
            self.0
                .replace_microsecond(self.0.microsecond())
                .expect("existing microsecond"),
        )
    }

    pub fn checked_add(self, duration: Duration) -> Option<Self> {
        self.0.checked_add(duration).map(Self)
    }

    pub fn start_of_hour(self) -> Self {
        Self::from_utc(
            self.date()
                .with_hms(self.hour(), 0, 0)
                .expect("existing hour"),
        )
    }

    pub fn start_of_month(self) -> Self {
        Self::from_utc(
            self.date()
                .replace_day(1)
                .expect("first of month")
                .midnight(),
        )
    }

    pub fn next_month(self) -> Option<Self> {
        let month = self.0.month().next();
        let year = self.0.year() + i32::from(month == Month::January);
        Date::from_calendar_date(year, month, 1)
            .ok()
            .map(|d| Self::from_utc(d.midnight()))
    }

    fn rfc3339(self, suffix: &str, fixed_micros: bool) -> String {
        let (hour, minute, second, nanos) = self.0.to_hms_nano();
        let fraction = if fixed_micros {
            format!(".{:06}", nanos / 1_000)
        } else if nanos == 0 {
            String::new()
        } else if nanos.is_multiple_of(1_000_000) {
            format!(".{:03}", nanos / 1_000_000)
        } else if nanos.is_multiple_of(1_000) {
            format!(".{:06}", nanos / 1_000)
        } else {
            format!(".{nanos:09}")
        };
        format!(
            "{}T{hour:02}:{minute:02}:{second:02}{fraction}{suffix}",
            self.date()
        )
    }

    pub fn to_rfc3339(self) -> String {
        self.rfc3339("+00:00", false)
    }

    pub fn to_rfc3339_micros(self) -> String {
        self.rfc3339("Z", true)
    }
}

impl FromStr for Timestamp {
    type Err = &'static str;
    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        OffsetDateTime::parse(raw, &Rfc3339)
            .map_err(|_| "invalid RFC3339 timestamp")?
            .checked_to_offset(UtcOffset::UTC)
            .map(Self)
            .ok_or("timestamp outside UTC range")
    }
}

impl Serialize for Timestamp {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.rfc3339("Z", false))
    }
}

impl<'de> Deserialize<'de> for Timestamp {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        String::deserialize(deserializer)?
            .parse()
            .map_err(serde::de::Error::custom)
    }
}

impl fmt::Display for Timestamp {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.rfc3339("Z", false))
    }
}

impl Add<Duration> for Timestamp {
    type Output = Self;
    fn add(self, rhs: Duration) -> Self {
        Self(self.0 + rhs)
    }
}

impl Sub<Duration> for Timestamp {
    type Output = Self;
    fn sub(self, rhs: Duration) -> Self {
        Self(self.0 - rhs)
    }
}

impl Sub for Timestamp {
    type Output = Duration;
    fn sub(self, rhs: Self) -> Duration {
        self.0 - rhs.0
    }
}

#[cfg(feature = "postgres")]
mod postgres {
    use super::*;
    use sqlx::postgres::{PgArgumentBuffer, PgTypeInfo, PgValueRef};
    use sqlx::{BoxDynError, Decode, Encode, IsNull, Postgres, Type};

    impl Type<Postgres> for Timestamp {
        fn type_info() -> PgTypeInfo {
            <OffsetDateTime as Type<Postgres>>::type_info()
        }
    }

    impl Encode<'_, Postgres> for Timestamp {
        fn encode_by_ref(&self, buf: &mut PgArgumentBuffer) -> Result<IsNull, BoxDynError> {
            <OffsetDateTime as Encode<Postgres>>::encode_by_ref(&self.0, buf)
        }
    }

    impl<'r> Decode<'r, Postgres> for Timestamp {
        fn decode(value: PgValueRef<'r>) -> Result<Self, BoxDynError> {
            <OffsetDateTime as Decode<Postgres>>::decode(value).map(Self)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn historical_json_and_audit_cursor_precision_are_stable() {
        for (input, expected) in [
            ("2026-05-01T01:30:00+02:00", "2026-04-30T23:30:00Z"),
            ("2026-05-01T00:00:00.1Z", "2026-05-01T00:00:00.100Z"),
            ("2026-05-01T00:00:00.1234Z", "2026-05-01T00:00:00.123400Z"),
            (
                "2026-05-01T00:00:00.1234567Z",
                "2026-05-01T00:00:00.123456700Z",
            ),
            (
                "2026-05-01T00:00:00.000000001Z",
                "2026-05-01T00:00:00.000000001Z",
            ),
        ] {
            let parsed: Timestamp = serde_json::from_value(serde_json::json!(input)).unwrap();
            assert_eq!(serde_json::to_value(parsed).unwrap(), expected);
            assert_eq!(expected.parse::<Timestamp>().unwrap(), parsed);
        }
        let before_epoch: Timestamp = "1969-12-31T23:59:59.123456789Z".parse().unwrap();
        assert_eq!(
            before_epoch.to_rfc3339_micros(),
            "1969-12-31T23:59:59.123456Z"
        );
        assert_eq!(
            before_epoch.truncate_micros().to_rfc3339(),
            "1969-12-31T23:59:59.123456+00:00"
        );
        let whole: Timestamp = "2026-01-01T00:00:00Z".parse().unwrap();
        assert_eq!(whole.to_rfc3339_micros(), "2026-01-01T00:00:00.000000Z");
        assert!("2026-02-29T10:00:00Z".parse::<Timestamp>().is_err());
        assert!("2026-01-01T10:00:00".parse::<Timestamp>().is_err());
    }

    #[test]
    fn document_dates_remain_calendar_dates() {
        let leap_day = parse_date("2024-02-29").unwrap();
        assert_eq!(serde_json::to_value(leap_day).unwrap(), "2024-02-29");
        assert_eq!(
            serde_json::from_value::<Date>(serde_json::json!("2024-02-29")).unwrap(),
            leap_day
        );
        assert_eq!(parse_date("2024-2-9").unwrap().to_string(), "2024-02-09");
        assert!(parse_date("2023-02-29").is_err());
        assert!(calendar_date(2026, 257, 1).is_none());
        assert!(calendar_date(2026, 1, 257).is_none());
    }
}
