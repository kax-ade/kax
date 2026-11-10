use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use cadre_protocol::generated::PluginManifest;
use serde_json::json;

use super::*;
use crate::plugins::packages::{LoadedPackage, Roster};

const SKILL: &str =
    "---\nname: art\ndescription: Make game art.\nmetadata:\n  owner: x\n---\nUse the tools.\n";

fn manifest(id: &str, skills: &[&str], prompts: &[&str]) -> PluginManifest {
    serde_json::from_value(json!({
        "id": id, "name": format!("Name of {id}"), "version": "1.0.0",
        "engines": { "cadre": "*" }, "permissions": [], "contributions": [],
        "skills": skills.iter().map(|name| json!({ "name": name })).collect::<Vec<_>>(),
        "prompts": prompts.iter().map(|name| json!({
            "name": name, "description": format!("the {name} prompt"), "argumentHint": "<what>"
        })).collect::<Vec<_>>(),
    }))
    .expect("a manifest")
}

/// A package directory holding each skill (with `SKILL` as its `SKILL.md`) and each prompt.
fn package(root: &Path, id: &str, skills: &[&str], prompts: &[(&str, &str)]) -> LoadedPackage {
    let dir = root.join(id);
    for skill in skills {
        let at = dir.join("skills").join(skill);
        std::fs::create_dir_all(at.join("scripts")).unwrap();
        std::fs::write(
            at.join("SKILL.md"),
            SKILL.replace("name: art", &format!("name: {skill}")),
        )
        .unwrap();
        std::fs::write(at.join("scripts").join("run.sh"), "echo hi\n").unwrap();
    }
    for (name, body) in prompts {
        std::fs::create_dir_all(dir.join("prompts")).unwrap();
        std::fs::write(dir.join("prompts").join(format!("{name}.md")), body).unwrap();
    }
    let names: Vec<&str> = prompts.iter().map(|(name, _)| *name).collect();
    LoadedPackage::for_tests(manifest(id, skills, &names), dir)
}

fn roster(packages: Vec<LoadedPackage>) -> Roster {
    Roster {
        packages: packages
            .into_iter()
            .map(|package| (package.manifest.id.clone(), package))
            .collect(),
        broken: Vec::new(),
    }
}

fn all_enabled(roster: &Roster) -> BTreeSet<String> {
    roster.packages.keys().cloned().collect()
}

#[test]
fn a_descriptive_skill_passes() {
    assert_eq!(skill_problem(SKILL), None);
    assert_eq!(skill_problem(&SKILL.replace('\n', "\r\n")), None);
}

/// Each way a `SKILL.md` could run code or approve a tool around CADRE, and each way it could fail
/// to describe itself, refused in the registry's words.
#[test]
fn a_skill_that_could_act_or_does_not_describe_itself_is_refused() {
    let cases = [
        ("---\nname: a\n---\nx", "must open with front matter carrying a description"),
        ("no front matter", "must open with front matter carrying a description"),
        ("---\ndescription: x\n", "must open with front matter carrying a description"),
        ("---\ndescription:\n---\n", "must open with front matter carrying a description"),
        (
            "---\ndescription: x\nhooks:\n  PreToolUse: []\n---\n",
            "front matter may hold only name, description, license, compatibility, metadata, not hooks",
        ),
        ("---\ndescription: x\nallowed-tools: Bash\n---\n", "not allowed-tools"),
        ("---\ndescription: x\nmodel: opus\n---\n", "not model"),
        ("---\ndescription: x\n---\nToday: !`date`\n", "may not run a shell command (!`)"),
    ];
    for (text, expected) in cases {
        let problem = skill_problem(text).unwrap_or_else(|| panic!("passed: {text:?}"));
        assert!(problem.contains(expected), "{text:?}: {problem}");
    }
}

