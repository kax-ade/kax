//! Attribute pull requests to a session without evaluating transcript commands.
//! Mirrors plugins/git-panel/history.ts. Input consists of validated history
//! records, ordered oldest first across a bounded set of daemon pages.
use regex::Regex;
use serde_json::{Value, json};
use std::{collections::HashMap, sync::LazyLock};
use url::Url;

pub(crate) fn evidence(raw: &str) -> String {
    let Ok(rows) = serde_json::from_str::<Vec<Value>>(raw) else {
        return json!({"prs":[],"complete":false}).to_string();
    };
    let mut pending = HashMap::new();
    let mut prs = Vec::new();
    let mut complete = true;
    for row in &rows {
        let event = &row["event"];
        let data = &event["data"];
        let id = data["toolCallId"].as_str();
        let (input, result, native) = match event["kind"].as_str() {
            Some("pr") => {
                prs.push(data.clone());
                continue;
            }
            Some("status") if data["phase"] == "codex_command_completed" => {
                (&data["detail"], &data["detail"], true)
            }
            Some("tool_call") => {
                if let Some(id) = id {
                    pending.insert(id, &data["input"]);
                }
                continue;
            }
            Some("tool_result") => {
                let Some(input) = id.and_then(|id| pending.remove(id)) else {
                    continue;
                };
                (input, data, false)
            }
            _ => continue,
        };
        let command = if input["command"].is_null() {
            &input["cmd"]
        } else {
            &input["command"]
        };
        let (attempted, attributable) = creation(command);
        if attributable
            && successful(result, native)
            && let Some(pr) = result["output"].as_str().and_then(single_pr)
        {
            prs.push(pr);
        } else if attempted {
            complete = false;
        }
    }
    json!({"prs":prs,"complete":complete}).to_string()
}

fn successful(data: &Value, native: bool) -> bool {
    let code = data["exitCode"].as_f64();
    if native && code.is_none() && !data["isError"].is_boolean() {
        return false;
    }
    if data["isError"] == true || code.is_some_and(|n| n != 0.0) {
        return false;
    }
    // Legacy direct results carry the verdict in the output envelope.
    static CODE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^-?[0-9]+").unwrap());
    static ZERO: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^0\b").unwrap());
    !data["output"].as_str().is_some_and(|out| {
        out.lines().any(|line| {
            line.strip_prefix("Process exited with code ")
                .is_some_and(|s| CODE.is_match(s) && !ZERO.is_match(s))
        })
    })
}

fn single_pr(output: &str) -> Option<Value> {
    let mut urls = output.lines().take(500).filter_map(|line| {
        let url = Url::parse(line.trim()).ok()?;
        if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
            return None;
        }
        let path = url.path().strip_suffix('/').unwrap_or(url.path());
        let mut parts = path.strip_prefix('/')?.split('/');
        let owner = parts.next()?;
        let repo = parts.next()?;
        if owner.is_empty() || repo.is_empty() || parts.next()? != "pull" {
            return None;
        }
        let number = parts.next()?;
        if number.starts_with('0')
            || !number.bytes().all(|b| b.is_ascii_digit())
            || parts.next().is_some()
        {
            return None;
        }
        let number = number.parse::<u64>().ok()?;
        // Reject numbers JavaScript cannot represent before counting candidates.
        if number >= 1 << 53 {
            return None;
        }
        Some(json!({"repository":format!("{owner}/{repo}"),"number":number,"url":url.as_str()}))
    });
    let pr = urls.next()?;
    urls.next().is_none().then_some(pr)
}

