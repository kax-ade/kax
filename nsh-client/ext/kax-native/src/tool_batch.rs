//! The host may emit indexed results in completion order or plain results in
//! source order. Never guess when indexes are missing or duplicated.
use serde_json::{Value, json};

// A failed or yielded script can contain JSON too. Only strip the complete
// success envelope; leave anything else to fail closed as combined output.
fn emitted(text: &str) -> Option<&str> {
    let mut lines = text.splitn(4, '\n');
    if lines.next()?.trim_end_matches('\r') != "Script completed" {
        return Some(text.trim());
    }
    let wall = lines
        .next()?
        .trim_end_matches('\r')
        .strip_prefix("Wall time")?;
    let seconds = wall
        .strip_prefix(':')
        .unwrap_or(wall)
        .trim_start_matches(' ')
        .strip_suffix(" seconds")?;
    if seconds.is_empty()
        || !seconds.bytes().all(|b| b.is_ascii_digit() || b == b'.')
        || lines.next()?.trim_end_matches('\r') != "Output:"
    {
        return None;
    }
    Some(lines.next()?.trim())
}

// One text block can contain a whole JSON array or several adjacent JSON
// records. Adjacent arrays are themselves individual command results.
fn append_text(text: &str, records: &mut Vec<Value>, count: usize, single: bool) -> Option<()> {
    let mut values = serde_json::Deserializer::from_str(emitted(text)?).into_iter::<Value>();
    let first = values.next()?.ok()?;
    let mut rest = values.peekable();
    if single
        && count > 1
        && rest.peek().is_none()
        && let Value::Array(array) = first
    {
        records.extend(array);
    } else {
        records.push(first);
        for item in rest {
            if records.len() >= count {
                return None;
            }
            records.push(item.ok()?);
        }
    }
    (records.len() <= count).then_some(())
}

