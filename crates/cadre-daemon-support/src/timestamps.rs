use std::borrow::Cow;

use time::format_description::well_known::Rfc3339;
use time::{macros::format_description, OffsetDateTime, UtcDateTime};

pub(crate) fn format_utc_millis(at: UtcDateTime) -> String {
    at.format(format_description!(
        "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z"
    ))
    .expect("the timestamp format uses only UTC date and time components")
}

/// Order a point in a leap second after second 59 of that minute and before the next minute.
/// The fractional component starts at one billion in a leap second, matching Chrono's parser.
pub(crate) fn parse_rfc3339(stamp: &str) -> Option<(i64, u32)> {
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