// A failed or ambiguous creation attempt makes the history partial. An
// unrelated command with a URL in its output contributes nothing.
fn creation(command: &Value) -> (bool, bool) {
    let text = if let Some(s) = command.as_str() {
        s
    } else {
        let Some(words) = command
            .as_array()
            .and_then(|a| a.iter().map(Value::as_str).collect::<Option<Vec<_>>>())
        else {
            return (false, false);
        };
        if let [shell, "-lc" | "-c", script] = words.as_slice()
            && matches!(basename(shell), "sh" | "bash" | "zsh")
        {
            *script
        } else {
            // Never reinterpret an argument containing '; gh pr create' as shell syntax.
            let argv = words.into_iter().map(str::to_owned).collect::<Vec<_>>();
            let attempted = is_creation(&argv);
            return (attempted, attempted);
        }
    };
    static ATTEMPT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?:^|[\s;&|(/\\])gh(?:\.exe)?(?:\s+(?:-R|--repo|--hostname)\s+\S+)*\s+pr\s+create\b",
        )
        .unwrap()
    });
    let attempted = ATTEMPT.is_match(text);
    let Some(segments) = segments(skip_body_file(text)) else {
        return (attempted, false);
    };
    let Some(index) = segments.iter().position(|part| is_creation(part)) else {
        return (attempted, false);
    };
    let quiet = segments[..index].iter().all(|p| {
        p[0] == "cd"
            || (p[0] == "git" && matches!(p.get(1).map(String::as_str), Some("add" | "push")))
    }) && segments[index + 1..].iter().all(|p| quiet_followup(p));
    (true, quiet)
}

fn basename(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}
fn gh_args(mut words: &[String]) -> &[String] {
    while let Some((name, _)) = words.first().and_then(|s| s.split_once('=')) {
        if name.is_empty()
            || name.starts_with(|c: char| c.is_ascii_digit())
            || !name.bytes().all(|b| b == b'_' || b.is_ascii_alphanumeric())
        {
            break;
        }
        words = &words[1..];
    }
    let Some((bin, mut args)) = words.split_first() else {
        return &[];
    };
    if !matches!(basename(bin).to_ascii_lowercase().as_str(), "gh" | "gh.exe") {
        return &[];
    }
    while args.len() >= 2 && matches!(args[0].as_str(), "--repo" | "-R" | "--hostname") {
        args = &args[2..];
    }
    args
}
fn is_creation(words: &[String]) -> bool {
    let args = gh_args(words);
    matches!(args,[pr,action,..] if pr=="pr" && action=="create")
        && !args.iter().any(|a| a == "--dry-run")
}
fn quiet_followup(words: &[String]) -> bool {
    if words == ["git", "status", "--short"] {
        return true;
    }
    let args = gh_args(words);
    if !matches!(args,[pr,action,..] if pr=="pr" && action=="view") {
        return false;
    }
    let mut flags = &args[2..];
    if flags.len() >= 2
        && matches!(flags[0].as_str(), "-R" | "--repo")
        && !flags[1].starts_with('-')
    {
        flags = &flags[2..];
    }
    if flags.len() == 3 && !flags[0].starts_with('-') {
        flags = &flags[1..];
    }
    flags.len() == 2
        && flags[0] == "--json"
        && !flags[1].is_empty()
        && flags[1]
            .bytes()
            .all(|b| b == b',' || b.is_ascii_alphabetic())
}

// Recognize only a literal here-string written to the same temporary path.
fn skip_body_file(s: &str) -> &str {
    static OPEN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^\s*(\$\w+)\s*=\s*Join-Path\s+\$env:TEMP\s+'[^'\r\n]+'\s*;\s*@'\r?\n")
            .unwrap()
    });
    static WRITE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^'@\s*\|\s*Set-Content\s+-LiteralPath\s+(\$\w+)\s+-Encoding\s+utf8\s*;")
            .unwrap()
    });
    static CLOSE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^'@[^\r\n]*").unwrap());
    if let Some(start) = OPEN.captures(s) {
        let rest = &s[start[0].len()..];
        if let Some(line) = CLOSE.find(rest)
            && let Some(end) = WRITE.captures(line.as_str())
            && start[1].eq_ignore_ascii_case(&end[1])
        {
            return &rest[line.start() + end[0].len()..];
        }
    }
    s
}