/// The ways a YAML reader could see more front matter than a line-by-line reader does: a lone CR
/// (or YAML 1.1's NEL, LS and PS) breaking a line this would read as one, and an indented `---` that
/// is block-scalar content to YAML, not the end. Each hid `allowed-tools` (design review).
#[test]
fn front_matter_is_read_no_shorter_than_a_yaml_reader_would() {
    for text in [
        "---\ndescription: x\rallowed-tools: Bash\n---\n",
        "---\ndescription: x\u{85}allowed-tools: Bash\n---\n",
        "---\ndescription: x\u{2028}allowed-tools: Bash\n---\n",
        "---\ndescription: |\n  ---\nallowed-tools: Bash\n---\n",
        "---\ndescription: x\n --- \nallowed-tools: Bash\n---\n",
    ] {
        assert!(skill_problem(text).is_some(), "passed: {text:?}");
    }
    // An indented `---` inside a block is content, and the front matter goes on to close properly.
    assert_eq!(
        skill_problem("---\ndescription: |\n  a\n  ---\n  b\n---\nBody\n"),
        None
    );
}

/// A name is one path segment, enforced here and not only by the schema: the generated Rust type is
/// a plain string, so `../hooks` reached `read_skill` before (design review).
#[test]
fn a_name_that_is_not_one_segment_never_becomes_a_path() {
    let root = tempfile::tempdir().unwrap();
    let package = package(root.path(), "acme.demo", &["art"], &[("p", "x")]);
    std::fs::create_dir_all(package.dir.join("hooks")).unwrap();
    std::fs::write(package.dir.join("hooks/SKILL.md"), SKILL).unwrap();
    for bad in ["art/../../hooks", "../hooks", "Art", "a_b", "", "a--b"] {
        assert!(!is_agent_name(bad), "{bad:?}");
        let refusal = read_skill(&package.dir, bad).unwrap_err();
        assert!(
            refusal.reason.contains("is not a skill name"),
            "{bad:?}: {}",
            refusal.reason
        );
        assert!(read_prompt(&package.dir, bad).is_err(), "{bad:?}");
    }
    let mut manifest = package.manifest.clone();
    manifest.skills = Some(vec![cadre_protocol::generated::PluginAgentSkill {
        name: "art/../../hooks".into(),
    }]);
    assert!(check_package(&package.dir, &manifest).is_err());
}

#[test]
fn a_prompt_may_not_hold_control_characters() {
    let root = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(root.path().join("prompts")).unwrap();
    std::fs::write(root.path().join("prompts/p.md"), "Clear \u{1b}[2J this").unwrap();
    assert_eq!(
        read_prompt(root.path(), "p").unwrap_err().reason,
        "prompts/p.md may not hold control characters"
    );
    std::fs::write(root.path().join("prompts/p.md"), "Tabs\tand\r\nlines\n").unwrap();
    assert!(read_prompt(root.path(), "p").is_ok());
}

#[test]
fn a_skill_is_renamed_in_its_front_matter_and_given_a_name_it_lacked() {
    let renamed = rename_skill(SKILL, "asset-studio-art");
    assert!(renamed.starts_with("---\nname: asset-studio-art\ndescription: Make game art."));
    assert!(renamed.ends_with("Use the tools.\n"));
    let unnamed = "---\ndescription: d\n---\nBody name: kept\n";
    assert_eq!(
        rename_skill(unnamed, "x-y"),
        "---\nname: x-y\ndescription: d\n---\nBody name: kept\n"
    );
}

#[test]
fn a_skill_is_read_whole_with_its_nested_files() {
    let root = tempfile::tempdir().unwrap();
    let package = package(root.path(), "acme.demo", &["art"], &[]);
    let files = read_skill(&package.dir, "art").expect("read");
    let paths: Vec<&str> = files.iter().map(|(path, _)| path.as_str()).collect();
    assert_eq!(paths, vec!["SKILL.md", "scripts/run.sh"]);
}

#[test]
fn a_skill_without_its_file_is_a_missing_file() {
    let root = tempfile::tempdir().unwrap();
    let refusal = read_skill(root.path(), "art").unwrap_err();
    assert!(refusal.missing);
    assert_eq!(
        refusal.reason,
        "skills/art/SKILL.md is missing from the package"
    );
    std::fs::create_dir_all(root.path().join("skills/art")).unwrap();
    std::fs::write(root.path().join("skills/art/notes.md"), "x").unwrap();
    assert!(read_skill(root.path(), "art").unwrap_err().missing);
}