pub fn decode(output: &str, count: usize, ordered: bool) -> Option<Vec<Value>> {
    if count == 0 || count > 20_000 {
        return None;
    }
    let mut records = Vec::new();
    // The bridge sends the original typed result, not its display preview.
    match serde_json::from_str(output).ok()? {
        Value::String(text) => append_text(&text, &mut records, count, true)?,
        Value::Array(blocks) => {
            // Only tagged content is a transport envelope. Raw arrays may
            // contain strings, arrays or command objects with text fields.
            if blocks.iter().any(|v| {
                matches!(
                    v["type"].as_str(),
                    Some("text" | "image" | "image_url" | "input_image")
                )
            }) {
                for block in &blocks {
                    if block["type"] != "text" || records.len() >= count {
                        return None;
                    }
                    append_text(
                        block["text"].as_str()?,
                        &mut records,
                        count,
                        blocks.len() == 1,
                    )?;
                }
            } else {
                records = blocks;
            }
        }
        _ => return None,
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

// Read literal arguments only. Never interpolate a template or guess at
// unknown escapes. JSON handles the double-quoted subset, including Unicode.
fn literal(source: &str) -> Option<(String, &str)> {
    let source = source.trim_start();
    let mut chars = source.chars();
    let quote = chars.next()?;
    if matches!(quote, '\'' | '`') {
        let mut value = String::new();
        while let Some(ch) = chars.next() {
            value.push(match ch {
                c if c == quote => return Some((value, chars.as_str())),
                '$' if quote == '`' && chars.as_str().starts_with('{') => return None,
                '\r' | '\n' if quote != '`' => return None,
                '\r' => {
                    if chars.as_str().starts_with('\n') {
                        chars.next();
                    }
                    '\n'
                }
                '\\' => match chars.next()? {
                    c @ ('\\' | '\'' | '"' | '`') => c,
                    'n' => '\n',
                    'r' => '\r',
                    't' => '\t',
                    _ => return None,
                },
                c => c,
            });
        }
        return None;
    }
    let mut strings = serde_json::Deserializer::from_str(source).into_iter::<String>();
    let value = strings.next()?.ok()?;
    Some((value, &source[strings.byte_offset()..]))
}

/// Batch helpers accept either a script or a literal exec_command request.
/// Only timing and output limits are redundant once the complete output is
/// verified. Keep wrappers carrying other information, such as a workdir.
fn helper_argument(source: &str) -> Option<(String, &str)> {
    let Some(mut rest) = source.trim_start().strip_prefix('{') else {
        return literal(source);
    };
    let mut command = None;
    let mut seen = std::collections::HashSet::new();
    loop {
        rest = rest.trim_start();
        if let Some(tail) = rest.strip_prefix('}') {
            return Some((command?, tail));
        }
        let (field, tail) = if rest.starts_with(['\'', '"']) {
            literal(rest)?
        } else {
            let end = rest.find(|c: char| !c.is_ascii_lowercase() && c != '_')?;
            (rest[..end].to_owned(), &rest[end..])
        };
        rest = tail.trim_start().strip_prefix(':')?.trim_start();
        if !seen.insert(field.clone()) {
            return None;
        }
        match field.as_str() {
            "cmd" => {
                let (value, tail) = literal(rest)?;
                command = Some(value);
                rest = tail;
            }
            "yield_time_ms" | "max_output_tokens" => {
                let end = rest.find(|c: char| !c.is_ascii_digit())?;
                if end > 1 && rest.starts_with('0') {
                    return None;
                }
                rest[..end].parse::<u32>().ok()?;
                rest = &rest[end..];
            }
            _ => return None,
        }
        rest = rest.trim_start();
        if !rest.starts_with('}') {
            rest = rest.strip_prefix(',')?;
        }
    }
}

fn helper_commands(source: &str) -> Option<Vec<String>> {
    let mut source = source.trim();
    if let Some(header) = source.strip_prefix("// @exec:") {
        let (options, rest) = header.split_once('\n')?;
        let options = options.strip_suffix('\r').unwrap_or(options);
        if options.contains(['\r', '\u{2028}', '\u{2029}']) {
            return None;
        }
        serde_json::from_str::<Value>(options).ok()?.as_object()?;
        source = rest.trim_start();
    }
    let rest = source.strip_prefix("await")?;
    if !rest.starts_with(char::is_whitespace) {
        return None;
    }
    source = rest;
    for token in ["eval", "(", "load", "("] {
        source = source.trim_start().strip_prefix(token)?;
    }
    let (name, rest) = literal(source)?;
    if name.is_empty() || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
        return None;
    }
    source = rest;
    for token in [")", ")", "("] {
        source = source.trim_start().strip_prefix(token)?;
    }
    // Some stored helpers take one array instead of variadic commands.
    // Accept only literal, flat arrays and require them to be the sole argument.
    let array = source.trim_start().strip_prefix('[');
    let close = if array.is_some() { ']' } else { ')' };
    source = array.unwrap_or(source);
    let mut commands = Vec::new();
    while commands.len() < 64 {
        let (command, rest) = helper_argument(source)?;
        commands.push(command);
        let rest = rest.trim_start();
        let after_comma = rest.strip_prefix(',').map(str::trim_start);
        if let Some(mut end) = after_comma.unwrap_or(rest).strip_prefix(close) {
            if array.is_some() {
                end = end.trim_start();
                end = end
                    .strip_prefix(',')
                    .unwrap_or(end)
                    .trim_start()
                    .strip_prefix(')')?;
            }
            return matches!(end.trim(), "" | ";").then_some(commands);
        }
        source = after_comma?;
    }
    None
}

/// A stored JS helper is opaque. Only fold a literal invocation whose entire
/// argument list and output can be read back from successful native rows.
/// Never resolve the stored function or evaluate any transcript text.
pub fn repeated_helper(raw: &str) -> Option<()> {
    if raw.len() > 2_000_000 {
        return None;
    }
    let rows: Vec<Value> = serde_json::from_str(raw).ok()?;
    let (call, rest) = rows.split_first()?;
    let (result, frames) = rest.split_last()?;
    let commands = helper_commands(call["input"]["input"].as_str()?)?;
    let output = result["output"].as_str()?;
    let attachments = |row: &Value| match row.get("attachments") {
        None | Some(Value::Null) => false,
        Some(Value::Array(files)) => !files.is_empty(),
        _ => true,
    };
    if frames.len() != commands.len() * 2
        || output.lines().next() != Some("Script completed")
        || result["isError"] != false
        || result.get("exitCode").is_some_and(|code| code != 0)
        || attachments(result)
        || call["toolCallId"].as_str()? != result["toolCallId"].as_str()?
    {
        return None;
    }
    let mut expected = std::collections::HashMap::new();
    let mut ids = std::collections::HashSet::from([call["toolCallId"].as_str()?]);
    let mut pending = std::collections::HashMap::new();
    for frame in frames {
        let id = frame["toolCallId"].as_str()?;
        if !id.starts_with("exec-") || attachments(frame) {
            return None;
        }
        if let Some(name) = frame.get("name") {
            if name != "commandExecution" || frame.get("output").is_some() || !ids.insert(id) {
                return None;
            }
            pending.insert(id, frame["input"]["command"].as_str()?);
        } else if frame["exitCode"] != 0
            || frame["isError"] != false
            || expected
                .insert(pending.remove(id)?, frame["output"].as_str()?)
                .is_some()
        {
            return None;
        }
    }
    if !pending.is_empty() {
        return None;
    }
    // Promise.all emits in argument order, not the order in the rollout.
    let mut body = emitted(output)?;
    for command in commands {
        let part = expected.remove(command.as_str())?.trim();
        if !part.is_empty() {
            let rest = body.strip_prefix(part)?;
            if !rest.is_empty() && !rest.starts_with(char::is_whitespace) {
                return None;
            }
            body = rest.trim_start();
        }
    }
    body.is_empty().then_some(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn helper_syntax_preserves_unmatched_output_and_never_evaluates_source() {
        let mut rows = json!([
            {"toolCallId":"cell","input":{"input":""}},
            {"toolCallId":"exec-a","name":"commandExecution","input":{"command":"git status"}},
            {"toolCallId":"exec-a","exitCode":0,"isError":false,"output":"clean\n"},
            {"toolCallId":"cell","isError":false,"output":"Script completed\nWall time: 1 seconds\nOutput:\nclean"}
        ]);
        for (source, fold) in [
            ("await eval(load('batch'))('git status');", true),
            ("await eval(load('batch'))(['git status']);", true),
            (
                "await eval(load('batch'))([ {cmd:'git status'}, ], );",
                true,
            ),
            ("await eval(load('batch'))(['git status'], other())", false),
            ("await eval(load('batch'))(['git status', ...more])", false),
            ("await eval(load('batch'))([['git status']])", false),
            ("await eval(load('batch'))(['git status',,])", false),
            ("await eval(load('batch'))(['git status')", false),
            ("await eval(load('batch'))('git status', );", true),
            (
                "await eval(load('batch'))({cmd:'git status',yield_time_ms:10})",
                true,
            ),
            (
                r#"await eval(load('batch'))({"max_output_tokens":150, "cmd":"git status",})"#,
                true,
            ),
            (
                "await eval(load('batch'))({cmd:'git status',cmd:'git status'})",
                false,
            ),
            (
                "await eval(load('batch'))({cmd:'git status',workdir:'/other'})",
                false,
            ),
            (
                "await eval(load('batch'))({cmd:'git status',max_output_tokens:limit()})",
                false,
            ),
            (
                "await eval(load('batch'))({cmd:'git status',...extra})",
                false,
            ),
            (
                "await eval(load('batch'))({cmd:'git status',yield_time_ms:010})",
                false,
            ),
            (
                "await eval(load('batch'))({cmd:'git status',yield_time_ms:1,yield_time_ms:2})",
                false,
            ),
            (
                "await eval(load('batch'))({cmd:'git status',login:false})",
                false,
            ),
            (
                "await eval(load('batch'))({cmd:'git status',max_output_tokens:1e3})",
                false,
            ),
            ("await eval(load('batch'))(`git status`)", true),
            ("await eval(load('batch'))(`git ${'status'}`)", false),
            (
                "// @exec: {\"a\":\"\u{2028}other()//\"}\nawait eval(load('batch'))('git status')",
                false,
            ),
            (
                "// @exec: invalid\nawait eval(load('batch'))('git status')",
                false,
            ),
            (
                "// @exec: {\"yield_time_ms\":10}\r\nawait eval( load(\"batch\") )( \"git status\" );",
                true,
            ),
            ("await eval(load('batch'))('git status'); other()", false),
            ("await eval(load('batch'))(load('cmd'))", false),
            (
                "// some notes\nawait eval(load('batch'))('git status')",
                false,
            ),
            ("await eval(load('batch'))('git status' + '')", false),
        ] {
            rows[0]["input"]["input"] = json!(source);
            assert_eq!(
                repeated_helper(&rows.to_string()).is_some(),
                fold,
                "{source}"
            );
        }
    }

    #[test]
    fn quoted_helper_arguments_are_bounded() {
        for arg in [
            "'a\nb'",
            "'a\rb'",
            "'a\\qb'",
            "`a${x}`",
            r#"`\\${x}`"#,
            "`a\\",
            "`a\\`",
        ] {
            assert!(literal(arg).is_none());
        }
        for (source, value) in [
            (r#"'git log --format=\'%h\''"#, "git log --format='%h'"),
            ("'a\\nb'", "a\nb"),
            ("`a\r\nb`", "a\nb"),
            ("`a\rb`", "a\nb"),
            ("`a\\rb`", "a\rb"),
            ("'a${x}'", "a${x}"),
            (r#"`echo \`a\``"#, "echo `a`"),
            (r#"`dir C:\\repo`"#, r#"dir C:\repo"#),
        ] {
            assert_eq!(literal(source), Some((value.to_owned(), "")));
        }
        for count in [64, 65] {
            let args = vec!["'cmd'"; count].join(",");
            let source = format!("await eval(load('batch'))({args})");
            assert_eq!(helper_commands(&source).is_some(), count == 64);
        }
    }

    #[test]
    fn parallel_helper_requires_one_later_result_per_command() {
        let mut rows = json!([
            {"toolCallId":"cell","input":{"input":r#"await eval(load("batch"))("git status","git diff")"#}},
            {"toolCallId":"exec-a","name":"commandExecution","input":{"command":"git status"}},
            {"toolCallId":"exec-b","name":"commandExecution","input":{"command":"git diff"}},
            {"toolCallId":"exec-a","exitCode":0,"isError":false,"output":"modified"},
            {"toolCallId":"exec-b","exitCode":0,"isError":false,"output":"patch"},
            {"toolCallId":"cell","isError":false,"output":"Script completed\nWall time: 1 seconds\nOutput:\nmodified\npatch"}
        ]);
        assert!(repeated_helper(&rows.to_string()).is_some());
        rows.as_array_mut().unwrap().swap(3, 4);
        assert!(repeated_helper(&rows.to_string()).is_some());
        for (i, key, value) in [
            (2, "toolCallId", json!("exec-a")),
            (3, "toolCallId", json!("exec-a")),
            (3, "toolCallId", json!("exec-unknown")),
            (3, "attachments", json!([{}])),
            (3, "isError", json!(true)),
            (4, "output", json!("different")),
        ] {
            let mut changed = rows.clone();
            changed[i][key] = value;
            assert!(repeated_helper(&changed.to_string()).is_none(), "{key}");
        }
        rows.as_array_mut().unwrap().swap(2, 3);
        assert!(repeated_helper(&rows.to_string()).is_none());
    }

    #[test]
    fn keep_the_only_record_of_a_failed_or_ambiguous_helper() {
        let rows = json!([
            {"toolCallId":"cell","input":{"input":r#"await eval(load("batch"))("git status")"#}},
            {"toolCallId":"exec-a","name":"commandExecution","input":{"command":"git status"}},
            {"toolCallId":"exec-a","exitCode":0,"isError":false,"output":"clean\n"},
            {"toolCallId":"cell","isError":false,"output":"Script completed\nWall time: 1 seconds\nOutput:\nclean"}
        ]);
        assert!(repeated_helper(&rows.to_string()).is_some());
        for (i, key, value) in [
            (1, "input", json!({"command":"other"})),
            (2, "exitCode", json!(1)),
            (2, "toolCallId", json!("exec-b")),
            (3, "isError", json!(true)),
            (3, "exitCode", json!(1)),
            (3, "attachments", json!([{}])),
            (3, "output", json!("Script running with cell ID 123\nclean")),
        ] {
            let mut changed = rows.clone();
            changed[i][key] = value;
            assert!(repeated_helper(&changed.to_string()).is_none(), "{key}");
        }
    }

    #[test]
    fn adjacent_arrays_are_individual_results() {
        let items = decode(&json!(r#"[]["x","y"]"#).to_string(), 2, true).unwrap();
        assert_eq!(items[0]["result"], json!([]));
        assert_eq!(items[1]["result"], json!(["x", "y"]));
        assert!(decode(&json!(r#"{"i":7}{"status":"ok"}"#).to_string(), 2, true).is_some());
    }

    #[test]
    fn refuses_ambiguous_results_instead_of_assigning_them_to_the_wrong_command() {
        assert!(decode("[1,2]", 2, false).is_none());
        let row = r#"{"i":0,"status":"fulfilled","value":1}"#;
        assert!(decode(&json!(format!("{row}\n{row}")).to_string(), 2, true).is_none());
        assert!(decode(&json!(row).to_string(), 2, true).is_none());
    }

    #[test]
    fn distinguishes_raw_values_from_separate_text_blocks() {
        let raw = json!(["ok", "1", {"text":"plain","exit_code":0}]);
        let rows = decode(&raw.to_string(), 3, true).unwrap();
        for (index, row) in rows.iter().enumerate() {
            assert_eq!(row["result"], raw[index]);
        }
        let a = json!({"type":"text","text":"[]"});
        let b = json!({"type":"text","text":"[1,2]"});
        let separate = decode(&json!([a, b]).to_string(), 2, true).unwrap();
        assert_eq!(separate[0]["result"], json!([]));
        assert_eq!(separate[1]["result"], json!([1, 2]));
        assert!(decode(&json!([b,{"type":"image"}]).to_string(), 2, true).is_none());
    }

    #[test]
    fn text_blocks_preserve_rejections_and_require_complete_indexes() {
        let first = json!({"type":"text","text":"Script completed\nWall time 0.3 seconds\nOutput:\n{\"i\":1,\"status\":\"rejected\",\"reason\":\"denied\"}"});
        let second =
            json!({"type":"text","text":"{\"i\":0,\"status\":\"fulfilled\",\"value\":\"ok\"}"});
        let rows = decode(&json!([first, second]).to_string(), 2, false).unwrap();
        assert_eq!(rows[0], json!({"result":"ok","isError":false}));
        assert_eq!(rows[1], json!({"result":"denied","isError":true}));
        for invalid in [
            first.clone(),
            json!({"text":"{}"}),
            json!({"text":"Script running with cell ID 1\n{}"}),
        ] {
            assert!(decode(&json!([first, invalid]).to_string(), 2, true).is_none());
        }
    }
}
