//! Plugin skills and prompts for agents (spec 2026-10-16 "Plugin skills and prompts").
//!
//! A **skill** is the directory `skills/<name>/` in a package, holding a `SKILL.md`. The vendor's own
//! skill loader gets a checked copy, so the model decides when to use it -- Claude as a local plugin
//! (`plugins: [{type: "local", ...}]`), Codex as an extra skill root (`skills/extraRoots/set`).
//!
//! A **prompt** is the file `prompts/<name>.md`, a message template a person starts from the `/` menu
//! as `/<plugin>:<name>`. The daemon expands it (`cadre_daemon::PluginPrompts`), so it is the same on
//! every vendor.
//!
//! The rules a package is held to here are applied in the same words at publish by the registry
//! (`services/api/internal/registry/publish.go`, `checkAgentFiles`).

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock, Weak};
use std::time::{Duration, SystemTime};

use cadre_protocol::generated::{
    PluginAgentPrompt, SlashCommand, SlashCommandPlugin, SlashCommandSource,
};

use crate::plugins::packages::Roster;
use crate::plugins::PluginsShared;

#[cfg(test)]
pub(crate) mod tests;

/// The most files one skill may hold.
pub const SKILL_FILE_LIMIT: usize = 64;
/// The most bytes one skill's files may hold together.
pub const SKILL_BYTE_LIMIT: usize = 1 << 20;
/// The most bytes a prompt template may be.
pub const PROMPT_BYTE_LIMIT: usize = 32 << 10;

/// The front matter a plugin skill may carry: the Agent Skills standard's descriptive fields.
/// Anything else -- `hooks`, `allowed-tools` and the rest of Claude's extensions -- can run a command
/// or approve a tool around CADRE's gates, so it is refused rather than passed on.
const SKILL_FIELDS: &[&str] = &[
    "name",
    "description",
    "license",
    "compatibility",
    "metadata",
];

/// How long a materialized directory is kept after a session was last given it.
const RETAIN: Duration = Duration::from_secs(30 * 24 * 60 * 60);
/// How long a temporary directory an interrupted write left behind is kept.
const RETAIN_TEMPORARY: Duration = Duration::from_secs(24 * 60 * 60);

/// The most a qualified skill or prompt name may be: the Agent Skills limit on a skill's name.
const NAME_LIMIT: usize = 64;

/// The file that marks a finished directory, and whose time says when a session last used it.
const MARKER: &str = ".claude-plugin/plugin.json";

/// A skill's files as read: `(path within the skill, bytes)`, sorted by path.
pub type SkillFiles = Vec<(String, Vec<u8>)>;

/// Why a package's skill or prompt was refused: the sentence, and whether it was a file the package
/// does not carry (`missing-file`) rather than one it carries badly (`malformed-manifest`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refusal {
    pub missing: bool,
    pub reason: String,
}

impl Refusal {
    fn missing(reason: String) -> Self {
        Self {
            missing: true,
            reason,
        }
    }

    fn bad(reason: String) -> Self {
        Self {
            missing: false,
            reason,
        }
    }
}

/// The Zod `PluginAgentName` grammar: lowercase words joined by single `-`, at most 40 characters.
/// So one plain path segment, never `..`, a separator or a drive.
#[must_use]
pub fn is_agent_name(name: &str) -> bool {
    name.len() <= 40
        && !name.is_empty()
        && name.split('-').all(|word| {
            !word.is_empty()
                && word
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        })
}