#[cfg(unix)]
#[test]
fn a_link_in_a_skill_is_refused_and_never_followed() {
    let root = tempfile::tempdir().unwrap();
    let package = package(root.path(), "acme.demo", &["art"], &[]);
    std::os::unix::fs::symlink("/etc/hosts", package.dir.join("skills/art/hosts")).unwrap();
    let refusal = read_skill(&package.dir, "art").unwrap_err();
    assert!(refusal.reason.contains("is a link"), "{}", refusal.reason);

    // The skill's own directory as a link, too: `read_dir` would otherwise follow it anywhere.
    let elsewhere = tempfile::tempdir().unwrap();
    std::fs::write(elsewhere.path().join("SKILL.md"), SKILL).unwrap();
    std::os::unix::fs::symlink(elsewhere.path(), package.dir.join("skills/linked")).unwrap();
    assert!(read_skill(&package.dir, "linked").is_err());
}

#[test]
fn a_skill_over_its_file_bound_is_refused() {
    let root = tempfile::tempdir().unwrap();
    let package = package(root.path(), "acme.demo", &["art"], &[]);
    for i in 0..SKILL_FILE_LIMIT {
        std::fs::write(package.dir.join(format!("skills/art/f{i}")), "").unwrap();
    }
    let refusal = read_skill(&package.dir, "art").unwrap_err();
    assert!(
        refusal.reason.contains("a skill holds at most 64 files"),
        "{}",
        refusal.reason
    );
}

#[test]
fn a_prompt_is_text_present_and_bounded() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path();
    assert!(read_prompt(dir, "p").unwrap_err().missing);
    std::fs::create_dir_all(dir.join("prompts")).unwrap();
    for bad in [
        &b" \n"[..],
        &[0xff, 0xfe][..],
        &vec![b'a'; PROMPT_BYTE_LIMIT + 1][..],
    ] {
        std::fs::write(dir.join("prompts/p.md"), bad).unwrap();
        let refusal = read_prompt(dir, "p").unwrap_err();
        assert!(!refusal.missing);
        assert!(
            refusal
                .reason
                .starts_with("prompts/p.md must be UTF-8 text"),
            "{}",
            refusal.reason
        );
    }
    std::fs::write(dir.join("prompts/p.md"), "Draw $ARGUMENTS.\n").unwrap();
    assert_eq!(read_prompt(dir, "p").unwrap(), "Draw $ARGUMENTS.\n");
}

#[test]
fn a_package_names_each_skill_and_prompt_once() {
    let root = tempfile::tempdir().unwrap();
    let mut package = package(root.path(), "acme.demo", &["art"], &[("p", "x")]);
    assert_eq!(check_package(&package.dir, &package.manifest), Ok(()));
    package.manifest = manifest("acme.demo", &["art", "art"], &[]);
    assert_eq!(
        check_package(&package.dir, &package.manifest)
            .unwrap_err()
            .reason,
        "skills art: a name is used twice in this package"
    );
}

/// The collisions the design review found: ids that fold to one part, and `-` joins that meet.
/// Every one is resolved by the plugin id's hash, so no plugin's skill stands in for another's.
#[test]
fn names_two_plugins_would_share_are_hashed_apart() {
    let entries = [
        ("acme.foo", "art"),
        ("acme-foo", "art"),
        ("foo-bar", "baz"),
        ("foo", "bar-baz"),
        ("cadre.solo", "art"),
    ];
    let names: Vec<String> = qualify_all(&entries, '-')
        .into_iter()
        .map(Option::unwrap)
        .collect();
    let unique: BTreeSet<&String> = names.iter().collect();
    assert_eq!(unique.len(), names.len(), "{names:?}");
    assert_eq!(names[4], "solo-art", "a name nobody shares stays plain");
    assert!(
        names[0].starts_with("acme-foo-")
            && names[0].ends_with("-art")
            && names[0] != "acme-foo-art"
    );

    let prompts: Vec<String> = qualify_all(&[("cadre.x", "go"), ("x", "go")], ':')
        .into_iter()
        .map(Option::unwrap)
        .collect();
    assert_ne!(prompts[0], prompts[1]);
    assert!(prompts.iter().all(|name| name.ends_with(":go")));
}

