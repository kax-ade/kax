//! Local native-provider account management. Relay accounts use `cadre accounts` instead.

use std::io;
#[cfg(windows)]
use std::os::windows::process::CommandExt as _;
use std::path::Path;

use cadre_protocol::generated::Vendor;
use cadred::provider_accounts::ProviderAccounts;

use crate::cli::{ProviderAccountsArgs, ProviderAccountsVerb};

pub fn run(args: &ProviderAccountsArgs) -> u8 {
    let state_dir = args
        .state_dir
        .clone()
        .unwrap_or_else(cadred::paths::default_config_dir);
    let store = ProviderAccounts::new(&state_dir);
    match execute(&store, &state_dir, &args.verb) {
        Ok(()) => 0,
        Err(err) => {
            eprintln!("error: {err}");
            1
        }
    }
}

fn vendor(value: &str) -> Vendor {
    if value == "claude" {
        Vendor::Claude
    } else {
        Vendor::Codex
    }
}

fn execute(
    store: &ProviderAccounts,
    state_dir: &Path,
    verb: &ProviderAccountsVerb,
) -> io::Result<()> {
    match verb {
        ProviderAccountsVerb::Create {
            vendor: name,
            name: label,
        } => {
            let account = store.create(vendor(name), label)?;
            println!("{}", account.id);
        }
        ProviderAccountsVerb::List { json } => {
            let index = store.list()?;
            if *json {
                println!("{}", serde_json::to_string(&index)?);
            } else {
                for account in &index.accounts {
                    let name = cadre_protocol::binding::vendor_wire_name(account.vendor);
                    let selected = index.selected.get(name).is_some_and(|id| id == &account.id);
                    println!(
                        "{} {} {}{}{}{}{}",
                        name,
                        account.id,
                        account.name,
                        if selected {
                            " [selected for new chats]"
                        } else {
                            ""
                        },
                        if account.retired { " [retired]" } else { "" },
                        if account.sealed {
                            " [pinned to sessions]"
                        } else {
                            ""
                        },
                        if account.login_pending {
                            " [interrupted login; retire and replace]"
                        } else {
                            ""
                        }
                    );
                }
            }
        }
        ProviderAccountsVerb::Select { vendor: name, id } => {
            store.select(vendor(name), (id != "ambient").then_some(id.as_str()))?;
            println!(
                "Selected for future new CLI-auth chats. Existing sessions keep their account."
            );
        }
        ProviderAccountsVerb::Retire { vendor: name, id } => {
            store.retire(vendor(name), id)?;
            println!("Retired from future selection. Existing sessions, credentials and history are retained.");
        }
        ProviderAccountsVerb::Login { vendor: name, id } => {
            let provider = vendor(name);
            // Same machine executable choice as the daemon, without changing process credentials.
            cadred::executables::apply(state_dir);
            let deps = cadre_adapter::path_search::PathSearchDeps::host();
            let (executable, path_dirs) = match provider {
                Vendor::Claude => (
                    cadre_adapter::claude::executable::resolve_claude_executable(
                        &deps,
                        cadre_adapter::path_search::SpawnVia::StdProcess,
                    )
                    .map_err(io::Error::other)?,
                    Vec::new(),
                ),
                _ => {
                    let command =
                        cadre_adapter::codex::executable::resolve_codex_app_server_command(&deps)
                            .map_err(io::Error::other)?;
                    (command.command, command.path_dirs)
                }
            };
            store.login(provider, id, |home| {
                let mut command = login_command(
                    provider,
                    &executable,
                    home,
                    std::env::vars().collect(),
                    &path_dirs,
                    deps.platform,
                )?;
                let status = command.status()?;
                if status.success() {
                    Ok(())
                } else {
                    Err(io::Error::other(
                        "vendor login did not complete successfully",
                    ))
                }
            })?;
        }
    }
    Ok(())
}

