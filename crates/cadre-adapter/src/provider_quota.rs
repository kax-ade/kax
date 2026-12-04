//! Normalize only provider-reported plan limits. No token-cost estimates or credential reads.
use cadre_protocol::generated::{ProviderQuota, ProviderQuotaWindow};
use serde_json::Value;

use crate::timestamps::VendorTimestamp;

fn percent(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .filter(|v| v.is_finite() && (0.0..=100.0).contains(v))
}

fn reset(value: &Value) -> Option<String> {
    value
        .as_str()
        .and_then(VendorTimestamp::parse)
        .or_else(|| value.as_i64().and_then(VendorTimestamp::unix_seconds))
        .map(|date| date.quota_timestamp())
}

fn snapshot(available: bool, windows: Vec<ProviderQuotaWindow>) -> ProviderQuota {
    ProviderQuota {
        available,
        measured_at: VendorTimestamp::from(time::OffsetDateTime::now_utc()).quota_timestamp(),
        windows,
    }
}

#[cfg(test)]
fn claude(value: &Value) -> Result<ProviderQuota, String> {
    if value["rate_limits_available"] == false {
        return Ok(snapshot(false, Vec::new()));
    }
    let Some(limits) = value["rate_limits"]
        .as_object()
        .filter(|_| value["rate_limits_available"] == true)
    else {
        return Err("Claude did not report plan limits".into());
    };
    let mut windows: Vec<ProviderQuotaWindow> = limits
        .iter()
        .filter_map(|(id, raw)| {
            let minutes = match id.as_str() {
                "five_hour" => 300.0,
                "seven_day" | "seven_day_opus" | "seven_day_sonnet" | "seven_day_oauth_apps" => {
                    10080.0
                }
                _ => return None,
            };
            raw.as_object()?;
            Some(ProviderQuotaWindow {
                id: id.clone(),
                label: match id.as_str() {
                    "seven_day_opus" => Some("Opus".into()),
                    "seven_day_sonnet" => Some("Sonnet".into()),
                    "seven_day_oauth_apps" => Some("Connected apps".into()),
                    _ => None,
                },
                minutes: Some(minutes),
                used_percent: percent(&raw["utilization"]),
                resets_at: reset(&raw["resets_at"]),
            })
        })
        .collect();
    if let Some(scoped) = limits.get("model_scoped").and_then(Value::as_array) {
        for (index, raw) in scoped.iter().enumerate() {
            let Some(label) = raw["display_name"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
            else {
                continue;
            };
            windows.push(ProviderQuotaWindow {
                id: format!("model:{index}"),
                label: Some(label.into()),
                minutes: Some(10080.0),
                used_percent: percent(&raw["utilization"]),
                resets_at: reset(&raw["resets_at"]),
            });
        }
    }
    Ok(snapshot(true, windows))
}

pub(crate) fn codex(value: &Value) -> Result<ProviderQuota, String> {
    let buckets: Vec<(&str, &Value)> = match value["rateLimitsByLimitId"]
        .as_object()
        .filter(|m| !m.is_empty())
    {
        Some(by_id) => by_id.iter().map(|(id, v)| (id.as_str(), v)).collect(),
        None => vec![("codex", &value["rateLimits"])],
    };
    let mut windows = Vec::new();
    let mut reported = false;
    for (fallback, bucket) in buckets {
        if !bucket.is_object() {
            continue;
        }
        reported = true;
        let id = bucket["limitId"].as_str().unwrap_or(fallback);
        for slot in ["primary", "secondary"] {
            let raw = &bucket[slot];
            if !raw.is_object() {
                continue;
            }
            windows.push(ProviderQuotaWindow {
                id: format!("{id}:{slot}"),
                label: (id != "codex")
                    .then(|| bucket["limitName"].as_str().unwrap_or(id).to_string()),
                minutes: raw["windowDurationMins"]
                    .as_f64()
                    .filter(|n| n.is_finite() && *n > 0.0),
                used_percent: percent(&raw["usedPercent"]),
                resets_at: reset(&raw["resetsAt"]),
            });
        }
    }
    if !reported {
        return Err("Codex did not report plan limits".into());
    }
    Ok(snapshot(!windows.is_empty(), windows))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn quota_reset_preserves_offsets_precision_and_epoch_bounds() {
        for (value, expected) in [
            (json!(0), Some("1970-01-01T00:00:00+00:00")),
            (
                json!("1970-01-01t00:00:00.1z"),
                Some("1970-01-01T00:00:00.100+00:00"),
            ),
            (
                json!("1970-01-01 00:00:00.000001−00:01"),
                Some("1970-01-01T00:00:00.000001-00:01"),
            ),
            (
                json!("2017-01-01T00:59:60.987654321987+01:00"),
                Some("2017-01-01T00:59:60.987654321+01:00"),
            ),
            (
                json!(253_402_300_800_i64),
                Some("+10000-01-01T00:00:00+00:00"),
            ),
            (json!(i64::MAX), None),
            (json!("1970-01-01x00:00:00Z"), None),
        ] {
            assert_eq!(reset(&value).as_deref(), expected, "{value}");
        }
    }
    #[test]
    fn quota_preserves_actual_windows_and_never_infers_zero() {
        let quota = codex(&json!({"rateLimits":{"primary":{"usedPercent":35,"windowDurationMins":300,"resetsAt":1800000000},"secondary":{"usedPercent":120,"windowDurationMins":10080}}})).unwrap();
        assert_eq!(quota.windows.len(), 2);
        assert_eq!(quota.windows[0].used_percent, Some(35.0));
        assert!(quota.windows[0].resets_at.is_some());
        assert_eq!(quota.windows[1].used_percent, None);
        assert_eq!(quota.windows[1].minutes, Some(10080.0));
        assert!(codex(&json!({})).is_err());
        assert!(
            !claude(&json!({"rate_limits_available":false}))
                .unwrap()
                .available
        );
        let quota = claude(&json!({"rate_limits_available":true,"rate_limits":{"five_hour":{"utilization":17},"seven_day":{"utilization":60,"resets_at":"bad"}}})).unwrap();
        assert_eq!(quota.windows[0].used_percent, Some(17.0));
        assert_eq!(quota.windows[1].resets_at, None);
        let scoped = claude(&json!({"rate_limits_available":true,"rate_limits":{"model_scoped":[{"display_name":"Fable","utilization":23}]}})).unwrap();
        assert_eq!(scoped.windows[0].label.as_deref(), Some("Fable"));
        assert_eq!(scoped.windows[0].used_percent, Some(23.0));
    }
}