/// What is wrong with a `SKILL.md`, or `None` when nothing is. The registry's `skillProblem`,
/// sentence for sentence.
///
/// Front matter is a `---` line, top-level `key:` lines (an indented line belongs to the key above
/// it), and a closing `---` line. It must carry a non-empty `description`, and only
/// [`SKILL_FIELDS`]. And the file may not hold `` !` ``, which Claude reads as a shell command to run
/// before the model sees the skill.
///
/// **Read the way a YAML reader could read it, and stricter where the two might differ**, because
/// the checked front matter must be at least what the vendor parses. So a line break is LF or CRLF
/// only -- YAML also breaks on a lone CR (and YAML 1.1 on NEL, LS and PS), which would hide a key
/// inside what this reads as one line -- and the closing line is exactly `---`: an indented one is
/// block-scalar content to YAML, and closing on it would leave the keys after it unread.
#[must_use]
pub fn skill_problem(text: &str) -> Option<String> {
    if text.contains("!`") {
        return Some("may not run a shell command (!`)".to_owned());
    }
    let no_description = || Some("must open with front matter carrying a description".to_owned());
    let text = text.replace("\r\n", "\n");
    if text.contains(['\r', '\u{85}', '\u{2028}', '\u{2029}']) {
        return Some("may break lines only with LF or CRLF".to_owned());
    }
    let mut lines = text.split('\n');
    if lines.next() != Some("---") {
        return no_description();
    }
    let mut described = false;
    for line in lines {
        if line == "---" {
            return if described { None } else { no_description() };
        }
        if line.is_empty() || line.starts_with([' ', '\t', '#']) {
            continue;
        }
        let (key, value) = line.split_once(':').unwrap_or((line, ""));
        let key = key.trim();
        if !SKILL_FIELDS.contains(&key) {
            return Some(format!(
                "front matter may hold only {}, not {key}",
                SKILL_FIELDS.join(", ")
            ));
        }
        if key == "description" && !value.trim().is_empty() {
            described = true;
        }
    }
    no_description()
}

/// `text` with its front-matter `name` set to `name`, or a `name` line added when it has none.
/// Called only on a `SKILL.md` [`skill_problem`] passed, so the front matter is there.
#[must_use]
pub fn rename_skill(text: &str, name: &str) -> String {
    let text = text.replace("\r\n", "\n");
    let mut lines: Vec<String> = text.split('\n').map(str::to_owned).collect();
    let close = lines
        .iter()
        .skip(1)
        .position(|line| line == "---")
        .map_or(lines.len(), |at| at + 1);
    let named = format!("name: {name}");
    match (1..close).find(|&at| lines[at].starts_with("name:")) {
        Some(at) => lines[at] = named,
        None => lines.insert(1, named),
    }
    lines.join("\n")
}

/// Every file of the skill `name` in the package at `dir`, read now: `(path within the skill, bytes)`,
/// sorted by path. Held to the skill rules, so what comes back is what may be handed to an agent.
///
/// # Errors
///
/// A rule the skill breaks, or a file that could not be read.
pub fn read_skill(dir: &Path, name: &str) -> Result<SkillFiles, Refusal> {
    // Before any path is built from it: the generated type is a plain string, so the schema's
    // grammar has not been applied to a manifest this daemon parsed, and `../hooks` is a string.
    if !is_agent_name(name) {
        return Err(Refusal::bad(format!("skills {name:?} is not a skill name")));
    }
    let parent = dir.join("skills");
    if std::fs::symlink_metadata(&parent).is_ok_and(|meta| !meta.file_type().is_dir()) {
        return Err(Refusal::bad(
            "skills/ must be a directory, not a link".to_owned(),
        ));
    }
    let root = parent.join(name);
    let place = format!("skills/{name}/");
    // The skill's own directory too, since `read_dir` below would follow a link to anywhere.
    if std::fs::symlink_metadata(&root).is_ok_and(|meta| !meta.file_type().is_dir()) {
        return Err(Refusal::bad(format!(
            "{place} is not a directory, which a skill must be"
        )));
    }
    let mut files = Vec::new();
    let mut bytes = 0usize;
    let mut pending = vec![(root.clone(), String::new())];
    while let Some((at, prefix)) = pending.pop() {
        let entries = std::fs::read_dir(&at).map_err(|err| {
            if prefix.is_empty() && err.kind() == std::io::ErrorKind::NotFound {
                Refusal::missing(format!("{place}SKILL.md is missing from the package"))
            } else {
                Refusal::bad(format!("{place}{prefix} could not be read: {err}"))
            }
        })?;
        for entry in entries {
            let entry = entry
                .map_err(|err| Refusal::bad(format!("{place}{prefix} could not be read: {err}")))?;
            let Some(file_name) = entry.file_name().to_str().map(str::to_owned) else {
                return Err(Refusal::bad(format!(
                    "{place}{prefix} holds a name that is not UTF-8"
                )));
            };
            let relative = format!("{prefix}{file_name}");
            // `symlink_metadata`, not `metadata`: a link is refused for what it is, never followed to
            // whatever it names outside the package.
            let kind = std::fs::symlink_metadata(entry.path())
                .map_err(|err| Refusal::bad(format!("{place}{relative} could not be read: {err}")))?
                .file_type();
            if kind.is_dir() {
                pending.push((entry.path(), format!("{relative}/")));
                continue;
            }
            if !kind.is_file() {
                return Err(Refusal::bad(format!(
                    "{place}{relative} is a link, which a skill may not carry"
                )));
            }
            let body = std::fs::read(entry.path()).map_err(|err| {
                Refusal::bad(format!("{place}{relative} could not be read: {err}"))
            })?;
            bytes += body.len();
            files.push((relative, body));
            if files.len() > SKILL_FILE_LIMIT || bytes > SKILL_BYTE_LIMIT {
                return Err(Refusal::bad(format!(
                    "skills {name}: a skill holds at most {SKILL_FILE_LIMIT} files and {SKILL_BYTE_LIMIT} bytes"
                )));
            }
        }
    }
    files.sort();
    let Some((_, skill)) = files.iter().find(|(path, _)| path == "SKILL.md") else {
        return Err(Refusal::missing(format!(
            "{place}SKILL.md is missing from the package"
        )));
    };
    let Ok(skill) = std::str::from_utf8(skill) else {
        return Err(Refusal::bad(format!("{place}SKILL.md is not UTF-8 text")));
    };
    if let Some(problem) = skill_problem(skill) {
        return Err(Refusal::bad(format!("{place}SKILL.md {problem}")));
    }
    Ok(files)
}

