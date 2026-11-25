//! Forge integrations: GitHub and GitLab as plugins that **extend** the Git panel.
//!
//! The base Git plugin owns the repository view and the extension point
//! `cadre.git-panel.reviewRequests`; each forge is its own package (`plugins/github`,
//! `plugins/gitlab`) whose `daemon` service answers that point through this router. Git works
//! fully without either. See the composition design, "Git and forge plugins".
//!
//! # What one answer says
//!
//! For the session's checkout: whether this forge **applies** to its `origin` (the host is one this
//! forge is configured for), the forge project, and the review requests -- pull requests or merge
//! requests -- with two separate provenances: `observedOnRemote` (open on this branch, from the CLI)
//! and `createdBySession` (a successful creation command in the session's own record). Unknown stays
//! unknown: a request only the session's record names has `state: "unknown"`, and a search that
//! could not finish says so rather than claiming there are none.
//!
//! # Who may read
//!
//! The CLI reads with the **machine owner's** credentials, so by default only the owner gets an
//! answer. The owner may share read-only review data with collaborators from the plugin's settings
//! (`share: "collaborators"`); collaborators then see PR state without ever receiving the token.
//! Nothing here writes to a forge.
//!
//! # Self-hosted instances
//!
//! `hosts` in the plugin's settings adds hosts beyond `github.com` / `gitlab.com`. Hosts are compared
//! exactly, case-insensitively -- never by suffix, which is how a look-alike host is accepted.

mod github_preview;

use std::ffi::OsString;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use cadre_fs::{FsAccess, ReplyContext};
use cadre_protocol::generated::{EventKind, PluginCall, Role, SessionHistoryEvent};
use serde_json::{json, Value};

use crate::asset_studio::{StudioAuthorizer, StudioError, StudioResult};
use crate::history::HistoryService;
use crate::plugins::ServicePlugin;

pub const GITHUB_PLUGIN_ID: &str = "cadre.github";
pub const GITLAB_PLUGIN_ID: &str = "cadre.gitlab";

/// One forge CLI call, `auth status` included.
const CLI_TIMEOUT: Duration = Duration::from_secs(15);
const GIT_TIMEOUT: Duration = Duration::from_secs(5);
/// The most review requests one answer lists from the forge.
const MAX_LISTED: usize = 20;
/// The most output lines one creation command is read for. A creation prints one URL.
const MAX_OUTPUT_LINES: usize = 500;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Forge {
    GitHub,
    GitLab,
}

impl Forge {
    #[must_use]
    pub fn plugin_id(self) -> &'static str {
        match self {
            Self::GitHub => GITHUB_PLUGIN_ID,
            Self::GitLab => GITLAB_PLUGIN_ID,
        }
    }
    fn name(self) -> &'static str {
        match self {
            Self::GitHub => "GitHub",
            Self::GitLab => "GitLab",
        }
    }
    fn wire(self) -> &'static str {
        match self {
            Self::GitHub => "github",
            Self::GitLab => "gitlab",
        }
    }
    fn default_host(self) -> &'static str {
        match self {
            Self::GitHub => "github.com",
            Self::GitLab => "gitlab.com",
        }
    }
    fn cli(self) -> &'static str {
        match self {
            Self::GitHub => "gh",
            Self::GitLab => "glab",
        }
    }
    fn request_kind(self) -> &'static str {
        match self {
            Self::GitHub => "pullRequest",
            Self::GitLab => "mergeRequest",
        }
    }
    fn create_words(self) -> [&'static str; 2] {
        match self {
            Self::GitHub => ["pr", "create"],
            Self::GitLab => ["mr", "create"],
        }
    }
    /// The project and number a review-request URL path names, if it is one of this forge's.
    fn request_path(self, path: &str) -> Option<(String, i64)> {
        let path = path.trim_end_matches('/');
        let (project, number) = match self {
            Self::GitHub => {
                let (project, number) = path.rsplit_once("/pull/")?;
                let project = project.trim_start_matches('/');
                // owner/repo, exactly two segments.
                let (owner, repo) = project.split_once('/')?;
                if owner.is_empty() || repo.is_empty() || repo.contains('/') {
                    return None;
                }
                (project.to_owned(), number)
            }
            Self::GitLab => {
                let (project, number) = path.rsplit_once("/-/merge_requests/")?;
                let project = project.trim_start_matches('/');
                if project.is_empty() || !project.contains('/') {
                    return None;
                }
                (project.to_owned(), number)
            }
        };
        if number.is_empty()
            || number.starts_with('0')
            || !number.bytes().all(|b| b.is_ascii_digit())
        {
            return None;
        }
        Some((project, number.parse().ok()?))
    }
}

/// The hosts this forge answers for: its public host, then each configured one.
fn hosts(forge: Forge, config: &serde_json::Map<String, Value>) -> Vec<String> {
    let mut hosts = vec![forge.default_host().to_owned()];
    if let Some(extra) = config.get("hosts").and_then(Value::as_str) {
        for host in extra.split(|c: char| c == ',' || c.is_whitespace()) {
            let host = host.trim().to_ascii_lowercase();
            if !host.is_empty()
                && host.len() <= 253
                && host
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
                && !hosts.contains(&host)
            {
                hosts.push(host);
            }
        }
    }
    hosts
}