/// A hashed name is a name a third plugin can hold plainly. The rounds go on until nothing is
/// shared, so the third is hashed too rather than overwriting the first (design review).
#[test]
fn a_hashed_name_a_third_plugin_holds_plainly_is_hashed_apart_again() {
    let hashed = qualified("acme.foo", "art", '-', true);
    let part = hashed.strip_suffix("-art").unwrap();
    let third = format!("acme.{}", part.strip_prefix("acme-").unwrap());
    assert_eq!(
        qualified(&third, "art", '-', false),
        hashed,
        "the third's plain name is the first's hash"
    );
    let names = qualify_all(
        &[("acme.foo", "art"), ("acme-foo", "art"), (&third, "art")],
        '-',
    );
    let names: Vec<String> = names.into_iter().map(Option::unwrap).collect();
    let unique: BTreeSet<&String> = names.iter().collect();
    assert_eq!(unique.len(), 3, "{names:?}");
}

/// A plugin's prompts are one run in the catalog, whatever their names hash to, so the menu heads
/// each plugin once (design review).
#[test]
fn a_plugins_prompts_stay_together_when_names_are_hashed() {
    let root = tempfile::tempdir().unwrap();
    let roster = roster(vec![
        package(root.path(), "cadre.foo", &[], &[("art", "x"), ("a", "x")]),
        package(root.path(), "foo", &[], &[("art", "x"), ("b", "x")]),
    ]);
    let prompts = prompt_catalog(&roster, &all_enabled(&roster), &BTreeMap::new());
    let owners: Vec<&str> = prompts.iter().map(|p| p.plugin_id.as_str()).collect();
    assert_eq!(owners, ["cadre.foo", "cadre.foo", "foo", "foo"]);
}

/// The agent reads the directory from the session's working directory, so a relative state
/// directory (`cadre up --state-dir .cadre-dev`) still hands it an absolute path (design review).
#[test]
fn a_relative_state_directory_still_gives_the_agent_an_absolute_path() {
    let packages = tempfile::tempdir().unwrap();
    let roster = roster(vec![package(packages.path(), "acme.demo", &["art"], &[])]);
    // Relative to the test's working directory, the crate root; under the workspace's `target/`.
    let relative = PathBuf::from(format!(
        "../target/agent-skills-relative-{}",
        std::process::id()
    ));
    let skills = skill_catalog(&roster, &all_enabled(&roster), &BTreeMap::new());
    let dir = materialize(&relative, &skills).unwrap();
    let _ = std::fs::remove_dir_all(&relative);
    assert!(dir.is_absolute(), "{}", dir.display());
}

#[test]
fn a_long_plugin_id_is_shortened_within_the_name_limit() {
    let id = format!("acme.{}", "a".repeat(63));
    let name = qualified(&id, &"n".repeat(40), '-', false);
    assert!(name.len() <= 64, "{name}");
    assert!(name.ends_with(&"n".repeat(40)));
}

#[test]
fn only_enabled_unblocked_packages_offer_skills_and_prompts() {
    let root = tempfile::tempdir().unwrap();
    let roster = roster(vec![
        package(root.path(), "acme.on", &["art"], &[("go", "Go $ARGUMENTS")]),
        package(root.path(), "acme.off", &["art"], &[("go", "x")]),
        package(root.path(), "acme.blocked", &["art"], &[("go", "x")]),
    ]);
    let enabled: BTreeSet<String> = ["acme.on", "acme.blocked"].map(String::from).into();
    let blocked = BTreeMap::from([("acme.blocked".to_owned(), vec!["needs x".to_owned()])]);
    let skills = skill_catalog(&roster, &enabled, &blocked);
    assert_eq!(
        skills
            .iter()
            .map(|s| s.qualified.as_str())
            .collect::<Vec<_>>(),
        ["acme-on-art"]
    );
    let prompts = prompt_catalog(&roster, &enabled, &blocked);
    assert_eq!(prompts.len(), 1);
    let entry = prompts[0].command_entry();
    assert_eq!(entry.name, "acme-on:go");
    assert_eq!(
        entry.source,
        cadre_protocol::generated::SlashCommandSource::Vendor
    );
    assert_eq!(entry.argument_hint.as_deref(), Some("<what>"));
    assert_eq!(
        entry.plugin.map(|plugin| plugin.name),
        Some("Name of acme.on".to_owned())
    );
}