/// The template of the prompt `name` in the package at `dir`, read now.
///
/// # Errors
///
/// The file is missing, a link, not UTF-8, empty, or over [`PROMPT_BYTE_LIMIT`].
pub fn read_prompt(dir: &Path, name: &str) -> Result<String, Refusal> {
    if !is_agent_name(name) {
        return Err(Refusal::bad(format!(
            "prompts {name:?} is not a prompt name"
        )));
    }
    let place = format!("prompts/{name}.md");
    let path = dir.join("prompts").join(format!("{name}.md"));
    let bad = || {
        Refusal::bad(format!(
            "{place} must be UTF-8 text, not empty, at most {PROMPT_BYTE_LIMIT} bytes"
        ))
    };
    match std::fs::symlink_metadata(&path) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(Refusal::missing(format!(
                "{place} is missing from the package"
            )));
        }
        Err(err) => return Err(Refusal::bad(format!("{place} could not be read: {err}"))),
        Ok(meta) if !meta.file_type().is_file() => {
            return Err(Refusal::bad(format!(
                "{place} is a link, which a prompt may not be"
            )));
        }
        Ok(meta) if meta.len() > PROMPT_BYTE_LIMIT as u64 => return Err(bad()),
        Ok(_) => {}
    }
    let body = std::fs::read(&path)
        .map_err(|err| Refusal::bad(format!("{place} could not be read: {err}")))?;
    let text = String::from_utf8(body).map_err(|_| bad())?;
    if text.len() > PROMPT_BYTE_LIMIT || text.trim().is_empty() {
        return Err(bad());
    }
    // A prompt is a message, and a message is text: an escape or a backspace would be keystrokes
    // to whatever terminal or TUI the text ends up in.
    if text
        .chars()
        .any(|c| c.is_control() && !matches!(c, '\n' | '\t' | '\r'))
    {
        return Err(Refusal::bad(format!(
            "{place} may not hold control characters"
        )));
    }
    Ok(text)
}

/// The package's skills and prompts, held to every rule: names used once, and each file present and
/// well formed. What `packages.rs` applies on load and at install.
///
/// # Errors
///
/// The first rule broken.
pub fn check_package(
    dir: &Path,
    manifest: &cadre_protocol::generated::PluginManifest,
) -> Result<(), Refusal> {
    let mut seen = BTreeSet::new();
    for skill in manifest.skills.iter().flatten() {
        if !seen.insert(skill.name.as_str()) {
            return Err(Refusal::bad(format!(
                "skills {}: a name is used twice in this package",
                skill.name
            )));
        }
        read_skill(dir, &skill.name)?;
    }
    let mut seen = BTreeSet::new();
    for prompt in manifest.prompts.iter().flatten() {
        if !seen.insert(prompt.name.as_str()) {
            return Err(Refusal::bad(format!(
                "prompts {}: a name is used twice in this package",
                prompt.name
            )));
        }
        read_prompt(dir, &prompt.name)?;
    }
    Ok(())
}