// Accept only simple words and separators. Never expand a substitution or
// infer which branch of a pipeline or fallback supplied a URL.
fn segments(text: &str) -> Option<Vec<Vec<String>>> {
    let mut parts = Vec::new();
    let mut words = Vec::new();
    let mut word = String::new();
    let mut quote = None;
    let mut chars = text.chars().chain(['\n']).peekable();
    while let Some(c) = chars.next() {
        if c == '\\' && quote != Some('\'') {
            word.push(chars.next()?);
            continue;
        }
        if let Some(q) = quote {
            if q == '"' && matches!(c, '$' | '`') {
                return None;
            }
            if c == q {
                quote = None;
            } else {
                word.push(c);
            }
            continue;
        }
        match c {
            '\'' | '"' => quote = Some(c),
            '&' if chars.peek() == Some(&'&') => {
                chars.next();
            }
            ';' | '\n' => {}
            '$' if (!word.is_empty() || !words.is_empty())
                && chars
                    .peek()
                    .is_some_and(|ch| ch.is_ascii_alphabetic() || *ch == '_') =>
            {
                word.push(c);
                continue;
            }
            '$' | '|' | '&' | '(' | ')' | '<' | '>' | '`' | '{' | '}' => return None,
            _ if c.is_whitespace() => {}
            _ => {
                word.push(c);
                continue;
            }
        }
        if quote.is_some() {
            continue;
        }
        if !word.is_empty() {
            words.push(std::mem::take(&mut word));
        }
        if matches!(c, '&' | ';' | '\n') && !words.is_empty() {
            parts.push(std::mem::take(&mut words));
        }
    }
    (quote.is_none() && words.is_empty() && word.is_empty()).then_some(parts)
}

#[cfg(test)]
mod tests {
    use super::*;
    const URL: &str = "https://github.com/owner/repo/pull/12";
    fn native(command: Value, output: &str, code: Value) -> Value {
        let events = json!([{"event":{"kind":"status","data":{"phase":"codex_command_completed","detail":{"command":command,"exitCode":code,"output":output}}}}]);
        serde_json::from_str(&evidence(&events.to_string())).unwrap()
    }
    #[test]
    fn shell_and_argv_evidence() {
        for cmd in [
            json!(["/bin/zsh", "-lc", "git push && gh pr create --fill"]),
            json!(["gh", "pr", "create", "--body", "a || b"]),
            json!("GH_REPO=o/r gh pr create --body 'a || b'"),
            json!("/usr/bin/gh --repo o/r pr create; gh pr view 12 --json url,title"),
            json!(
                "$p = Join-Path $env:TEMP 'x.md'; @'\ntext\n'@ | Set-Content -LiteralPath $p -Encoding utf8; gh pr create --body-file $p"
            ),
        ] {
            assert_eq!(
                native(cmd.clone(), URL, json!(0))["prs"][0]["number"],
                12,
                "{cmd}"
            );
        }
    }
    #[test]
    fn ignores_unsafe_numbers_and_recognizes_legacy_success() {
        let output = format!(
            "Process exited with code 0.\n{URL}\nhttps://github.com/o/r/pull/9007199254740993"
        );
        assert_eq!(
            native(json!("gh pr create"), &output, json!(0))["prs"][0]["number"],
            12
        );
        let closing = "'@ | Set-Content -LiteralPath $p -Encoding utf8;";
        let command = format!(
            "$p = Join-Path $env:TEMP 'x.md'; @'\nexample: {closing}\n{closing}\ngh pr create --body-file $p"
        );
        assert_eq!(
            native(json!(command), URL, json!(0))["prs"][0]["number"],
            12
        );
    }
    #[test]
    fn never_attribute_ambiguous_output() {
        for cmd in [
            json!("gh pr view 12"),
            json!("gh pr create || gh pr view"),
            json!("gh pr create --dry-run"),
            json!("gh pr create; cat file"),
            json!("echo 'gh pr create'"),
            json!(["echo", "x;", "gh", "pr", "create"]),
        ] {
            assert_eq!(native(cmd, URL, json!(0))["prs"], json!([]));
        }
        for (output, code) in [
            (URL, json!(1)),
            (URL, Value::Null),
            ("https://user@github.com/o/r/pull/12", json!(0)),
            (&format!("{URL}\n{URL}"), json!(0)),
            (&format!("Process exited with code 1\n{URL}"), json!(0)),
        ] {
            assert_eq!(
                native(json!("gh pr create"), output, code),
                json!({"prs":[],"complete":false})
            );
        }
    }
}
