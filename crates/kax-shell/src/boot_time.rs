use std::str::FromStr;

use time::{Date, Month, Time, UtcDateTime};

#[derive(Clone, Copy)]
enum Layout {
    MonthDayYear,
    DayMonthYear,
    YearMonthDay,
}

/// Read only the first informative line, as a malformed result must leave the reboot gate closed.
pub(crate) fn parse_net_statistics_since(text: &str) -> Option<i64> {
    let stamp = text
        .lines()
        .map(str::trim_start)
        .find(|line| line.starts_with("Statistics since"))?
        .trim_start_matches("Statistics since")
        .trim();
    [
        Layout::MonthDayYear,
        Layout::DayMonthYear,
        Layout::YearMonthDay,
    ]
    .into_iter()
    .find_map(|layout| parse(stamp, layout))
}

fn parse(mut stamp: &str, layout: Layout) -> Option<i64> {
    // Numeric fields accept leading whitespace and consume up to their legacy format width.
    // A sign makes the year unbounded in width, subject to the date range below.
    let (year, month, day) = match layout {
        Layout::YearMonthDay => {
            let year = number(&mut stamp, 4, true)?;
            stamp = stamp.strip_prefix('-')?;
            let month = number(&mut stamp, 2, false)?;
            stamp = stamp.strip_prefix('-')?;
            (year, month, number(&mut stamp, 2, false)?)
        }
        Layout::MonthDayYear | Layout::DayMonthYear => {
            let first = number(&mut stamp, 2, false)?;
            stamp = stamp.strip_prefix('/')?;
            let second = number(&mut stamp, 2, false)?;
            stamp = stamp.strip_prefix('/')?;
            let year = number(&mut stamp, 4, true)?;
            match layout {
                Layout::MonthDayYear => (year, first, second),
                _ => (year, second, first),
            }
        }
    };
    let mut hour: u8 = number(&mut stamp, 2, false)?;
    stamp = stamp.strip_prefix(':')?;
    let minute = number(&mut stamp, 2, false)?;
    stamp = stamp.strip_prefix(':')?;
    let second: u8 = number(&mut stamp, 2, false)?;
    if matches!(layout, Layout::MonthDayYear) {
        if !(1..=12).contains(&hour) {
            return None;
        }
        let period = stamp.trim_start();
        if period.eq_ignore_ascii_case("pm") {
            hour = hour % 12 + 12;
        } else if period.eq_ignore_ascii_case("am") {
            hour %= 12;
        } else {
            return None;
        }
    } else if !stamp.is_empty() {
        return None;
    }
    if !(-262_143..=262_142).contains(&year) {
        return None;
    }
    let date = Date::from_calendar_date(year, Month::try_from(month).ok()?, day).ok()?;
    // A Windows wall clock has no offset here. Keep treating it as UTC, including the legacy
    // epoch conversion of second 60 to the next Unix second.
    let leap = second == 60;
    let ordinary_second = second - u8::from(leap);
    let time = Time::from_hms(hour, minute, ordinary_second).ok()?;
    Some((UtcDateTime::new(date, time).unix_timestamp() + i64::from(leap)) * 1_000)
}

fn number<T: FromStr>(stamp: &mut &str, max_width: usize, signed: bool) -> Option<T> {
    let trimmed = stamp.trim_start();
    let sign = usize::from(signed && trimmed.starts_with(['+', '-']));
    let width = if sign == 0 { max_width } else { usize::MAX };
    let digits = trimmed[sign..]
        .bytes()
        .take(width)
        .take_while(u8::is_ascii_digit)
        .count();
    let (prefix, rest) = trimmed.split_at(sign + digits);
    let value = prefix.parse().ok()?;
    *stamp = rest;
    Some(value)
}