/// A plugin id as a name part: without `cadre.`, with `.` made `-`. The tool-name rule
/// (`agent_tools::tool_name`) with `-` for `_`, since a skill name admits no `_`.
fn plugin_part(plugin_id: &str) -> String {
    plugin_id
        .strip_prefix("cadre.")
        .unwrap_or(plugin_id)
        .replace('.', "-")
}

/// `<plugin>{sep}<name>`, or -- when `hashed`, or too long for [`NAME_LIMIT`] -- the plugin part
/// shortened and a hash of the whole id added, which two plugins never share.
fn qualified(plugin_id: &str, name: &str, sep: char, hashed: bool) -> String {
    use sha2::Digest as _;
    let part = plugin_part(plugin_id);
    let plain = format!("{part}{sep}{name}");
    if !hashed && plain.len() <= NAME_LIMIT {
        return plain;
    }
    let digest = sha2::Sha256::digest(plugin_id.as_bytes());
    let hash: String = digest.iter().take(3).map(|b| format!("{b:02x}")).collect();
    let room = NAME_LIMIT.saturating_sub(name.len() + 1 + hash.len() + 1);
    let part = part[..room.min(part.len())].trim_end_matches('-');
    format!("{part}-{hash}{sep}{name}")
}

/// Qualified names for `entries` (`(plugin id, name)`), in order: plain, except that every name two
/// entries would share is hashed instead -- `acme.foo` and `acme-foo` fold to one part, and
/// `foo-bar`+`baz` and `foo`+`bar-baz` join to one skill name. The rule `agent_tools::catalog`
/// applies to tools, so no plugin's skill or prompt can stand in for another's.
///
/// **Repeated until nothing is shared**, because a hashed name is itself a name a third plugin can
/// hold plainly (`acme.foo-<hash>` contributing `art`). Each round hashes every entry still sharing
/// a name, so it ends within one round per entry. What shares a name after that shares a hash of two
/// different ids, and is `None`: left out, never allowed to stand in for the first.
fn qualify_all(entries: &[(&str, &str)], sep: char) -> Vec<Option<String>> {
    let mut hashed = vec![false; entries.len()];
    loop {
        let names: Vec<String> = entries
            .iter()
            .zip(&hashed)
            .map(|((id, name), &hash)| qualified(id, name, sep, hash))
            .collect();
        let mut holders: HashMap<&str, Vec<usize>> = HashMap::new();
        for (at, name) in names.iter().enumerate() {
            holders.entry(name.as_str()).or_default().push(at);
        }
        let mut changed = false;
        for group in holders.values().filter(|group| group.len() > 1) {
            for &at in group {
                changed |= !std::mem::replace(&mut hashed[at], true);
            }
        }
        drop(holders);
        if !changed {
            let mut taken = BTreeSet::new();
            return names
                .into_iter()
                .map(|name| taken.insert(name.clone()).then_some(name))
                .collect();
        }
    }
}

/// The packages whose skills and prompts are on offer: enabled and not blocked.
fn offering<'a>(
    roster: &'a Roster,
    enabled: &'a BTreeSet<String>,
    blocked: &'a BTreeMap<String, Vec<String>>,
) -> impl Iterator<Item = &'a crate::plugins::packages::LoadedPackage> {
    roster.packages.values().filter(move |package| {
        enabled.contains(&package.manifest.id) && !blocked.contains_key(&package.manifest.id)
    })
}

/// One skill on offer: the directory name the agent sees it by, and where its package is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogSkill {
    pub plugin_id: String,
    pub name: String,
    pub qualified: String,
    pub dir: PathBuf,
}