/// Construct the vendor command from an explicit environment so isolation is testable without
/// touching this process's actual credentials or changing the user's vendor configuration.
fn login_command(
    provider: Vendor,
    executable: impl AsRef<std::ffi::OsStr>,
    home: &Path,
    inherited: std::collections::BTreeMap<String, String>,
    path_dirs: &[String],
    platform: cadre_adapter::path_search::Platform,
) -> io::Result<std::process::Command> {
    let mut command = cadre_process::command(executable);
    let mut env = cadre_adapter::provider_auth::without_auth(provider, inherited);
    let home_key = if provider == Vendor::Claude {
        "CLAUDE_CONFIG_DIR"
    } else {
        "CODEX_HOME"
    };
    let home_value = home
        .to_str()
        .ok_or_else(|| io::Error::other("provider account home is not valid Unicode"))?;
    env.insert(home_key.into(), home_value.to_owned());
    if provider == Vendor::Codex {
        env = cadre_adapter::codex::executable::codex_app_server_env(
            path_dirs,
            &env,
            platform,
            &Default::default(),
        )
        .unwrap_or(env);
    }
    command.current_dir(home).env_clear().envs(env);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    if provider == Vendor::Claude {
        command.args(["--setting-sources", "", "auth", "login"]);
    } else {
        command.args(["-c", "cli_auth_credentials_store=\"file\"", "login"]);
    }
    Ok(command)
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser as _;

    #[test]
    fn native_accounts_parse_and_create_select_list_without_relay_accounts() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("state");
        let store = ProviderAccounts::new(&state);
        let parse = |args: &[&str]| {
            let parsed = crate::cli::Cli::try_parse_from(
                std::iter::once("cadre").chain(args.iter().copied()),
            )
            .unwrap();
            let crate::cli::Command::ProviderAccounts(args) = parsed.command else {
                panic!("wrong command")
            };
            args.verb
        };
        execute(
            &store,
            &state,
            &parse(&["provider-accounts", "create", "claude", "Work"]),
        )
        .unwrap();
        let index = store.list().unwrap();
        let id = &index.accounts[0].id;
        execute(
            &store,
            &state,
            &parse(&["provider-accounts", "select", "claude", id]),
        )
        .unwrap();
        execute(
            &store,
            &state,
            &parse(&["provider-accounts", "list", "--json"]),
        )
        .unwrap();
        assert_eq!(store.list().unwrap().selected.get("claude"), Some(id));
        execute(
            &store,
            &state,
            &parse(&["provider-accounts", "select", "claude", "ambient"]),
        )
        .unwrap();
        assert!(store.list().unwrap().selected.is_empty());
        assert!(crate::cli::Cli::try_parse_from([
            "cadre",
            "provider-accounts",
            "create",
            "openai",
            "bad"
        ])
        .is_err());
    }

    #[cfg(unix)]
    #[test]
    fn vendor_login_process_uses_the_isolated_home_and_scrubs_inherited_auth() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = tempfile::tempdir().unwrap();
        let fake = dir.path().join("fake-vendor");
        std::fs::write(
            &fake,
            "#!/bin/sh\n/usr/bin/env\nprintf 'arg:<%s>\\n' \"$@\"\n",
        )
        .unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o700)).unwrap();
        for (vendor, secret_key, home_key, expected) in [
            (
                Vendor::Claude,
                "ANTHROPIC_AUTH_TOKEN",
                "CLAUDE_CONFIG_DIR",
                "arg:<--setting-sources>\narg:<>\narg:<auth>\narg:<login>",
            ),
            (
                Vendor::Codex,
                "OPENAI_API_KEY",
                "CODEX_HOME",
                "arg:<-c>\narg:<cli_auth_credentials_store=\"file\">\narg:<login>",
            ),
        ] {
            let inherited = [
                (secret_key.into(), "synthetic-secret".into()),
                (home_key.into(), "/old-home".into()),
                ("PATH".into(), "/usr/bin:/bin".into()),
            ]
            .into();
            let output = login_command(
                vendor,
                &fake,
                dir.path(),
                inherited,
                &[],
                cadre_adapter::path_search::PathSearchDeps::host().platform,
            )
            .unwrap()
            .output()
            .unwrap();
            assert!(output.status.success());
            let text = String::from_utf8(output.stdout).unwrap();
            assert!(
                !text.contains("synthetic-secret") && !text.contains("/old-home"),
                "{text}"
            );
            assert!(
                text.contains(&format!("{home_key}={}", dir.path().display())),
                "{text}"
            );
            assert!(text.contains(expected), "{text}");
        }
    }
}