/// A remote URL's host (lower-cased, no port, no userinfo) and its path (no `.git`, no slashes at
/// either end), for the three spellings git writes: `scheme://[user@]host[:port]/path`,
/// `[user@]host:path` (scp-like), and nothing else. A local path is `None`.
#[must_use]
pub fn parse_remote(url: &str) -> Option<(String, String)> {
    let url = url.trim();
    let (host, path) = if let Some((_scheme, rest)) = url.split_once("://") {
        let (authority, path) = rest.split_once('/').unwrap_or((rest, ""));
        let host = authority
            .rsplit_once('@')
            .map_or(authority, |(_, host)| host);
        let host = host.split(':').next().unwrap_or(host);
        (host, path)
    } else if let Some((authority, path)) = url.split_once(':') {
        if authority.contains('/') {
            return None;
        }
        let host = authority
            .rsplit_once('@')
            .map_or(authority, |(_, host)| host);
        (host, path)
    } else {
        return None;
    };
    let path = path.trim_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    if host.is_empty() || path.is_empty() {
        return None;
    }
    Some((host.to_ascii_lowercase(), path.to_owned()))
}

/// An `https://` URL with no userinfo, on one of `hosts`: its path. Anything else is `None`.
fn https_on(url: &str, hosts: &[String]) -> Option<String> {
    let rest = url.trim().strip_prefix("https://")?;
    let (authority, path) = rest.split_once('/').unwrap_or((rest, ""));
    if authority.contains('@') || authority.is_empty() {
        return None;
    }
    let host = authority
        .split(':')
        .next()
        .unwrap_or(authority)
        .to_ascii_lowercase();
    if !hosts.contains(&host) {
        return None;
    }
    let path = path.split(['?', '#']).next().unwrap_or("");
    Some(format!("/{path}"))
}

/* ------------------------------------------------------------------ *
 * Session evidence: which review requests this session created
 * ------------------------------------------------------------------ */

/// One review request a session's record shows it created.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Created {
    pub host: String,
    pub project: String,
    pub number: i64,
    pub url: String,
}

/// A command's text, keeping argv boundaries: an argument containing `; gh pr create` is not a
/// shell command. `["bash", "-lc", "…"]` is the script it runs.
fn command_text(input: &Value) -> Option<String> {
    let command = input.get("command").or_else(|| input.get("cmd"))?;
    if let Some(text) = command.as_str() {
        return Some(text.to_owned());
    }
    let argv: Vec<&str> = command
        .as_array()?
        .iter()
        .map(Value::as_str)
        .collect::<Option<_>>()?;
    let shell = |word: &str| {
        let base = word.rsplit(['/', '\\']).next().unwrap_or(word);
        matches!(base, "bash" | "sh" | "zsh")
    };
    if argv.len() == 3 && shell(argv[0]) && matches!(argv[1], "-c" | "-lc") {
        return Some(argv[2].to_owned());
    }
    Some(
        argv.iter()
            .map(|part| format!("'{}'", part.replace('\'', "'\\''")))
            .collect::<Vec<_>>()
            .join(" "),
    )
}

/// Enough shell syntax to tell arguments from command separators (`&&`, `;`, newline). Anything
/// it cannot read with confidence -- pipes, redirection, substitution, an open quote -- is `None`.
fn shell_segments(command: &str) -> Option<Vec<Vec<String>>> {
    let mut segments = Vec::new();
    let mut words: Vec<String> = Vec::new();
    let mut word = String::new();
    let mut quote: Option<char> = None;
    let chars: Vec<char> = command.chars().collect();
    let mut i = 0;
    let flush_word = |word: &mut String, words: &mut Vec<String>| {
        if !word.is_empty() {
            words.push(std::mem::take(word));
        }
    };
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' && quote != Some('\'') {
            i += 1;
            word.push(*chars.get(i)?);
            i += 1;
            continue;
        }
        if let Some(open) = quote {
            // Double quotes still expand `$(…)`, `$VAR` and backticks: a substitution can print
            // anything, so a command carrying one is not read with confidence.
            if open == '"' && matches!(c, '$' | '`') {
                return None;
            }
            if c == open {
                quote = None;
            } else {
                word.push(c);
            }
            i += 1;
            continue;
        }
        match c {
            '\'' | '"' => quote = Some(c),
            '&' if chars.get(i + 1) == Some(&'&') => {
                flush_word(&mut word, &mut words);
                if !words.is_empty() {
                    segments.push(std::mem::take(&mut words));
                }
                i += 1;
            }
            ';' | '\n' => {
                flush_word(&mut word, &mut words);
                if !words.is_empty() {
                    segments.push(std::mem::take(&mut words));
                }
            }
            '$' => {
                if word.is_empty() && words.is_empty() {
                    return None;
                }
                let next = *chars.get(i + 1)?;
                if !next.is_ascii_alphabetic() && next != '_' {
                    return None;
                }
                // A plain argument variable cannot start a command. Subexpression syntax is
                // still rejected by the other branches, including parentheses and braces.
                word.push(c);
            }
            '|' | '&' | '(' | ')' | '<' | '>' | '`' | '{' | '}' => return None,
            c if c.is_whitespace() => flush_word(&mut word, &mut words),
            c => word.push(c),
        }
        i += 1;
    }
    if quote.is_some() {
        return None;
    }
    flush_word(&mut word, &mut words);
    if !words.is_empty() {
        segments.push(words);
    }
    Some(segments)
}