/// The skills of every enabled, unblocked package, with collision-safe names.
#[must_use]
pub fn skill_catalog(
    roster: &Roster,
    enabled: &BTreeSet<String>,
    blocked: &BTreeMap<String, Vec<String>>,
) -> Vec<CatalogSkill> {
    let found: Vec<(&crate::plugins::packages::LoadedPackage, &str)> =
        offering(roster, enabled, blocked)
            .flat_map(|package| {
                package
                    .manifest
                    .skills
                    .iter()
                    .flatten()
                    .map(move |skill| (package, skill.name.as_str()))
            })
            .collect();
    let keys: Vec<(&str, &str)> = found
        .iter()
        .map(|(package, name)| (package.manifest.id.as_str(), *name))
        .collect();
    let mut skills: Vec<CatalogSkill> = found
        .iter()
        .zip(qualify_all(&keys, '-'))
        .filter_map(|((package, name), qualified)| {
            Some(CatalogSkill {
                plugin_id: package.manifest.id.clone(),
                name: (*name).to_owned(),
                qualified: qualified?,
                dir: package.dir.clone(),
            })
        })
        .collect();
    skills.sort_by(|a, b| a.qualified.cmp(&b.qualified));
    skills
}

/// Apply owner preferences before the vendor receives its frozen copy. Unreadable preferences
/// offer no packaged skills: a damaged file must not silently re-enable disabled instructions.
pub fn apply_preferences(state_dir: &Path, skills: &mut Vec<CatalogSkill>) {
    match crate::paths::read_disabled_skills(state_dir) {
        Ok(disabled) => skills
            .retain(|skill| !disabled.contains(&format!("{}/{}", skill.plugin_id, skill.name))),
        Err(err) => {
            eprintln!("[cadre] packaged skills disabled: preferences could not be read: {err}");
            skills.clear();
        }
    }
}

/// A package Markdown skill asset, admitted through the same checked reader the vendor uses.
/// Arbitrary package paths and non-Markdown support files are never exposed by this seam.
pub fn read_asset(
    package: &crate::plugins::packages::LoadedPackage,
    path: &str,
) -> Result<Vec<u8>, String> {
    let rest = path.strip_prefix("skills/").ok_or("not a skill asset")?;
    let (name, relative) = rest.split_once('/').ok_or("not a skill asset")?;
    if !relative.ends_with(".md")
        || !package
            .manifest
            .skills
            .iter()
            .flatten()
            .any(|skill| skill.name == name)
    {
        return Err("this package does not provide that skill Markdown".to_owned());
    }
    read_skill(&package.dir, name)
        .map_err(|error| error.reason)?
        .into_iter()
        .find(|(file, _)| file == relative)
        .map(|(_, bytes)| bytes)
        .ok_or_else(|| "this package does not provide that skill Markdown".to_owned())
}

/// One prompt on offer: the command a person types (without its `/`), and where its package is.
#[derive(Debug, Clone)]
pub struct CatalogPrompt {
    pub command: String,
    pub plugin_id: String,
    pub plugin_name: String,
    pub prompt: PluginAgentPrompt,
    pub dir: PathBuf,
}

impl CatalogPrompt {
    /// The `/` menu entry: `source: vendor`, because a client sends it as text, and `plugin` naming
    /// where it came from.
    #[must_use]
    pub fn command_entry(&self) -> SlashCommand {
        SlashCommand {
            name: self.command.clone(),
            source: SlashCommandSource::Vendor,
            description: Some(self.prompt.description.clone()),
            argument_hint: self.prompt.argument_hint.clone(),
            refusal: None,
            plugin: Some(SlashCommandPlugin {
                id: self.plugin_id.clone(),
                name: self.plugin_name.clone(),
            }),
        }
    }
}

/// The prompts of every enabled, unblocked package, as `<plugin>:<name>` with collisions hashed.
#[must_use]
pub fn prompt_catalog(
    roster: &Roster,
    enabled: &BTreeSet<String>,
    blocked: &BTreeMap<String, Vec<String>>,
) -> Vec<CatalogPrompt> {
    let found: Vec<(&crate::plugins::packages::LoadedPackage, &PluginAgentPrompt)> =
        offering(roster, enabled, blocked)
            .flat_map(|package| {
                package
                    .manifest
                    .prompts
                    .iter()
                    .flatten()
                    .map(move |prompt| (package, prompt))
            })
            .collect();
    let keys: Vec<(&str, &str)> = found
        .iter()
        .map(|(package, prompt)| (package.manifest.id.as_str(), prompt.name.as_str()))
        .collect();
    let mut prompts: Vec<CatalogPrompt> = found
        .iter()
        .zip(qualify_all(&keys, ':'))
        .filter_map(|((package, prompt), command)| {
            Some(CatalogPrompt {
                command: command?,
                plugin_id: package.manifest.id.clone(),
                plugin_name: package.manifest.name.clone(),
                prompt: (*prompt).clone(),
                dir: package.dir.clone(),
            })
        })
        .collect();
    // By plugin, then name -- not by command, which a hashed name can sort away from its plugin's
    // others: the menu heads each plugin's run of prompts once, so a plugin's run must be one run.
    prompts.sort_by(|a, b| (&a.plugin_id, &a.prompt.name).cmp(&(&b.plugin_id, &b.prompt.name)));
    prompts
}

