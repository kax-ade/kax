use std::borrow::Cow;
use std::fmt::Write as _;

use time::format_description::well_known::Rfc3339;
use time::{macros::format_description, OffsetDateTime, UtcDateTime};

const LEGACY_YEARS: std::ops::RangeInclusive<i32> = -262_143..=262_142;

pub(crate) struct VendorTimestamp {
    at: OffsetDateTime,
    leap_second: bool,
}

impl VendorTimestamp {
    pub(crate) fn parse(raw: &str) -> Option<Self> {
        if !matches!(raw.as_bytes().get(10), Some(b'T' | b't' | b' ')) {
            return None;
        }
        let leap_second = raw.as_bytes().get(17..19) == Some(b"60");
        let mut normalized = Cow::Borrowed(raw);
        // Preserve the legacy Unicode minus in offsets and the fraction of a leap second.
        if let Some(index) = raw.get(19..)?.find('\u{2212}') {
            let start = 19 + index;
            normalized.to_mut().replace_range(start..start + 3, "-");
        }
        if leap_second {
            normalized.to_mut().replace_range(17..19, "59");
        }
        let at = OffsetDateTime::parse(&normalized, &Rfc3339).ok()?;
        Some(Self { at, leap_second })
    }

    pub(crate) fn unix_seconds(seconds: i64) -> Option<Self> {
        let at = OffsetDateTime::from_unix_timestamp(seconds).ok()?;
        LEGACY_YEARS.contains(&at.year()).then_some(at.into())
    }

    pub(crate) fn epoch_millis(&self) -> i64 {
        (self.at.unix_timestamp() + i64::from(self.leap_second)) * 1_000
            + i64::from(self.at.millisecond())
    }

    pub(crate) fn mirror_timestamp(&self) -> Option<String> {
        // The event schema and browser date parser both refuse second 60.
        (!self.leap_second).then(|| format_utc_millis(self.at.to_utc()))
    }

    pub(crate) fn quota_timestamp(&self) -> String {
        let mut stamp = self
            .at
            .format(format_description!("[year]-[month]-[day]T[hour]:[minute]:"))
            .expect("the timestamp format uses only date and time components");
        let second = self.at.second() + u8::from(self.leap_second);
        write!(&mut stamp, "{second:02}").expect("writing to a String cannot fail");
        let nanos = self.at.nanosecond();
        // Quota values use the smallest group of three digits that preserves the fraction.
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
        let offset = self.at.offset().whole_minutes();
        let sign = if offset < 0 { '-' } else { '+' };
        let minutes = offset.unsigned_abs();
        write!(&mut stamp, "{sign}{:02}:{:02}", minutes / 60, minutes % 60)
            .expect("writing to a String cannot fail");
        stamp
    }
}

impl From<OffsetDateTime> for VendorTimestamp {
    fn from(at: OffsetDateTime) -> Self {
        Self {
            at,
            leap_second: false,
        }
    }
}

pub(crate) fn iso_of(ms: i64) -> String {
    let at = UtcDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000)
        .ok()
        .filter(|at| LEGACY_YEARS.contains(&at.year()))
        .unwrap_or(UtcDateTime::UNIX_EPOCH);
    format_utc_millis(at)
}

fn format_utc_millis(at: UtcDateTime) -> String {
    at.format(format_description!(
        "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z"
    ))
    .expect("the timestamp format uses only UTC date and time components")
}