/// Whether the command mentions this forge's creation at all, whatever surrounds it.
fn attempts_creation(forge: Forge, command: &str) -> bool {
    let [noun, verb] = forge.create_words();
    // Quotes stripped, so an argv command (`'gh' 'pr' 'create'`, see `command_text`) and a
    // quoted program name are recognised as attempts too.
    let tokens: Vec<&str> = command
        .split(|c: char| c.is_whitespace() || matches!(c, ';' | '&' | '|' | '(' | ')'))
        .map(|token| token.trim_matches(|c| c == '\'' || c == '"'))
        .filter(|token| !token.is_empty())
        .collect();
    tokens.windows(2).enumerate().any(|(index, pair)| {
        pair == [noun, verb]
            && tokens[..index].iter().rev().any(|token| {
                let base = token.rsplit(['/', '\\']).next().unwrap_or(token);
                base == forge.cli()
            })
    })
}

/// The one review request a **successful** creation command printed, or `None`.
///
/// Preceding and following commands must be unable to print another bare review URL.
fn created_by(forge: Forge, command: &str, output: &str, hosts: &[String]) -> Option<Created> {
    let segments = shell_segments(skip_powershell_body_file(command))?;
    let [noun, verb] = forge.create_words();
    let index = segments.iter().position(|segment| {
        let Some(args) = cli_args(forge, segment) else {
            return false;
        };
        args.starts_with(&[noun.to_owned(), verb.to_owned()])
            && !args.iter().any(|arg| arg == "--dry-run")
    })?;
    if segments[..index].iter().any(|part| {
        part.first().map(String::as_str) != Some("cd")
            && !(part.first().map(String::as_str) == Some("git")
                && matches!(part.get(1).map(String::as_str), Some("push" | "add")))
    }) || segments[index + 1..]
        .iter()
        .any(|part| !quiet_followup(forge, part))
    {
        return None;
    }
    let mut found = Vec::new();
    for line in output.lines().take(MAX_OUTPUT_LINES) {
        let line = line.trim();
        let Some(path) = https_on(line, hosts) else {
            continue;
        };
        let Some((project, number)) = forge.request_path(&path) else {
            continue;
        };
        let host = line["https://".len()..]
            .split(['/', ':'])
            .next()
            .unwrap_or_default()
            .to_ascii_lowercase();
        found.push(Created {
            host,
            project,
            number,
            url: line.to_owned(),
        });
    }
    (found.len() == 1).then(|| found.remove(0))
}

fn cli_args(forge: Forge, mut words: &[String]) -> Option<&[String]> {
    while words.first().is_some_and(|word| {
        word.split_once('=').is_some_and(|(name, _)| {
            !name.is_empty()
                && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
                && !name.starts_with(|c: char| c.is_ascii_digit())
        })
    }) {
        words = &words[1..];
    }
    let program = words.first()?;
    let program = program.rsplit(['/', '\\']).next()?.to_ascii_lowercase();
    if program.strip_suffix(".exe").unwrap_or(&program) != forge.cli() {
        return None;
    }
    words = &words[1..];
    while matches!(
        words.first().map(String::as_str),
        Some("-R" | "--repo" | "--hostname")
    ) {
        words = words.get(2..)?;
    }
    Some(words)
}

fn quiet_followup(forge: Forge, words: &[String]) -> bool {
    if words == ["git", "status", "--short"] {
        return true;
    }
    if forge != Forge::GitHub {
        return false;
    }
    let Some([noun, verb, args @ ..]) = cli_args(forge, words) else {
        return false;
    };
    if noun != "pr" || verb != "view" {
        return false;
    }
    let args = match args {
        [repo, slug, rest @ ..] if (repo == "-R" || repo == "--repo") && !slug.starts_with('-') => {
            rest
        }
        _ => args,
    };
    let flags = match args {
        [reference, flags @ ..] if !reference.starts_with('-') => flags,
        _ => args,
    };
    matches!(flags, [flag, fields] if flag == "--json" && !fields.is_empty()
        && fields.bytes().all(|byte| byte.is_ascii_alphabetic() || byte == b','))
}

/// Recognize a literal PowerShell here-string written to the PR's body file.
fn skip_powershell_body_file(command: &str) -> &str {
    static OPEN: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r"(?i)^\s*(\$\w+)\s*=\s*Join-Path\s+\$env:TEMP\s+'[^'\r\n]+'\s*;\s*@'\r?\n",
        )
        .expect("valid regex")
    });
    static CLOSE: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"(?m)^'@").expect("valid regex"));
    static WRITE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r"(?i)^'@\s*\|\s*Set-Content\s+-LiteralPath\s+(\$\w+)\s+-Encoding\s+utf8\s*;",
        )
        .expect("valid regex")
    });
    let Some(open) = OPEN.captures(command) else {
        return command;
    };
    let rest = &command[open.get(0).expect("full match").end()..];
    let Some(close) = CLOSE.find(rest) else {
        return command;
    };
    let tail = &rest[close.start()..];
    let Some(write) = WRITE.captures(tail) else {
        return command;
    };
    if !write[1].eq_ignore_ascii_case(&open[1]) {
        return command;
    }
    &tail[write.get(0).expect("full match").end()..]
}