/// `template` with `arguments` put in: every `$ARGUMENTS` replaced, or -- with none in it -- the
/// arguments after a blank line.
#[must_use]
pub fn apply_template(template: &str, arguments: &str) -> String {
    let template = template.trim_end();
    if template.contains("$ARGUMENTS") {
        template.replace("$ARGUMENTS", arguments)
    } else if arguments.is_empty() {
        template.to_owned()
    } else {
        format!("{template}\n\n{arguments}")
    }
}

/// `text` split as a prompt command: `/<command>` and what follows it, trimmed. `None` when it does
/// not start with `/` or its command holds no `:`, which no prompt's lacks.
#[must_use]
pub fn split_command(text: &str) -> Option<(&str, &str)> {
    let rest = text.strip_prefix('/')?;
    let (command, arguments) = match rest.find(char::is_whitespace) {
        Some(at) => (&rest[..at], rest[at..].trim()),
        None => (rest, ""),
    };
    command.contains(':').then_some((command, arguments))
}

/// The skills on offer, copied into one directory under `<state_dir>/agent-skills/`, or `None` when
/// there are none (or none could be read).
///
/// Every file is read first and the rules applied to what was read, so the copy is of a checked
/// snapshot. The directory's name hashes every path and byte, so the same skills share one directory
/// and a change is a new one; it is written beside its final name and renamed into place, and never
/// rewritten after, so a running agent's files do not change under it.
#[must_use]
pub fn materialize(state_dir: &Path, skills: &[CatalogSkill]) -> Option<PathBuf> {
    use sha2::Digest as _;
    let mut read = Vec::new();
    for skill in skills {
        match read_skill(&skill.dir, &skill.name) {
            Ok(files) => read.push((skill, files)),
            Err(refusal) => eprintln!(
                "[cadre] {}'s skill {} was left out of this session: {}",
                skill.plugin_id, skill.name, refusal.reason
            ),
        }
    }
    if read.is_empty() {
        return None;
    }
    let mut hasher = sha2::Sha256::new();
    for (skill, files) in &read {
        for (path, body) in files {
            for part in [skill.qualified.as_bytes(), path.as_bytes(), body] {
                hasher.update((part.len() as u64).to_le_bytes());
                hasher.update(part);
            }
        }
    }
    let digest: String = hasher
        .finalize()
        .iter()
        .take(12)
        .map(|b| format!("{b:02x}"))
        .collect();
    // Absolute, because the agent reads it from the session's working directory, not the daemon's:
    // `cadre up --state-dir .cadre-dev` is a relative state directory.
    let base = std::path::absolute(state_dir.join("agent-skills")).ok()?;
    let target = base.join(&digest);
    if target.join(MARKER).is_file() {
        touch(&target.join(MARKER));
        return Some(target);
    }
    let temporary = base.join(format!(".tmp-{}", uuid::Uuid::new_v4().simple()));
    let written =
        write_skills(&temporary, &read).and_then(|()| std::fs::rename(&temporary, &target));
    match written {
        Ok(()) => Some(target),
        // Another session wrote the same skills first: theirs is identical, and is the one kept.
        Err(_) if target.join(MARKER).is_file() => {
            let _ = std::fs::remove_dir_all(&temporary);
            touch(&target.join(MARKER));
            Some(target)
        }
        Err(err) => {
            let _ = std::fs::remove_dir_all(&temporary);
            eprintln!("[cadre] plugin skills could not be written for this session: {err}");
            None
        }
    }
}

