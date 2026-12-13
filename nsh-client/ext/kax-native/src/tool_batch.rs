//! The host may emit indexed results in completion order or plain results in
//! source order. Never guess when indexes are missing or duplicated.
use serde_json::{Value, json};

pub fn decode(output: &str, count: usize, ordered: bool) -> Option<Vec<Value>> {
    if count == 0 || count > 20_000 {
        return None;
    }
    let mut records = Vec::new();
    for item in serde_json::Deserializer::from_str(output).into_iter::<Value>() {
        records.push(item.ok()?);
        if records.len() > count {
            return None;
        }
    }
    if records.len() == 1 && count > 1 {
        let Value::Array(values) = records.pop()? else {
            return None;
        };
        records = values;
    }
    if records.len() != count {
        return None;
    }
    let indexed = records.iter().any(|value| {
        value.get("i").is_some()
            && matches!(value["status"].as_str(), Some("fulfilled" | "rejected"))
    });
    if !ordered && !indexed {
        return None;
    }
    let mut matched = vec![None; count];
    for (position, mut record) in records.into_iter().enumerate() {
        let index = if indexed {
            usize::try_from(record.get("i")?.as_u64()?).ok()?
        } else {
            position
        };
        let slot = matched.get_mut(index)?;
        if slot.is_some() {
            return None;
        }
        let (result, failed) = match record.get("status").and_then(Value::as_str) {
            Some("fulfilled") => (record.get_mut("value")?.take(), false),
            Some("rejected") => (record.get_mut("reason")?.take(), true),
            _ if !indexed => (record, false),
            _ => return None,
        };
        *slot = Some(json!({"result": result, "isError": failed}));
    }
    matched.into_iter().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adjacent_arrays_are_individual_results() {
        let items = decode(r#"[]["x","y"]"#, 2, true).unwrap();
        assert_eq!(items[0]["result"], json!([]));
        assert_eq!(items[1]["result"], json!(["x", "y"]));
        assert!(decode(r#"{"i":7}{"status":"ok"}"#, 2, true).is_some());
    }

    #[test]
    fn refuses_ambiguous_results_instead_of_assigning_them_to_the_wrong_command() {
        assert!(decode("[1,2]", 2, false).is_none());
        let row = r#"{"i":0,"status":"fulfilled","value":1}"#;
        assert!(decode(&format!("{row}\n{row}"), 2, true).is_none());
        assert!(decode(row, 2, true).is_none());
    }
}