/// Whether a command record states a successful verdict. A native item states its own; an older
/// direct tool result may carry the process verdict in its text envelope.
fn succeeded(data: &Value, needs_verdict: bool) -> Option<bool> {
    let is_error = data.get("isError").and_then(Value::as_bool);
    let exit = data.get("exitCode").and_then(Value::as_i64);
    if needs_verdict && is_error.is_none() && exit.is_none() {
        return None;
    }
    let output = data.get("output").and_then(Value::as_str).unwrap_or("");
    let envelope_failed = output.lines().any(|line| {
        line.strip_prefix("Process exited with code ")
            .and_then(|code| code.trim().parse::<i64>().ok())
            .is_some_and(|code| code != 0)
    });
    Some(is_error != Some(true) && exit.is_none_or(|code| code == 0) && !envelope_failed)
}

/// Every review request `events` show this session created on this forge, and whether the search
/// is **complete** -- false when a creation could not be attributed (a failed or verdictless one, a
/// trailing command, an unreadable output), so the caller can say "there may be more".
///
/// GitHub also reads Claude's own `pr` records (a PR link the CLI recorded); those name a URL, and the
/// URL must be on one of this forge's hosts.
#[must_use]
pub fn created_reviews(
    forge: Forge,
    events: &[SessionHistoryEvent],
    hosts: &[String],
) -> (Vec<Created>, bool) {
    let mut created: Vec<Created> = Vec::new();
    let mut complete = true;
    let mut pending: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    let mut collect =
        |command: &str, data: &Value, needs_verdict: bool, created: &mut Vec<Created>| {
            let attempted = attempts_creation(forge, command);
            if !attempted {
                return;
            }
            match succeeded(data, needs_verdict) {
                Some(true) => {
                    let output = data.get("output").and_then(Value::as_str).unwrap_or("");
                    match created_by(forge, command, output, hosts) {
                        Some(one) => created.push(one),
                        None => complete = false,
                    }
                }
                Some(false) | None => complete = false,
            }
        };
    for event in events {
        let Some(data) = event.event.data.as_ref() else {
            continue;
        };
        if forge == Forge::GitHub && event.event.kind == EventKind::Pr {
            if let Some(url) = data.get("url").and_then(Value::as_str) {
                if let Some((project, number)) =
                    https_on(url, hosts).and_then(|path| forge.request_path(&path))
                {
                    let host = url["https://".len()..]
                        .split(['/', ':'])
                        .next()
                        .unwrap_or_default()
                        .to_ascii_lowercase();
                    created.push(Created {
                        host,
                        project,
                        number,
                        url: url.to_owned(),
                    });
                }
            }
            continue;
        }
        if event.event.kind == EventKind::Status
            && data.get("phase").and_then(Value::as_str) == Some("codex_command_completed")
        {
            if let Some(detail) = data.get("detail") {
                if let Some(command) = command_text(detail) {
                    collect(&command, detail, true, &mut created);
                }
            }
            continue;
        }
        let Some(id) = data.get("toolCallId").and_then(Value::as_str) else {
            continue;
        };
        match event.event.kind {
            EventKind::ToolCall => {
                if let Some(command) = data.get("input").and_then(command_text) {
                    pending.insert(id.to_owned(), command);
                }
            }
            EventKind::ToolResult => {
                if let Some(command) = pending.remove(id) {
                    collect(&command, data, false, &mut created);
                }
            }
            _ => {}
        }
    }
    let mut seen = std::collections::HashSet::new();
    created.retain(|one| seen.insert((one.host.clone(), one.project.clone(), one.number)));
    (created, complete)
}

/* ------------------------------------------------------------------ *
 * The forge CLIs
 * ------------------------------------------------------------------ */

struct Output {
    stdout: String,
    stderr: String,
    ok: bool,
}

/// Run a forge CLI or git with a bounded wait, no prompt, and no stdin. Killed on drop, so the
/// timeout bounds the process rather than only the wait.
async fn run(
    program: &std::ffi::OsStr,
    args: &[&str],
    dir: Option<&str>,
    timeout: Duration,
) -> Result<Output, String> {
    use std::process::Stdio;
    let mut command = cadre_process::tokio_command(program);
    command.args(args);
    if let Some(dir) = dir {
        command.current_dir(dir);
    }
    command.stdin(Stdio::null());
    command.env("GH_PROMPT_DISABLED", "1");
    command.env("GH_NO_UPDATE_NOTIFIER", "1");
    command.env("GLAB_NO_PROMPT", "1");
    command.env("NO_PROMPT", "1");
    command.env("GIT_TERMINAL_PROMPT", "0");
    command.env("LC_ALL", "C");
    command.kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    let name = program.to_string_lossy().into_owned();
    match tokio::time::timeout(timeout, command.output()).await {
        Err(_) => Err(format!("{name} did not answer in time")),
        Ok(Err(err)) => Err(format!("{name} is not available on this machine: {err}")),
        Ok(Ok(output)) => Ok(Output {
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
            ok: output.status.success(),
        }),
    }
}

fn first_line(text: &str) -> &str {
    text.lines()
        .find(|line| !line.trim().is_empty())
        .unwrap_or("")
        .trim()
}

