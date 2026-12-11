//! UTC timestamp formatting and parsing for the daemon and CLI.

use std::borrow::Cow;

use time::format_description::well_known::Rfc3339;
use time::{macros::format_description, OffsetDateTime, UtcDateTime};

/// Format UTC with a literal `Z` and exactly three fractional digits, truncating sub-milliseconds.
pub fn format_utc_millis(at: UtcDateTime) -> String {
    at.format(format_description!(
        "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z"
    ))
    .expect("the timestamp format uses only UTC date and time components")
}

/// The system clock as Unix milliseconds.
pub fn now_ms() -> i64 {
    let at = UtcDateTime::now();
    at.unix_timestamp() * 1_000 + i64::from(at.millisecond())
}

/// Convert epoch milliseconds within Chrono's UTC year range. Callers choose the fallback.
pub fn from_epoch_millis(ms: i64) -> Option<UtcDateTime> {
    UtcDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000)
        .ok()
        .filter(|at| (-262_143..=262_142).contains(&at.year()))
}

/// Parse an RFC 3339 timestamp into Unix seconds and nanoseconds.
///
/// Preserves the legacy parser's space separator, Unicode minus in the offset, and leap-second
/// fractions. In a leap second the Unix seconds refer to second 59 and nanoseconds start at
/// one billion.
pub fn parse_rfc3339(stamp: &str) -> Option<(i64, u32)> {
    if !matches!(stamp.as_bytes().get(10), Some(b'T' | b't' | b' ')) {
        return None;
    }
    let leap = stamp.as_bytes().get(17..19) == Some(b"60");
    let mut normalized = Cow::Borrowed(stamp);
    // The previous parser accepted a Unicode minus in the offset. Its leap-second fractions
    // are also significant, while time's RFC 3339 parser would replace them with the final ns of 59.
    if let Some(index) = stamp.get(19..)?.find('\u{2212}') {
        let start = 19 + index;
        normalized.to_mut().replace_range(start..start + 3, "-");
    }
    if leap {
        normalized.to_mut().replace_range(17..19, "59");
    }
    let at = OffsetDateTime::parse(&normalized, &Rfc3339).ok()?;
    Some((
        at.unix_timestamp(),
        at.nanosecond() + u32::from(leap) * 1_000_000_000,
    ))
}

/// Parse an RFC 3339 timestamp as epoch milliseconds using the legacy leap-second conversion.
pub fn parse_ms(stamp: &str) -> Option<i64> {
    let (seconds, nanos) = parse_rfc3339(stamp)?;
    Some(seconds * 1_000 + i64::from(nanos / 1_000_000))
}
