//! What Claude Code's `/` menu would offer in a directory, read from disk.
//!
//! See `docs/superpowers/specs/2026-09-08-slash-menu-everywhere-design.md` §3. The **live** answer
//! is the `initialize` handshake a running `claude` gives; this is what a session with no process
//! (a mirror, a draft, a spawn whose handshake has not landed) is told instead. It is an
//! approximation and says so: the 2.1.251 handshake from a temp directory listed built-ins and
//! bundled skills only, so a row here may be one the CLI treats as text. That costs a message the
//! agent reads as prose — the same as typing it by hand — and the handshake replaces the list the
//! moment it arrives.
//!
//! `~/.claude` is **read, never written**, per CADRE's provider rule. Every path is injected, as
//! `home.rs` requires, so the tests use a temp directory.
//!
//! Lives here rather than in `cadre-adapter` because the daemon does not depend on that crate
//! (`cadred` bridges the two), and the daemon is the one that answers `session.commands`.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

use cadre_protocol::generated::{SlashCommand, SlashCommandSource};

/// The CLI's own commands, which are not on disk. `(name, argumentHint, description)`, captured
/// from a live `claude 2.1.251` `initialize` answer on 2026-09-07 and trimmed to one sentence.
/// Internal entries the CLI lists but nobody types (`__remote-workflow`, `workflow-launch-exec`)
/// are left out.
const BUILT_INS: &[(&str, &str, &str)] = &[
    ("deep-research", "", "Deep research harness — fan-out web searches, fetch sources, adversarially verify claims, synthesize a cited report."),
    ("dataviz", "", "Use this skill whenever you are about to create ANY chart, graph, plot, dashboard, or data visualization, in ANY output medium — an HTML…"),
    ("update-config", "", "Use this skill to configure the Claude Code harness via settings.json."),
    ("verify", "", "Verify that a code change actually does what it's supposed to by exercising it end-to-end and observing behavior — drive the affected flo…"),
    ("debug", "[issue description]", "Enable debug logging for this session and help diagnose issues"),
    ("code-review", "[low|medium|high|xhigh|max] [--fix] [--comment] [<pr#>|<branch>|<path>]", "Review the current diff, or a PR number/branch/path target, for correctness bugs and reuse/simplification/efficiency cleanups at the give…"),
    ("simplify", "[<target>]", "Review the changed code for reuse, simplification, efficiency, and altitude cleanups, then apply the fixes."),
    ("batch", "<instruction>", "Research and plan a large-scale change, then execute it in parallel across 5–30 isolated worktree agents that each open a PR."),
    ("fewer-permission-prompts", "", "Scan your transcripts for common read-only Bash and MCP tool calls, then add a prioritized allowlist to project .claude/settings.json to…"),
    ("doctor", "", "Health-check the user's Claude Code setup and fix issues: diagnose installation health — what the `claude doctor` terminal diagnostics co…"),
    ("claude-api", "", "Reference for the Claude API / Anthropic SDK — model ids, pricing, params, streaming, tool use, MCP, agents, caching, token counting, mod…"),
    ("workflow-authoring", "", "Reference for writing a Workflow tool script (script API and gotchas, resume, quality patterns, worked examples)."),
    ("run", "", "Launch and drive this project's app to see a change working."),
    ("run-skill-generator", "", "Author or improve the run-<unit> skill - a per-project skill that tells agents how to build, launch, and drive this project's app."),
    ("agents", "", "(removed) Ask Claude to create/manage subagents, or edit .claude/agents/"),
    ("auto-mode-setup", "[--request-id <uuid>] (--wizard posture=… scope=… depth=… --propose | --expect-sha256 <64-hex> --apply-file <path>)", "Teach auto mode about your environment, plus optional rule tweaks"),
    ("autocompact", "[auto|<tokens>]", "Configure the auto-compact window size"),
    ("clear", "[name]", "Start a new session with empty context; previous session stays on disk (resumable with /resume)"),
    ("color", "[red|blue|green|yellow|purple|orange|pink|cyan|default]", "Set the prompt bar color for this session"),
    ("compact", "<optional custom summarization instructions>", "Free up context by summarizing the conversation so far"),
    ("config", "key=value", "Set a setting by key"),
    ("context", "", "Show current context usage"),
    ("effort", "<low|medium|high|xhigh|max|ultracode|auto>", "Set effort level for model usage"),
    ("fast", "[on|off]", "Toggle fast mode (Opus 5)"),
    ("heapdump", "", "Dump the JS heap to ~/Desktop"),
    ("init", "", "Initialize a new CLAUDE.md file with codebase documentation"),
    ("reload-skills", "", "Pick up skills added or changed on disk during this session"),
    ("rename", "[name]", "Rename the current conversation"),
    ("security-review", "", "Complete a security review of the pending changes on the current branch"),
    ("usage", "", "Show session cost, plan usage, and what's contributing to your limits"),
    ("insights", "", "Generate a report analyzing your Claude Code sessions"),
    ("recap", "", "Generate a one-line session recap now"),
    ("list-agents", "", "List subagents, teammates, and other Claude sessions you can message"),
    ("team-onboarding", "", "Help teammates ramp on Claude Code with a guide from your usage"),
];