/// One open review request the forge listed for the branch.
#[derive(Clone, Debug, PartialEq)]
struct Observed {
    number: i64,
    title: String,
    url: String,
    head: Option<String>,
    base: Option<String>,
}

fn parse_gh(stdout: &str) -> Result<Vec<Observed>, String> {
    let rows: Vec<Value> = serde_json::from_str(stdout)
        .map_err(|err| format!("gh's reply was not a JSON list: {err}"))?;
    Ok(rows
        .iter()
        .filter_map(|row| {
            Some(Observed {
                number: row.get("number")?.as_i64()?,
                title: row.get("title")?.as_str()?.to_owned(),
                url: row.get("url")?.as_str()?.to_owned(),
                head: row
                    .get("headRefName")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                base: row
                    .get("baseRefName")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            })
        })
        .take(MAX_LISTED)
        .collect())
}

fn parse_glab(stdout: &str) -> Result<Vec<Observed>, String> {
    let rows: Vec<Value> = serde_json::from_str(stdout)
        .map_err(|err| format!("glab's reply was not a JSON list: {err}"))?;
    Ok(rows
        .iter()
        .filter_map(|row| {
            Some(Observed {
                number: row.get("iid")?.as_i64()?,
                title: row.get("title")?.as_str()?.to_owned(),
                url: row.get("web_url")?.as_str()?.to_owned(),
                head: row
                    .get("source_branch")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                base: row
                    .get("target_branch")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            })
        })
        .take(MAX_LISTED)
        .collect())
}

/// The open review requests on `branch`, or the sentence saying why they could not be listed.
async fn list_open(
    forge: Forge,
    program: &std::ffi::OsStr,
    host: &str,
    project: &str,
    branch: &str,
) -> Result<Vec<Observed>, String> {
    if branch.starts_with('-') || project.starts_with('-') {
        return Err("the branch or project name starts with a dash".to_owned());
    }
    let auth = run(
        program,
        &["auth", "status", "--hostname", host],
        None,
        CLI_TIMEOUT,
    )
    .await?;
    if !auth.ok {
        return Err(format!(
            "{} is not signed in to {host} on this machine",
            forge.cli()
        ));
    }
    let limit = MAX_LISTED.to_string();
    match forge {
        Forge::GitHub => {
            let repo = if host == forge.default_host() {
                project.to_owned()
            } else {
                format!("{host}/{project}")
            };
            let out = run(
                program,
                &[
                    "pr",
                    "list",
                    "--repo",
                    &repo,
                    "--head",
                    branch,
                    "--state",
                    "open",
                    "--json",
                    "number,title,headRefName,baseRefName,url",
                    "--limit",
                    &limit,
                ],
                None,
                CLI_TIMEOUT,
            )
            .await?;
            if !out.ok {
                return Err(format!(
                    "gh could not list pull requests: {}",
                    first_line(&out.stderr)
                ));
            }
            parse_gh(&out.stdout)
        }
        Forge::GitLab => {
            let repo = format!("https://{host}/{project}");
            let out = run(
                program,
                &[
                    "mr",
                    "list",
                    "--repo",
                    &repo,
                    "--source-branch",
                    branch,
                    "--output",
                    "json",
                    "--per-page",
                    &limit,
                ],
                None,
                CLI_TIMEOUT,
            )
            .await?;
            if !out.ok {
                return Err(format!(
                    "glab could not list merge requests: {}",
                    first_line(&out.stderr)
                ));
            }
            parse_glab(&out.stdout)
        }
    }
}

/* ------------------------------------------------------------------ *
 * The router
 * ------------------------------------------------------------------ */

struct Inner {
    forge: Forge,
    authorizer: StudioAuthorizer,
    history: Arc<OnceLock<Arc<HistoryService>>>,
    state_dir: PathBuf,
    program: OsString,
    enabled: AtomicBool,
    generation: AtomicU64,
}

/// One forge's `daemon` service. Cheap to clone; every clone is the same router.
#[derive(Clone)]
pub struct Router(Arc<Inner>);

impl Router {
    #[must_use]
    pub fn new(
        forge: Forge,
        authorizer: StudioAuthorizer,
        history: Arc<OnceLock<Arc<HistoryService>>>,
        state_dir: PathBuf,
    ) -> Self {
        Self(Arc::new(Inner {
            forge,
            authorizer,
            history,
            state_dir,
            program: forge.cli().into(),
            enabled: AtomicBool::new(false),
            generation: AtomicU64::new(0),
        }))
    }

    /// This router, asking the forge through `program` instead of the CLI on `PATH`. Tests only.
    #[cfg(test)]
    #[must_use]
    pub fn with_program(self, program: impl Into<OsString>) -> Self {
        let inner = Arc::try_unwrap(self.0).unwrap_or_else(|_| panic!("router is shared"));
        Self(Arc::new(Inner {
            program: program.into(),
            ..inner
        }))
    }