fn write_skills(at: &Path, read: &[(&CatalogSkill, SkillFiles)]) -> std::io::Result<()> {
    std::fs::create_dir_all(at.join(".claude-plugin"))?;
    std::fs::write(at.join(MARKER), b"{\"name\":\"cadre\"}\n")?;
    for (skill, files) in read {
        let root = at.join("skills").join(&skill.qualified);
        for (path, body) in files {
            let target = path
                .split('/')
                .fold(root.clone(), |dir, part| dir.join(part));
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent)?;
            }
            if path == "SKILL.md" {
                // `read_skill` checked it is UTF-8.
                let text = String::from_utf8_lossy(body);
                std::fs::write(&target, rename_skill(&text, &skill.qualified))?;
            } else {
                std::fs::write(&target, body)?;
            }
        }
    }
    Ok(())
}

fn touch(path: &Path) {
    if let Ok(file) = std::fs::File::options().write(true).open(path) {
        let _ = file.set_modified(SystemTime::now());
    }
}

/// Remove what `agent-skills/` holds that no session has been given for [`RETAIN`], and temporary
/// directories an interrupted write left. **By age, not on start**: an agent is not guaranteed to die
/// with the daemon -- a crash runs no destructor -- so one may still be reading a directory a restart
/// would otherwise empty.
pub fn sweep(state_dir: &Path, now: SystemTime) {
    let Ok(entries) = std::fs::read_dir(state_dir.join("agent-skills")) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let temporary = entry.file_name().to_string_lossy().starts_with(".tmp-");
        let (stamp, keep) = if temporary {
            (std::fs::metadata(&path), RETAIN_TEMPORARY)
        } else {
            (std::fs::metadata(path.join(MARKER)), RETAIN)
        };
        // A stamp later than `now` is a clock that moved back since it was written: age zero, kept.
        let age = stamp
            .and_then(|meta| meta.modified())
            .ok()
            .map(|at| now.duration_since(at).unwrap_or_default());
        // A directory with no marker is one nothing finished writing: as old as anything can be.
        if age.is_none_or(|age| age > keep) {
            if let Err(err) = std::fs::remove_dir_all(&path) {
                eprintln!(
                    "[cadre] an old plugin skill directory, {}, could not be removed: {err}",
                    path.display()
                );
            }
        }
    }
}

/// The daemon's prompts, as the session manager asks for them: the menu entries, the revision that
/// moves when they may have, and the expansion.
#[derive(Default)]
pub struct AgentPrompts {
    plugins: OnceLock<Weak<PluginsShared>>,
}

impl std::fmt::Debug for AgentPrompts {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AgentPrompts").finish_non_exhaustive()
    }
}

impl AgentPrompts {
    /// Reach the plugins through `shared`, once they are composed. A `Weak` for `AgentTools`'s reason.
    pub fn set_plugins(&self, shared: &Arc<PluginsShared>) {
        let _ = self.plugins.set(Arc::downgrade(shared));
    }

    fn catalog(&self) -> Vec<CatalogPrompt> {
        let Some(shared) = self.plugins.get().and_then(Weak::upgrade) else {
            return Vec::new();
        };
        let roster = shared.roster();
        let enabled = crate::paths::read_enabled_plugins(shared.state_dir());
        let blocked = crate::plugins::extensions::blocked_reasons(&roster, &enabled);
        prompt_catalog(&roster, &enabled, &blocked)
    }
}

impl cadre_daemon::PluginPrompts for AgentPrompts {
    fn commands(&self) -> Vec<SlashCommand> {
        self.catalog()
            .iter()
            .map(CatalogPrompt::command_entry)
            .collect()
    }

    fn revision(&self) -> u64 {
        self.plugins
            .get()
            .and_then(Weak::upgrade)
            .map_or(0, |shared| shared.roster_revision())
    }

    fn expand(&self, text: &str) -> Option<String> {
        // Cheap before the roster is read: most messages are not a command at all.
        let (command, arguments) = split_command(text)?;
        let prompt = self
            .catalog()
            .into_iter()
            .find(|prompt| prompt.command == command)?;
        match read_prompt(&prompt.dir, &prompt.prompt.name) {
            Ok(template) => Some(apply_template(&template, arguments)),
            Err(refusal) => {
                // Sent as typed rather than dropped: the person sees their command reach the agent,
                // and the log says why it was not expanded.
                eprintln!(
                    "[cadre] {}'s prompt {} could not be read: {}",
                    prompt.plugin_id, prompt.prompt.name, refusal.reason
                );
                None
            }
        }
    }
}