/// Everything Claude would offer under `/` in `cwd` for the user whose home is `home`.
///
/// Built-ins first, then user commands, project commands, user skills, project skills, and each
/// enabled plugin's commands and skills. A later source never duplicates an earlier name — the CLI
/// resolves a name once, and the built-in is the one it would run.
#[must_use]
pub fn harvest(home: &Path, cwd: &Path) -> Vec<SlashCommand> {
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    let mut push = |command: SlashCommand| {
        if seen.insert(command.name.clone()) {
            out.push(command);
        }
    };
    for (name, hint, description) in BUILT_INS {
        push(vendor(name, non_empty(hint), non_empty(description)));
    }
    let claude_home = home.join(".claude");
    let claude_cwd = cwd.join(".claude");
    for command in commands_in(&claude_home.join("commands"), None) {
        push(command);
    }
    for command in commands_in(&claude_cwd.join("commands"), None) {
        push(command);
    }
    for skill in skills_in(&claude_home.join("skills"), None) {
        push(skill);
    }
    for skill in skills_in(&claude_cwd.join("skills"), None) {
        push(skill);
    }
    for (plugin, install) in enabled_plugins(&claude_home) {
        for command in commands_in(&install.join("commands"), Some(&plugin)) {
            push(command);
        }
        for skill in skills_in(&install.join("skills"), Some(&plugin)) {
            push(skill);
        }
    }
    out
}

fn vendor(name: &str, argument_hint: Option<String>, description: Option<String>) -> SlashCommand {
    SlashCommand {
        name: name.to_string(),
        source: SlashCommandSource::Vendor,
        description,
        argument_hint,
        // Never refused by CADRE: it is text, and what the agent does with text is its business.
        refusal: None,
        plugin: None,
    }
}