    async fn answer(
        &self,
        call: &PluginCall,
        ctx: &dyn ReplyContext,
        generation: u64,
    ) -> StudioResult<Value> {
        let inner = &self.0;
        if !inner.enabled.load(Ordering::SeqCst)
            || inner.generation.load(Ordering::SeqCst) != generation
        {
            return Err(StudioError::new(
                "DISABLED",
                format!("{} was turned off.", inner.forge.name()),
            ));
        }
        let link_preview = inner.forge == Forge::GitHub && call.method == "linkPreview";
        if call.method != "reviewRequests" && !link_preview {
            return Err(StudioError::new(
                "UNKNOWN_METHOD",
                format!("{} has no '{}' endpoint.", inner.forge.name(), call.method),
            ));
        }
        let Some(session_id) = call.context.session_id.clone() else {
            return Err(StudioError::new(
                "NEEDS_SESSION",
                format!("{} reads review requests for a chat.", inner.forge.name()),
            ));
        };
        let requester = cadre_fs::requester_of(ctx);
        let workspace = inner
            .authorizer
            .resolve_context(&call.context, &requester, FsAccess::Read)
            .await?;
        let config = crate::paths::read_plugin_config(&inner.state_dir, inner.forge.plugin_id());
        let shared = config.get("share").and_then(Value::as_str) == Some("collaborators");
        if workspace.role != Role::Owner && !shared {
            return Err(StudioError::denied(
                "owner-only",
                &format!(
                    "Only this machine's owner can read {0} through it. The owner can share read-only review data in {0}'s settings.",
                    inner.forge.name()
                ),
            ));
        }
        if link_preview {
            return github_preview::read(
                &inner.program,
                call.params.as_ref(),
                &workspace.root,
                workspace.role == Role::Owner,
            )
            .await;
        }
        Ok(self
            .review_requests(&workspace.root, &session_id, &config)
            .await)
    }

    async fn review_requests(
        &self,
        root: &str,
        session_id: &str,
        config: &serde_json::Map<String, Value>,
    ) -> Value {
        let forge = self.0.forge;
        let hosts = hosts(forge, config);
        let not_applicable = json!({ "applies": false, "forge": forge.wire() });
        let git: &std::ffi::OsStr = "git".as_ref();
        let Ok(origin) = run(
            git,
            &["remote", "get-url", "origin"],
            Some(root),
            GIT_TIMEOUT,
        )
        .await
        else {
            return not_applicable;
        };
        if !origin.ok {
            return not_applicable;
        }
        let Some((host, project)) = parse_remote(first_line(&origin.stdout)) else {
            return not_applicable;
        };
        if !hosts.contains(&host) || (forge == Forge::GitHub && project.matches('/').count() != 1) {
            return not_applicable;
        }
        let branch = run(
            git,
            &["rev-parse", "--abbrev-ref", "HEAD"],
            Some(root),
            GIT_TIMEOUT,
        )
        .await
        .ok()
        .filter(|out| out.ok)
        .map(|out| first_line(&out.stdout).to_owned())
        .filter(|branch| !branch.is_empty() && branch != "HEAD");
        // github.com keeps its long-tested reader, which also resolves the `#N` issue references
        // in the branch's commits; every other host (Enterprise, GitLab) is listed here.
        let mut issues = Value::Null;
        let (observed, unavailable) = if forge == Forge::GitHub && host == forge.default_host() {
            match self.0.history.get() {
                Some(history) => {
                    let remote = history
                        .vcs_remote(&cadre_protocol::generated::VcsRemoteCmd {
                            request_id: "forge".to_owned(),
                            session_id: session_id.to_owned(),
                            r#type: cadre_protocol::generated::VcsRemoteCmd::TYPE.to_owned(),
                        })
                        .await;
                    issues = json!({
                        "issues": remote.issues, "referencedNumbers": remote.referenced_numbers,
                        "unavailable": remote.issues_unavailable,
                    });
                    let rows: Vec<Observed> = remote
                        .prs
                        .unwrap_or_default()
                        .into_iter()
                        .map(|pr| Observed {
                            number: pr.number,
                            title: pr.title,
                            url: pr.url,
                            head: pr.branch,
                            base: None,
                        })
                        .collect();
                    (rows, remote.unavailable.or(remote.error))
                }
                None => (Vec::new(), Some("the daemon is still starting".to_owned())),
            }
        } else {
            match &branch {
                None => (
                    Vec::new(),
                    Some("the checkout is not on a branch".to_owned()),
                ),
                Some(branch) => {
                    match list_open(forge, &self.0.program, &host, &project, branch).await {
                        Ok(rows) => (rows, None),
                        Err(reason) => (Vec::new(), Some(reason)),
                    }
                }
            }
        };
        let (created, session_complete) = match self.0.history.get() {
            None => (Vec::new(), false),
            Some(history) => match history.session_events(session_id).await {
                None => (Vec::new(), false),
                Some((events, read_whole)) => {
                    let (created, complete) = created_reviews(forge, &events, &hosts);
                    (created, read_whole && complete)
                }
            },
        };
        let mut requests: Vec<Value> = Vec::new();
        let mut matched = std::collections::HashSet::new();
        for row in &observed {
            let by_session = created
                .iter()
                .any(|one| one.host == host && one.project == project && one.number == row.number);
            if by_session {
                matched.insert(row.number);
            }
            requests.push(json!({
                "forge": forge.wire(), "instance": host, "project": project, "number": row.number,
                "kind": forge.request_kind(), "title": row.title, "url": row.url, "state": "open",
                "head": row.head, "base": row.base,
                "provenance": { "observedOnRemote": true, "createdBySession": by_session },
            }));
        }
        for one in &created {
            if one.host == host && one.project == project && matched.contains(&one.number) {
                continue;
            }
            requests.push(json!({
                "forge": forge.wire(), "instance": one.host, "project": one.project, "number": one.number,
                "kind": forge.request_kind(), "url": one.url, "state": "unknown",
                "provenance": { "observedOnRemote": false, "createdBySession": true },
            }));
        }
        json!({
            "applies": true,
            "forge": forge.wire(),
            "kind": forge.request_kind(),
            "remote": { "name": "origin", "host": host, "project": project },
            "requests": requests,
            "observed": unavailable.is_none(),
            "unavailable": unavailable,
            "sessionComplete": session_complete,
            "issues": issues,
        })
    }
}

