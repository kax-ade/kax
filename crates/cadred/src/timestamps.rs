use cadre_daemon_support::timestamps::format_utc_millis;
use time::UtcDateTime;

pub(crate) fn now_nanos() -> i64 {
    i64::try_from(UtcDateTime::now().unix_timestamp_nanos()).unwrap_or_default()
}

pub(crate) fn now_utc_millis() -> String {
    format_utc_millis(UtcDateTime::now())
}

#[cfg(test)]
pub(crate) fn format_utc_rfc3339(at: UtcDateTime) -> String {
    use time::macros::format_description;
    let format = match at.nanosecond() {
        0 => format_description!("[year]-[month]-[day]T[hour]:[minute]:[second]+00:00"),
        ns if ns.is_multiple_of(1_000_000) => {
            format_description!(
                "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]+00:00"
            )
        }
        ns if ns.is_multiple_of(1_000) => {
            format_description!(
                "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:6]+00:00"
            )
        }
        _ => format_description!(
            "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:9]+00:00"
        ),
    };
    at.format(format)
        .expect("the timestamp format uses only UTC date and time components")
}