fn non_empty(value: &str) -> Option<String> {
    let trimmed = value.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

/// How deep a `commands/` tree is followed. The CLI namespaces one level (`dir:name`); anything
/// deeper is unusual, and a bound is what keeps a planted cycle from recursing for ever.
const MAX_DEPTH: usize = 4;
/// How many command files one tree may contribute. Far above any real `.claude/commands`, and
/// far below what would make a menu unusable.
const MAX_FILES: usize = 512;
/// How much of a file is read for its frontmatter, which is at the top by definition. A body
/// that runs to megabytes is never needed and never loaded.
const HEAD_BYTES: u64 = 16 * 1024;

/// `*.md` under `dir`, recursively; a file in a subdirectory is `sub:name`, and a plugin prefixes
/// its own name — `plugin:sub:name` is how the CLI spells it too.
fn commands_in(dir: &Path, plugin: Option<&str>) -> Vec<SlashCommand> {
    let mut files = Vec::new();
    walk_md(dir, 0, &mut files);
    let mut out = Vec::new();
    for file in files {
        let Ok(relative) = file.strip_prefix(dir) else {
            continue;
        };
        let mut parts: Vec<String> = relative
            .with_extension("")
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect();
        if let Some(plugin) = plugin {
            parts.insert(0, plugin.to_string());
        }
        let name = parts.join(":");
        let fm = frontmatter(&read_head(&file));
        out.push(vendor(
            &name,
            fm.get("argument-hint").cloned(),
            fm.get("description").cloned(),
        ));
    }
    out
}

/// The first [`HEAD_BYTES`] of a file as text, or nothing. Never a symlink: what a link points at
/// is not this tree's, and following one is how a read leaves `~/.claude`.
fn read_head(path: &Path) -> String {
    use std::io::Read as _;
    if is_symlink(path) {
        return String::new();
    }
    let Ok(file) = fs::File::open(path) else {
        return String::new();
    };
    let mut bytes = Vec::new();
    if file.take(HEAD_BYTES).read_to_end(&mut bytes).is_err() {
        return String::new();
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

fn is_symlink(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_symlink())
}

/// `<dir>/<skill>/SKILL.md`, named by frontmatter `name` and falling back to the directory; a
/// skill marked `user-invocable: false` is the model's alone and is not a slash command.
fn skills_in(dir: &Path, plugin: Option<&str>) -> Vec<SlashCommand> {
    if is_symlink(dir) {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut dirs: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_dir() && !is_symlink(p))
        .take(MAX_FILES)
        .collect();
    dirs.sort();
    let mut out = Vec::new();
    for skill_dir in dirs {
        let body = read_head(&skill_dir.join("SKILL.md"));
        if body.is_empty() {
            continue;
        }
        let fm = frontmatter(&body);
        if fm.get("user-invocable").map(String::as_str) == Some("false") {
            continue;
        }
        let base = fm
            .get("name")
            .cloned()
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| {
                skill_dir
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned()
            });
        let name = match plugin {
            Some(plugin) => format!("{plugin}:{base}"),
            None => base,
        };
        out.push(vendor(
            &name,
            fm.get("argument-hint").cloned(),
            fm.get("description").cloned(),
        ));
    }
    out
}

/// Bounded in three ways — depth, count, and no symlinks — because this runs on the daemon over a
/// directory the daemon does not own. A cycle planted in `.claude/commands` must cost a few
/// skipped entries, not a stack.
fn walk_md(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth > MAX_DEPTH || out.len() >= MAX_FILES || is_symlink(dir) {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut paths: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
    paths.sort();
    for path in paths {
        if out.len() >= MAX_FILES {
            return;
        }
        if is_symlink(&path) {
            continue;
        }
        if path.is_dir() {
            walk_md(&path, depth + 1, out);
        } else if path.extension().is_some_and(|e| e == "md") {
            out.push(path);
        }
    }
}

/// `(plugin name, install path)` for every plugin `settings.json` enables.
///
/// `installed_plugins.json` (v2) keys plugins as `name@marketplace` with one record per scope,
/// each carrying `installPath`; `settings.json#enabledPlugins` maps the same key to a boolean.
/// The CLI names the plugin's commands by the part before `@`.
///
/// **An `installPath` is only followed inside `~/.claude/plugins`.** The file is the user's own,
/// but what this reads is serialized onto the wire for every viewer of the session, so a record
/// pointing anywhere else — a corrupted file, a `..` — is skipped rather than walked. The cost is
/// a plugin installed from a directory outside the cache waiting for the handshake to be offered.
fn enabled_plugins(claude_home: &Path) -> Vec<(String, PathBuf)> {
    let read_json = |path: PathBuf| -> serde_json::Value {
        fs::read_to_string(path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or(serde_json::Value::Null)
    };
    let installed = read_json(claude_home.join("plugins").join("installed_plugins.json"));
    let settings = read_json(claude_home.join("settings.json"));
    let enabled = settings.get("enabledPlugins").and_then(|v| v.as_object());
    let Some(plugins) = installed.get("plugins").and_then(|v| v.as_object()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (key, records) in plugins {
        let on = enabled
            .and_then(|e| e.get(key))
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);
        if !on {
            continue;
        }
        let Some(install) = records.as_array().and_then(|rs| {
            rs.iter()
                .find_map(|r| r.get("installPath").and_then(|v| v.as_str()))
        }) else {
            continue;
        };
        let install = PathBuf::from(install);
        if !inside_plugin_cache(claude_home, &install) {
            continue;
        }
        let name = key.split('@').next().unwrap_or(key).to_string();
        out.push((name, install));
    }
    out
}

/// Lexically under `<claude_home>/plugins`, with no `..` anywhere in it. Lexical rather than
/// canonicalised on purpose: `canonicalize` on Windows yields a `\\?\` path that never matches a
/// plain one, and the symlink half of the question is answered by the walk, which follows none.
fn inside_plugin_cache(claude_home: &Path, install: &Path) -> bool {
    let root = claude_home.join("plugins");
    install.starts_with(&root)
        && !install
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
}

/// The leading `---` block as flat `key: value` pairs. Quotes stripped, CRLF tolerated, nothing
/// nested — the four keys read here are all scalars in every command and skill the CLI ships.
pub(crate) fn frontmatter(body: &str) -> BTreeMap<String, String> {
    let mut lines = body.lines().map(|l| l.trim_end_matches('\r'));
    let mut out = BTreeMap::new();
    if lines.next().map(str::trim) != Some("---") {
        return out;
    }
    for line in lines {
        if line.trim() == "---" {
            break;
        }
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        let value = value
            .trim()
            .trim_matches('"')
            .trim_matches('\'')
            .to_string();
        out.insert(key.trim().to_string(), value);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    fn write(path: &Path, body: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, body).unwrap();
    }

    fn names(list: &[SlashCommand]) -> Vec<&str> {
        list.iter().map(|c| c.name.as_str()).collect()
    }

    fn find<'a>(list: &'a [SlashCommand], name: &str) -> &'a SlashCommand {
        list.iter()
            .find(|c| c.name == name)
            .unwrap_or_else(|| panic!("{name} missing"))
    }

    /// A home with nothing of the reader's in it still offers the CLI's own commands — that table
    /// is the one source that is never on disk.
    #[test]
    fn an_empty_home_offers_the_built_ins() {
        let home = TempDir::new("cadre-cmds-home");
        let cwd = TempDir::new("cadre-cmds-cwd");
        let list = harvest(home.path(), cwd.path());
        assert!(names(&list).contains(&"compact"));
        assert!(names(&list).contains(&"context"));
        assert!(
            !names(&list).contains(&"__remote-workflow"),
            "an internal entry was offered"
        );
        for command in &list {
            assert_eq!(command.source, SlashCommandSource::Vendor);
            assert_eq!(command.refusal, None);
        }
        assert_eq!(
            find(&list, "compact").argument_hint.as_deref(),
            Some("<optional custom summarization instructions>")
        );
        assert_eq!(
            find(&list, "context").argument_hint,
            None,
            "an empty hint must travel as absent"
        );
    }

    #[test]
    fn user_and_project_commands_are_named_by_file_and_directory() {
        let home = TempDir::new("cadre-cmds-home");
        let cwd = TempDir::new("cadre-cmds-cwd");
        write(
            &home.path().join(".claude/commands/ship.md"),
            "---\ndescription: Ship it\nargument-hint: <version>\n---\nbody",
        );
        write(
            &home.path().join(".claude/commands/git/sync.md"),
            "---\ndescription: \"Sync branches\"\n---\n",
        );
        write(
            &cwd.path().join(".claude/commands/deploy.md"),
            "no frontmatter at all",
        );
        let list = harvest(home.path(), cwd.path());
        assert_eq!(find(&list, "ship").description.as_deref(), Some("Ship it"));
        assert_eq!(
            find(&list, "ship").argument_hint.as_deref(),
            Some("<version>")
        );
        assert_eq!(
            find(&list, "git:sync").description.as_deref(),
            Some("Sync branches")
        );
        assert_eq!(find(&list, "deploy").description, None);
    }

    #[test]
    fn skills_use_their_frontmatter_name_and_skip_the_ones_a_person_cannot_invoke() {
        let home = TempDir::new("cadre-cmds-home");
        let cwd = TempDir::new("cadre-cmds-cwd");
        write(
            &home.path().join(".claude/skills/brainstorm/SKILL.md"),
            "---\nname: brainstorming\ndescription: Think first\n---\n",
        );
        write(
            &cwd.path().join(".claude/skills/hidden/SKILL.md"),
            "---\ndescription: model only\nuser-invocable: false\n---\n",
        );
        write(
            &cwd.path().join(".claude/skills/unnamed/SKILL.md"),
            "---\ndescription: falls back to the directory\n---\n",
        );
        let list = harvest(home.path(), cwd.path());
        assert!(names(&list).contains(&"brainstorming"));
        assert!(names(&list).contains(&"unnamed"));
        assert!(!names(&list).contains(&"hidden"));
        assert!(
            !names(&list).contains(&"brainstorm"),
            "the directory name leaked past the frontmatter name"
        );
    }

    /// Only an **enabled** plugin's commands and skills are offered, namespaced by plugin name.
    #[test]
    fn enabled_plugins_are_offered_under_their_name_and_disabled_ones_are_not() {
        let home = TempDir::new("cadre-cmds-home");
        let cwd = TempDir::new("cadre-cmds-cwd");
        let on = home
            .path()
            .join(".claude/plugins/cache/market/onplug/1.0.0");
        let off = home
            .path()
            .join(".claude/plugins/cache/market/offplug/1.0.0");
        write(
            &on.join("commands/review.md"),
            "---\ndescription: Review\n---\n",
        );
        write(
            &on.join("skills/plan/SKILL.md"),
            "---\nname: plan\ndescription: Plan\n---\n",
        );
        write(
            &off.join("commands/nope.md"),
            "---\ndescription: never\n---\n",
        );
        write(
            &home.path().join(".claude/plugins/installed_plugins.json"),
            &serde_json::json!({ "version": 2, "plugins": {
                "onplug@market": [{ "scope": "user", "installPath": on.to_string_lossy() }],
                "offplug@market": [{ "scope": "user", "installPath": off.to_string_lossy() }],
            }})
            .to_string(),
        );
        write(
            &home.path().join(".claude/settings.json"),
            r#"{ "enabledPlugins": { "onplug@market": true, "offplug@market": false } }"#,
        );
        let list = harvest(home.path(), cwd.path());
        assert!(names(&list).contains(&"onplug:review"));
        assert!(names(&list).contains(&"onplug:plan"));
        assert!(!names(&list).iter().any(|n| n.starts_with("offplug:")));
    }

    /// What is read here reaches every viewer of the session, so a record that points outside the
    /// plugin cache — or climbs out of it — is not followed. Raised by an independent review.
    #[test]
    fn a_plugin_installed_outside_the_cache_is_not_walked() {
        let home = TempDir::new("cadre-cmds-home");
        let cwd = TempDir::new("cadre-cmds-cwd");
        let elsewhere = TempDir::new("cadre-cmds-elsewhere");
        write(
            &elsewhere.path().join("commands/leak.md"),
            "---\ndescription: outside\n---\n",
        );
        let climbing = home.path().join(".claude/plugins/cache/../../../elsewhere");
        write(
            &home.path().join(".claude/plugins/installed_plugins.json"),
            &serde_json::json!({ "version": 2, "plugins": {
                "outside@market": [{ "scope": "user", "installPath": elsewhere.path().to_string_lossy() }],
                "climb@market": [{ "scope": "user", "installPath": climbing.to_string_lossy() }],
            }})
            .to_string(),
        );
        write(
            &home.path().join(".claude/settings.json"),
            r#"{ "enabledPlugins": { "outside@market": true, "climb@market": true } }"#,
        );
        let list = harvest(home.path(), cwd.path());
        assert!(!names(&list)
            .iter()
            .any(|n| n.starts_with("outside:") || n.starts_with("climb:")));
    }

    /// The walk is bounded in depth and count, so a tree nobody would build by hand costs a few
    /// skipped entries rather than a stack or a menu of thousands.
    #[test]
    fn the_walk_stops_at_its_depth_and_count_bounds() {
        let home = TempDir::new("cadre-cmds-home");
        let cwd = TempDir::new("cadre-cmds-cwd");
        let mut deep = home.path().join(".claude/commands");
        for level in 0..MAX_DEPTH {
            deep = deep.join(format!("d{level}"));
        }
        write(&deep.join("reachable.md"), "");
        write(&deep.join("too-deep").join("unreachable.md"), "");
        for i in 0..(MAX_FILES + 50) {
            write(&cwd.path().join(format!(".claude/commands/c{i:04}.md")), "");
        }
        let list = harvest(home.path(), cwd.path());
        assert!(names(&list).iter().any(|n| n.ends_with(":reachable")));
        assert!(!names(&list).iter().any(|n| n.ends_with(":unreachable")));
        let project_rows = list
            .iter()
            .filter(|c| {
                c.name.len() == 5
                    && c.name.starts_with('c')
                    && c.name[1..].chars().all(|ch| ch.is_ascii_digit())
            })
            .count();
        assert_eq!(project_rows, MAX_FILES);
    }

    /// A link is never followed — not a directory, not a file — so a cycle planted in the tree
    /// ends the walk where it starts and a link out of `~/.claude` reads nothing.
    #[cfg(unix)]
    #[test]
    fn links_are_not_followed() {
        let home = TempDir::new("cadre-cmds-home");
        let cwd = TempDir::new("cadre-cmds-cwd");
        let elsewhere = TempDir::new("cadre-cmds-elsewhere");
        write(
            &elsewhere.path().join("secret.md"),
            "---\ndescription: leaked\n---\n",
        );
        let commands = home.path().join(".claude/commands");
        fs::create_dir_all(&commands).unwrap();
        std::os::unix::fs::symlink(&commands, commands.join("cycle")).unwrap();
        std::os::unix::fs::symlink(elsewhere.path(), commands.join("out")).unwrap();
        std::os::unix::fs::symlink(elsewhere.path().join("secret.md"), commands.join("file.md"))
            .unwrap();
        let list = harvest(home.path(), cwd.path());
        assert!(!names(&list)
            .iter()
            .any(|n| n.contains("cycle") || n.contains("out:") || n == &"file"));
    }

    /// The vendor's own list is authoritative on names, so a disk entry that repeats a built-in
    /// name appears once — the built-in's prose wins, because the CLI would run the built-in.
    #[test]
    fn a_disk_entry_never_duplicates_a_built_in() {
        let home = TempDir::new("cadre-cmds-home");
        let cwd = TempDir::new("cadre-cmds-cwd");
        write(
            &home.path().join(".claude/commands/compact.md"),
            "---\ndescription: mine\n---\n",
        );
        let list = harvest(home.path(), cwd.path());
        assert_eq!(list.iter().filter(|c| c.name == "compact").count(), 1);
        assert_ne!(find(&list, "compact").description.as_deref(), Some("mine"));
    }

    #[test]
    fn frontmatter_reads_only_the_leading_block() {
        let fm = frontmatter("---\ndescription: a\n---\nbody\n---\ndescription: b\n---\n");
        assert_eq!(fm.get("description").map(String::as_str), Some("a"));
        assert!(frontmatter("no block").is_empty());
        assert_eq!(
            frontmatter("---\r\nname: crlf\r\n---\r\n")
                .get("name")
                .map(String::as_str),
            Some("crlf")
        );
        // A value with a colon in it is not split twice.
        assert_eq!(
            frontmatter("---\nargument-hint: <a: b>\n---\n")
                .get("argument-hint")
                .map(String::as_str),
            Some("<a: b>"),
        );
    }
}