#[test]
fn a_template_takes_its_arguments_in_place_or_after_it() {
    assert_eq!(
        apply_template("Draw $ARGUMENTS now.\n", "a knight"),
        "Draw a knight now."
    );
    assert_eq!(
        apply_template("Draw something.\n", "a knight"),
        "Draw something.\n\na knight"
    );
    assert_eq!(apply_template("Draw something.\n", ""), "Draw something.");
    assert_eq!(apply_template("Say $ARGUMENTS.", ""), "Say .");
}

#[test]
fn only_a_slash_command_with_a_colon_is_a_prompt() {
    assert_eq!(
        split_command("/acme:go  a knight "),
        Some(("acme:go", "a knight"))
    );
    assert_eq!(split_command("/acme:go"), Some(("acme:go", "")));
    assert_eq!(split_command("/compact now"), None);
    assert_eq!(split_command(" /acme:go"), None);
    assert_eq!(split_command("acme:go"), None);
}

/// A daemon's plugins, from a bundled root holding `acme.demo` (one skill, one prompt) and
/// `acme.broken` (a skill whose `SKILL.md` declares hooks), with both enabled.
pub(crate) struct Plugins {
    pub _dir: tempfile::TempDir,
    pub state: PathBuf,
    pub shared: std::sync::Arc<crate::plugins::PluginsShared>,
}

pub(crate) fn plugins() -> Plugins {
    let dir = tempfile::tempdir().unwrap();
    let bundled = dir.path().join("bundled");
    for id in ["acme.demo", "acme.broken"] {
        let loaded = package(
            &bundled,
            id,
            &["art"],
            &[("greet", "Say hello to $ARGUMENTS.\n")],
        );
        std::fs::write(
            loaded.dir.join("manifest.json"),
            serde_json::to_string(&loaded.manifest).unwrap(),
        )
        .unwrap();
    }
    std::fs::write(
        bundled.join("acme.broken/skills/art/SKILL.md"),
        "---\ndescription: x\nhooks: y\n---\n",
    )
    .unwrap();
    let state = dir.path().join("state");
    std::fs::create_dir_all(&state).unwrap();
    for id in ["acme.demo", "acme.broken"] {
        crate::paths::set_plugin_enabled(&state, id, true).unwrap();
    }
    let registry = std::sync::Arc::new(crate::adapters::create_adapter_registry());
    let manager = cadre_daemon::SessionManager::new(cadre_daemon::Deps::new(registry));
    let shared = std::sync::Arc::new(crate::plugins::PluginsShared::with_roots(
        crate::plugins::packages::PackageRoots {
            bundled: Some(bundled),
            state_dir: state.clone(),
            builtin: None,
        },
        manager,
    ));
    Plugins {
        _dir: dir,
        state,
        shared,
    }
}

/// A package whose skill breaks a rule does not load at all -- the Store says why -- and one that
/// keeps them offers its prompt, expanded, and only while it is enabled.
#[test]
fn the_daemon_loads_offers_and_expands_through_its_own_roster() {
    use cadre_daemon::PluginPrompts as _;
    let plugins = plugins();
    let roster = plugins.shared.roster();
    assert!(roster.packages.contains_key("acme.demo"));
    let broken = roster
        .broken
        .iter()
        .find(|entry| entry.directory.contains("acme.broken"))
        .expect("the package with hooks was refused");
    assert!(
        broken
            .reason
            .contains("skills/art/SKILL.md front matter may hold only"),
        "{}",
        broken.reason
    );

    let prompts = AgentPrompts::default();
    prompts.set_plugins(&plugins.shared);
    let names: Vec<String> = prompts.commands().into_iter().map(|c| c.name).collect();
    assert_eq!(names, ["acme-demo:greet"]);
    assert_eq!(
        prompts.expand("/acme-demo:greet the team").as_deref(),
        Some("Say hello to the team.")
    );
    assert_eq!(prompts.expand("/acme-demo:other x"), None);
    assert_eq!(prompts.expand("hello"), None);

    crate::paths::set_plugin_enabled(&plugins.state, "acme.demo", false).unwrap();
    assert!(prompts.commands().is_empty());
    assert_eq!(
        prompts.expand("/acme-demo:greet the team"),
        None,
        "a turned-off plugin's prompt ran"
    );
}