impl ServicePlugin for Router {
    fn generation(&self) -> u64 {
        self.0.generation.load(Ordering::SeqCst)
    }

    fn set_enabled(&self, enabled: bool) {
        if self.0.enabled.swap(enabled, Ordering::SeqCst) != enabled {
            self.0.generation.fetch_add(1, Ordering::SeqCst);
        }
    }

    fn handle_authorized(
        &self,
        call: PluginCall,
        ctx: Arc<dyn ReplyContext>,
        generation: u64,
    ) -> futures::future::BoxFuture<'static, ()> {
        let router = self.clone();
        Box::pin(async move {
            let outcome = router.answer(&call, ctx.as_ref(), generation).await;
            crate::asset_studio::router::reply(ctx.as_ref(), &call, outcome);
        })
    }

    fn refuse(&self, ctx: &dyn ReplyContext, call: &PluginCall, message: &str) {
        crate::asset_studio::router::reply_unroutable(ctx, call, message);
    }

    fn writes(&self, method: &str) -> Option<bool> {
        (method == "reviewRequests" || self.0.forge == Forge::GitHub && method == "linkPreview")
            .then_some(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(kind: EventKind, data: Value) -> SessionHistoryEvent {
        SessionHistoryEvent {
            event: cadre_protocol::generated::SessionHistoryEventEvent {
                data: Some(data),
                kind,
            },
            seq: 0,
            ts: "2026-10-13T00:00:00Z".to_owned(),
        }
    }

    fn native(command: &str, output: &str, exit: Option<i64>) -> SessionHistoryEvent {
        let mut detail =
            json!({ "id": "x", "command": ["/bin/zsh", "-lc", command], "output": output });
        if let Some(code) = exit {
            detail["exitCode"] = json!(code);
            detail["isError"] = json!(code != 0);
        }
        event(
            EventKind::Status,
            json!({ "phase": "codex_command_completed", "detail": detail }),
        )
    }

    fn gh_hosts() -> Vec<String> {
        vec!["github.com".to_owned()]
    }

    #[test]
    fn remotes_parse_in_all_three_spellings_and_hosts_compare_exactly() {
        for url in [
            "git@github.com:o/r.git",
            "https://user@github.com/o/r",
            "ssh://git@GitHub.com:22/o/r.git",
        ] {
            assert_eq!(
                parse_remote(url),
                Some(("github.com".into(), "o/r".into())),
                "{url}"
            );
        }
        assert_eq!(
            parse_remote("git@gitlab.example.com:group/sub/project.git"),
            Some(("gitlab.example.com".into(), "group/sub/project".into()))
        );
        assert_eq!(parse_remote("/local/path"), None);
        let config =
            serde_json::from_value(json!({ "hosts": "git.corp.example, EVIL..x, bad/host" }))
                .unwrap();
        assert_eq!(
            hosts(Forge::GitLab, &config),
            vec!["gitlab.com", "git.corp.example", "evil..x"]
        );
        assert_eq!(
            https_on("https://github.com.evil.example/o/r/pull/1", &gh_hosts()),
            None
        );
        assert_eq!(
            https_on("https://x@github.com/o/r/pull/1", &gh_hosts()),
            None
        );
    }

    #[test]
    fn claude_and_codex_records_attribute_the_same_pull_request() {
        let url = "https://github.com/o/r/pull/12";
        let claude = created_reviews(
            Forge::GitHub,
            &[event(
                EventKind::Pr,
                json!({ "number": 12, "repository": "o/r", "url": url }),
            )],
            &gh_hosts(),
        );
        let codex = created_reviews(
            Forge::GitHub,
            &[native(
                "git push && gh pr create --fill",
                &format!("{url}\n"),
                Some(0),
            )],
            &gh_hosts(),
        );
        assert_eq!(claude, codex);
        assert_eq!(claude.0[0].number, 12);
        assert!(claude.1);
    }

    #[test]
    fn mentions_reads_failures_and_mixed_output_never_claim_creation() {
        let url = "https://github.com/o/r/pull/12";
        for command in [
            "gh pr view 12",
            "echo 'gh pr create'",
            "gh pr create --fill || gh pr view",
        ] {
            let (created, _) =
                created_reviews(Forge::GitHub, &[native(command, url, Some(0))], &gh_hosts());
            assert!(created.is_empty(), "{command}");
        }
        // A failed or verdictless creation, or one followed by another command, claims nothing and
        // leaves the search incomplete.
        for (command, exit) in [
            ("gh pr create", Some(1)),
            ("gh pr create", None),
            ("gh pr create && git status", Some(0)),
        ] {
            assert_eq!(
                created_reviews(Forge::GitHub, &[native(command, url, exit)], &gh_hosts()),
                (vec![], false),
                "{command}"
            );
        }
        // A command that never mentions creation leaves the search complete.
        assert_eq!(
            created_reviews(
                Forge::GitHub,
                &[native("git status", "", Some(0))],
                &gh_hosts()
            ),
            (vec![], true)
        );
    }

    #[test]
    fn powershell_creations_with_review_metadata_or_a_body_file_are_attributed() {
        let url_a = "https://github.com/o/r/pull/1727";
        let url_b = "https://github.com/o/r/pull/1728";
        let chain = "gh pr create -R o/r --body-file $env:TEMP/review.md; gh pr view -R o/r fix/review --json number,url,mergeable; git status --short";
        let body = "$bodyPath = Join-Path $env:TEMP 'review.md'; @'\r\nA PR body\r\n'@ | Set-Content -LiteralPath $bodyPath -Encoding utf8; gh pr create -R o/r --body-file $bodyPath";
        let (prs, complete) = created_reviews(
            Forge::GitHub,
            &[
                native(chain, &format!("{url_a}\n{{\"url\":\"{url_a}\"}}"), Some(0)),
                native(body, url_b, Some(0)),
            ],
            &gh_hosts(),
        );
        assert!(complete);
        assert_eq!(
            prs.iter().map(|pr| pr.number).collect::<Vec<_>>(),
            [1727, 1728]
        );
        let unsafe_view = format!("{chain}; gh pr view --json url --jq .url");
        assert!(created_reviews(
            Forge::GitHub,
            &[native(&unsafe_view, url_a, Some(0))],
            &gh_hosts()
        )
        .0
        .is_empty());
    }

    #[test]
    fn gitlab_merge_requests_on_a_configured_host_are_attributed() {
        let hosts = vec!["gitlab.com".to_owned(), "git.corp.example".to_owned()];
        let url = "https://git.corp.example/group/sub/project/-/merge_requests/7";
        let (created, complete) = created_reviews(
            Forge::GitLab,
            &[native(
                "glab mr create --fill --yes",
                &format!("Creating merge request\n{url}\n"),
                Some(0),
            )],
            &hosts,
        );
        assert!(complete);
        assert_eq!(
            created,
            vec![Created {
                host: "git.corp.example".into(),
                project: "group/sub/project".into(),
                number: 7,
                url: url.into()
            }]
        );
        // The same URL is not GitHub's, and an unconfigured host is nobody's.
        assert!(created_reviews(
            Forge::GitHub,
            &[native("gh pr create", url, Some(0))],
            &gh_hosts()
        )
        .0
        .is_empty());
        assert!(created_reviews(
            Forge::GitLab,
            &[native("glab mr create", url, Some(0))],
            &["gitlab.com".into()]
        )
        .0
        .is_empty());
    }

    #[test]
    fn substitutions_inside_double_quotes_claim_nothing() {
        let url = "https://github.com/o/r/pull/12";
        let command = r#"gh pr create --dry-run --title t --body "$(printf 'https://github.com/o/r/pull/12\n' >&2; printf b)""#;
        assert_eq!(
            created_reviews(Forge::GitHub, &[native(command, url, Some(0))], &gh_hosts()),
            (vec![], false)
        );
    }

    #[test]
    fn a_direct_argv_creation_is_attributed() {
        let url = "https://github.com/o/r/pull/9";
        let event = event(
            EventKind::Status,
            json!({ "phase": "codex_command_completed", "detail": {
                "id": "x", "command": ["gh", "pr", "create", "--fill"], "output": url, "exitCode": 0, "isError": false,
            }}),
        );
        let (created, complete) = created_reviews(Forge::GitHub, &[event], &gh_hosts());
        assert_eq!(created.len(), 1);
        assert!(complete);
    }

    #[test]
    fn paired_tool_calls_attribute_across_the_pair_only() {
        let url = "https://github.com/o/r/pull/3";
        let call = event(
            EventKind::ToolCall,
            json!({ "toolCallId": "c", "input": { "command": "gh pr create --fill" } }),
        );
        let result = event(
            EventKind::ToolResult,
            json!({ "toolCallId": "c", "output": url, "isError": false }),
        );
        assert_eq!(
            created_reviews(Forge::GitHub, &[call, result.clone()], &gh_hosts())
                .0
                .len(),
            1
        );
        assert!(created_reviews(Forge::GitHub, &[result], &gh_hosts())
            .0
            .is_empty());
    }

    #[test]
    fn cli_listings_parse_row_by_row() {
        let gh = parse_gh(r#"[{"number":1,"title":"A","url":"https://github.com/o/r/pull/1","headRefName":"f","baseRefName":"main"},{"number":"x"}]"#).unwrap();
        assert_eq!(gh.len(), 1);
        assert_eq!(gh[0].base.as_deref(), Some("main"));
        let glab = parse_glab(r#"[{"iid":7,"title":"B","web_url":"https://gitlab.com/g/p/-/merge_requests/7","source_branch":"f","target_branch":"main"}]"#).unwrap();
        assert_eq!(glab[0].number, 7);
        assert!(parse_glab("not json").is_err());
    }
}
