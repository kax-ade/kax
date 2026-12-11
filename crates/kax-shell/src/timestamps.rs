use std::borrow::Cow;
use std::fmt::Write as _;

use time::format_description::well_known::Rfc3339;
use time::{macros::format_description, OffsetDateTime, UtcDateTime};

pub(crate) fn now_ms() -> i64 {
    let at = UtcDateTime::now();
    at.unix_timestamp() * 1_000 + i64::from(at.millisecond())
}

pub(crate) fn format_utc_millis(at: UtcDateTime) -> String {
    at.format(format_description!(
        "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z"
    ))
    .expect("the timestamp format uses only UTC date and time components")
}

pub(crate) fn format_reply_started_at(at: UtcDateTime) -> String {
    let mut stamp = at
        .format(format_description!(
            "[year]-[month]-[day]T[hour]:[minute]:[second]"
        ))
        .expect("the timestamp format uses only UTC date and time components");
    let nanos = at.nanosecond();
    // The existing reply registry format uses groups of three fractional digits and +00:00.
    if nanos != 0 {
        let (fraction, width) = if nanos.is_multiple_of(1_000_000) {
            (nanos / 1_000_000, 3)
        } else if nanos.is_multiple_of(1_000) {
            (nanos / 1_000, 6)
        } else {
            (nanos, 9)
        };
        write!(&mut stamp, ".{fraction:0width$}").expect("writing to a String cannot fail");
    }
    stamp.push_str("+00:00");
    stamp
}

pub(crate) fn parse_rfc3339_ms(stamp: &str) -> Option<i64> {
    if !matches!(stamp.as_bytes().get(10), Some(b'T' | b't' | b' ')) {
        return None;
    }
    let leap = stamp.as_bytes().get(17..19) == Some(b"60");
    let mut normalized = Cow::Borrowed(stamp);
    // Older registry records can contain a Unicode minus in the offset. Preserve the fraction
    // of a leap second by parsing second 59 and adding a second to its Unix timestamp.
    if let Some(index) = stamp.get(19..)?.find('\u{2212}') {
        let start = 19 + index;
        normalized.to_mut().replace_range(start..start + 3, "-");
    }
    if leap {
        normalized.to_mut().replace_range(17..19, "59");
    }
    let at = OffsetDateTime::parse(&normalized, &Rfc3339).ok()?;
    Some((at.unix_timestamp() + i64::from(leap)) * 1_000 + i64::from(at.millisecond()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use time::macros::utc_datetime;

    #[test]
    fn the_shell_clocks_preserve_their_timestamp_spellings() {
        assert_eq!(
            format_utc_millis(utc_datetime!(2026-08-15 10:00:00.012999999)),
            "2026-08-15T10:00:00.012Z"
        );
        assert_eq!(
            format_utc_millis(utc_datetime!(2026-08-15 10:00:00)),
            "2026-08-15T10:00:00.000Z"
        );
        for (at, expected) in [
            (
                utc_datetime!(2026-08-15 10:00:00),
                "2026-08-15T10:00:00+00:00",
            ),
            (
                utc_datetime!(2026-08-15 10:00:00.01),
                "2026-08-15T10:00:00.010+00:00",
            ),
            (
                utc_datetime!(2026-08-15 10:00:00.000001),
                "2026-08-15T10:00:00.000001+00:00",
            ),
            (
                utc_datetime!(2026-08-15 10:00:00.000000001),
                "2026-08-15T10:00:00.000000001+00:00",
            ),
        ] {
            assert_eq!(format_reply_started_at(at), expected);
        }
    }
}