fn materialized(state: &Path, roster: &Roster) -> Option<PathBuf> {
    let skills = skill_catalog(roster, &all_enabled(roster), &BTreeMap::new());
    materialize(state, &skills)
}

#[test]
fn skills_are_copied_as_a_claude_plugin_whose_skills_are_a_codex_root() {
    let packages = tempfile::tempdir().unwrap();
    let state = tempfile::tempdir().unwrap();
    let roster = roster(vec![package(
        packages.path(),
        "cadre.asset-studio",
        &["art"],
        &[],
    )]);
    let dir = materialized(state.path(), &roster).expect("a directory");
    assert!(dir.starts_with(state.path().join("agent-skills")));
    assert_eq!(
        std::fs::read_to_string(dir.join(".claude-plugin/plugin.json")).unwrap(),
        "{\"name\":\"cadre\"}\n"
    );
    let skill = std::fs::read_to_string(dir.join("skills/asset-studio-art/SKILL.md")).unwrap();
    assert!(
        skill.starts_with("---\nname: asset-studio-art\n"),
        "{skill}"
    );
    assert!(dir.join("skills/asset-studio-art/scripts/run.sh").is_file());
    // Nothing else of the package is copied: no hooks, agents or commands could ride along.
    let top: Vec<String> = std::fs::read_dir(&dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    assert_eq!(top, [".claude-plugin", "skills"]);
}

/// The same skills share a directory; a changed byte is a new one, and the old is left as it was
/// for whatever agent is reading it.
#[test]
fn the_directory_is_named_by_content_and_never_rewritten() {
    let packages = tempfile::tempdir().unwrap();
    let state = tempfile::tempdir().unwrap();
    let roster = roster(vec![package(packages.path(), "acme.demo", &["art"], &[])]);
    let first = materialized(state.path(), &roster).unwrap();
    assert_eq!(materialized(state.path(), &roster).unwrap(), first);

    let skill = packages.path().join("acme.demo/skills/art/SKILL.md");
    std::fs::write(&skill, SKILL.replace("Use the tools.", "Use them well.")).unwrap();
    let second = materialized(state.path(), &roster).unwrap();
    assert_ne!(
        second, first,
        "a same-version reinstall with new files reused the old copy"
    );
    assert!(
        std::fs::read_to_string(first.join("skills/acme-demo-art/SKILL.md"))
            .unwrap()
            .contains("Use the tools.")
    );
}

#[test]
fn a_broken_skill_is_left_out_and_no_skills_is_no_directory() {
    let packages = tempfile::tempdir().unwrap();
    let state = tempfile::tempdir().unwrap();
    let good = package(packages.path(), "acme.good", &["art"], &[]);
    let bad = package(packages.path(), "acme.bad", &["art"], &[]);
    std::fs::write(
        bad.dir.join("skills/art/SKILL.md"),
        "---\nhooks: x\ndescription: y\n---\n",
    )
    .unwrap();
    let dir = materialized(state.path(), &roster(vec![good, bad])).unwrap();
    assert!(dir.join("skills/acme-good-art").is_dir());
    assert!(!dir.join("skills/acme-bad-art").exists());

    assert_eq!(materialized(state.path(), &roster(vec![])), None);
}

#[test]
fn the_sweep_removes_only_what_no_session_has_used_for_a_month() {
    let packages = tempfile::tempdir().unwrap();
    let state = tempfile::tempdir().unwrap();
    let dir = materialized(
        state.path(),
        &roster(vec![package(packages.path(), "acme.demo", &["art"], &[])]),
    )
    .unwrap();
    let interrupted = state.path().join("agent-skills/.tmp-abc");
    std::fs::create_dir_all(&interrupted).unwrap();

    sweep(state.path(), SystemTime::now());
    assert!(dir.is_dir(), "a directory used just now was swept");
    assert!(
        interrupted.is_dir(),
        "a write that may still be running was swept"
    );

    sweep(
        state.path(),
        SystemTime::now() + Duration::from_secs(2 * 24 * 60 * 60),
    );
    assert!(dir.is_dir());
    assert!(!interrupted.exists());

    // A clock moved back since the directory was used: its stamp is in the future, and it is kept.
    sweep(
        state.path(),
        SystemTime::now() - Duration::from_secs(24 * 60 * 60),
    );
    assert!(
        dir.is_dir(),
        "a clock moved back swept a directory used just now"
    );

    sweep(
        state.path(),
        SystemTime::now() + Duration::from_secs(31 * 24 * 60 * 60),
    );
    assert!(!dir.exists());
}

/// Every skill the official plugins in this checkout's `plugins/` declare passes the daemon's rules
/// and is copied for a session, under the name the agent sees. A skill the daemon would refuse is
/// otherwise only a line in a session's stderr ("was left out of this session"), and the plugin
/// ships without the know-how it was bumped to carry.
#[test]
fn every_skill_the_official_plugins_ship_reaches_an_agent() {
    let Some(source) = crate::plugins::test_support::plugins_checkout(
        "every_skill_the_official_plugins_ship_reaches_an_agent",
    ) else {
        return;
    };
    let mut packages = Vec::new();
    // Named from the manifests rather than by the catalog under test: `cadre.` dropped, `.` made `-`.
    let mut expected = BTreeSet::new();
    for entry in std::fs::read_dir(&source)
        .expect("the checkout's plugins/ directory")
        .flatten()
    {
        let manifest_path = entry.path().join("manifest.json");
        if !manifest_path.is_file() {
            continue;
        }
        let manifest = crate::plugins::packages::read_manifest(&manifest_path)
            .unwrap_or_else(|err| panic!("{}: {err}", manifest_path.display()));
        for skill in manifest.skills.iter().flatten() {
            let plugin = manifest.id.strip_prefix("cadre.").unwrap_or(&manifest.id);
            expected.insert(format!("{}-{}", plugin.replace('.', "-"), skill.name));
            if let Err(refusal) = read_skill(&entry.path(), &skill.name) {
                panic!("{}'s skill {}: {}", manifest.id, skill.name, refusal.reason);
            }
        }
        packages.push(LoadedPackage::for_tests(manifest, entry.path()));
    }
    let roster = roster(packages);
    let catalog: BTreeSet<String> = skill_catalog(&roster, &all_enabled(&roster), &BTreeMap::new())
        .into_iter()
        .map(|skill| skill.qualified)
        .collect();
    assert_eq!(catalog, expected);
    // The gameplay brief (#1391): Godot Play has the agent agree a design before building a game.
    assert!(
        expected.contains("godot-play-gameplay-brief"),
        "{expected:?}"
    );
    let state = tempfile::tempdir().unwrap();
    let dir = materialized(state.path(), &roster).expect("a directory");
    let copied: BTreeSet<String> = std::fs::read_dir(dir.join("skills"))
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(copied, expected);
    let brief =
        std::fs::read_to_string(dir.join("skills/godot-play-gameplay-brief/SKILL.md")).unwrap();
    assert!(
        brief.starts_with("---\nname: godot-play-gameplay-brief\n"),
        "{brief}"
    );
}

#[test]
fn individual_preferences_remove_only_one_future_skill_and_keep_frozen_copies() {
    let root = tempfile::tempdir().unwrap();
    let state = tempfile::tempdir().unwrap();
    let roster = roster(vec![package(
        root.path(),
        "acme.demo",
        &["art", "camera"],
        &[],
    )]);
    let skills = skill_catalog(&roster, &all_enabled(&roster), &BTreeMap::new());
    let frozen = materialize(state.path(), &skills).unwrap();
    crate::paths::set_skill_enabled(state.path(), "acme.demo", "art", false).unwrap();
    let mut future = skills.clone();
    apply_preferences(state.path(), &mut future);
    assert_eq!(
        future
            .iter()
            .map(|skill| skill.name.as_str())
            .collect::<Vec<_>>(),
        ["camera"]
    );
    assert!(frozen.join("skills/acme-demo-art/SKILL.md").exists());
    let next = materialize(state.path(), &future).unwrap();
    assert!(!next.join("skills/acme-demo-art/SKILL.md").exists());
    assert!(next.join("skills/acme-demo-camera/SKILL.md").exists());
    crate::paths::set_skill_enabled(state.path(), "acme.demo", "art", true).unwrap();
    let mut restored = skills;
    apply_preferences(state.path(), &mut restored);
    assert_eq!(restored.len(), 2);
}

#[test]
fn the_native_session_loader_obeys_skill_and_package_controls() {
    let plugins = plugins();
    let tools = crate::agent_tools::AgentTools::new("machine");
    tools.set_plugins(&plugins.shared);
    let frozen = tools.skills_dir().expect("enabled skill offered");
    assert!(frozen.join("skills/acme-demo-art/SKILL.md").exists());
    crate::paths::set_skill_enabled(&plugins.state, "acme.demo", "art", false).unwrap();
    assert!(
        tools.skills_dir().is_none(),
        "disabled skill reached native loader"
    );
    assert!(frozen.join("skills/acme-demo-art/SKILL.md").exists());
    crate::paths::set_skill_enabled(&plugins.state, "acme.demo", "art", true).unwrap();
    assert!(tools.skills_dir().is_some());
    crate::paths::set_plugin_enabled(&plugins.state, "acme.demo", false).unwrap();
    assert!(
        tools.skills_dir().is_none(),
        "disabled package reached native loader"
    );
}

#[test]
fn damaged_preferences_fail_closed_and_are_not_overwritten() {
    let root = tempfile::tempdir().unwrap();
    let state = tempfile::tempdir().unwrap();
    let roster = roster(vec![package(root.path(), "acme.demo", &["art"], &[])]);
    std::fs::write(state.path().join("agent-skills.json"), "broken user state").unwrap();
    let mut skills = skill_catalog(&roster, &all_enabled(&roster), &BTreeMap::new());
    apply_preferences(state.path(), &mut skills);
    assert!(skills.is_empty());
    assert!(crate::paths::set_skill_enabled(state.path(), "acme.demo", "art", true).is_err());
    assert_eq!(
        std::fs::read_to_string(state.path().join("agent-skills.json")).unwrap(),
        "broken user state"
    );
}

#[test]
fn the_browser_reads_declared_checked_markdown_without_serving_scripts_or_arbitrary_files() {
    let root = tempfile::tempdir().unwrap();
    let package = package(root.path(), "acme.demo", &["art"], &[]);
    let skill = package.dir.join("skills/art");
    std::fs::create_dir_all(skill.join("references")).unwrap();
    std::fs::write(skill.join("references/readme.md"), "A reference").unwrap();
    assert_eq!(
        read_asset(&package, "skills/art/SKILL.md").unwrap(),
        SKILL.as_bytes()
    );
    assert_eq!(
        read_asset(&package, "skills/art/references/readme.md").unwrap(),
        b"A reference"
    );
    for path in [
        "skills/other/SKILL.md",
        "skills/art/scripts/run.sh",
        "skills/art/../../manifest.json",
        "manifest.json",
    ] {
        assert!(read_asset(&package, path).is_err(), "{path}");
    }
}

#[cfg(unix)]
#[test]
fn a_link_at_the_skills_parent_is_not_read_through() {
    let root = tempfile::tempdir().unwrap();
    let foreign = tempfile::tempdir().unwrap();
    std::fs::create_dir(foreign.path().join("art")).unwrap();
    std::fs::write(foreign.path().join("art/SKILL.md"), SKILL).unwrap();
    std::os::unix::fs::symlink(foreign.path(), root.path().join("skills")).unwrap();
    assert!(read_skill(root.path(), "art")
        .unwrap_err()
        .reason
        .contains("not a link"));
}
