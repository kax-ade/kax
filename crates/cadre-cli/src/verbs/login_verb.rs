//! `cadre login` — both forms — and `cadre pair`, which is retired and still answered.
//!
//! `cli.ts:606-639` parses these and `cli.ts:1100-1137` runs them. Two verbs, four outcomes: sign a
//! human in through the device flow, enrol this machine with an auth key, and two refusals that
//! exist purely to hand the reader the command that works.
//!
//! # Why `--key` refuses when no human is signed in here
//!
//! The relay grants workspace membership to whoever redeems the key (#51), so redeeming it
//! anonymously is a silent downgrade: the machine joins, the person does not, and because the key
//! is single-use by default there is no second attempt. Refusing is **recoverable** — the key is
//! still live — and a spent key is not, so the order is enforced rather than documented.
//! `--machine-only` is the escape for a headless box nobody signs in on.

use std::sync::Arc;

use super::pair::{
    confirm_trusted_relay_consent, run_device_login, run_enroll_machine, DeviceLoginOptions,
    EnrollMachineOptions, TRUSTED_CONSENT_REQUIRED_ERROR,
};
use super::spawn_verb::{report_error, usage_refusal};
use crate::cli::LoginArgs;

/// What `cadre login <relay-url> <code>` gets instead of a 404.
///
/// User invite codes were retired with `POST /enroll/user`; `POST /invites` answers 410 for the
/// `user` kind, so nothing on the relay can consume a code any more.
const RETIRED_LOGIN_CODE: &str =
    "cadre login <relay-url> <code> is retired: user invite codes were replaced by the device flow.
  sign in as a human:  cadre login <relay-url>
  enrol this machine:  cadre login <relay-url> --key <auth-key> [--name <machine-name>]
The device flow opens the page the relay nominates; approve the code shown there and this
machine is signed in. Enrolling a machine instead needs an auth key minted for its workspace.";

/// `cadre pair`, retired but still recognised.
///
/// U3 replaced machine pairing codes with workspace auth keys: `POST /invites` answers 410, and
/// `POST /enroll/machine` now takes an `authKey`, so the body this verb used to send comes back
/// 400. Deleting it would turn that into `unknown command: pair`, which names no replacement — the
/// reason to keep it is to hand the reader the command that works instead of a round trip that
/// cannot succeed.
const PAIR_RETIRED: &str =
    "cadre pair is retired: pairing codes were replaced by workspace auth keys.
  enrol this machine:  cadre login <relay-url> --key <auth-key> [--name <machine-name>]
  sign in as a human:  cadre login <relay-url>
An auth key is minted per workspace by someone who can manage it; ask for one for the
workspace this machine should belong to.";

const KEY_USAGE: &str =
    "usage: cadre login <relay-url> --key <auth-key> [--name <machine-name>] [--machine-only | --account <account-id>]";
const DEVICE_USAGE: &str = "usage: cadre login <relay-url> [--name <display-name>]";
const MACHINE_ONLY_MISPLACED: &str =
    "--machine-only only applies to `cadre login <relay-url> --key <auth-key>`";
/// `--account` on the device flow, which *creates or re-enters* an account rather than acting as
/// one that exists -- so there is nothing for it to select.
const ACCOUNT_MISPLACED: &str =
    "--account only applies to `cadre login <relay-url> --key <auth-key>`; signing in picks the account in the browser";
/// `--account` with `--machine-only`: one says "enrol as this account", the other "as no account".
const ACCOUNT_AND_MACHINE_ONLY: &str =
    "--account and --machine-only contradict each other: --machine-only enrols the machine without any account";

/// Two spellings of the same relay. A trailing slash is the one difference worth absorbing.
fn same_relay(a: &str, b: &str) -> bool {
    a.strip_suffix('/').unwrap_or(a) == b.strip_suffix('/').unwrap_or(b)
}

/// `notSignedInToEnroll` — the refusal, and the three lines that make it actionable.
fn not_signed_in_to_enroll(relay_url: &str, signed_in_to: Option<&str>) -> String {
    let first = match signed_in_to {
        None => "error: no human is signed in on this machine, so enrolling would add the machine to the workspace and not you".to_string(),
        Some(other) => format!("error: this machine is signed in to {other}, not to {relay_url}, so enrolling would add the machine to the workspace and not you"),
    };
    format!(
        "{first}\n  sign in first:  cadre login {relay_url}\n  then re-run this command - the key has not been spent\n  enrolling a headless machine nobody signs in on? add --machine-only"
    )
}

/// `os.hostname()`, which Rust's standard library does not have.
///
/// Three lookups, cheapest first, mirroring what `gethostname(2)` would answer on each platform:
/// Windows always sets `COMPUTERNAME`; Linux exposes the value as a file; everything else — macOS
/// in particular, where the answer is the `.local` name and no file carries it — gets one
/// `hostname` process, which is the same trade [`crate::autostart::RealHost`] already makes for
/// `id -u`. A machine that answers none of the three enrols as `localhost`, which is what
/// `gethostname` returns on a box with no name configured.
///
/// This is the one place in the port with no TypeScript to copy, so it is a **judgement**: the
/// value ends up as the machine's display name on the relay, and only the last fallback could
/// differ from what Node would have said.
/// What `--name` defaults to: the operator's configured machine name, or this box's hostname.
///
/// Enrolment and `machine.name.write` therefore agree about what "the default" is, which is the
/// property that makes the setting worth having -- a box named once is named for every workspace it
/// later joins, rather than only for the ones enrolled after somebody remembered `--name`.
///
/// The relay reads the enrolled value as the machine's *default* rather than as an override, so a
/// `--name` given explicitly here is still followed by a later change to the setting. See
/// `services/api/migrations/00011_machine_name_override.sql`.
#[must_use]
pub fn default_machine_name() -> String {
    cadred::paths::read_machine_name(&cadred::paths::default_config_dir()).unwrap_or_else(hostname)
}

#[must_use]
pub fn hostname() -> String {
    cadred::machine_name::hostname_fallback()
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LoginCommand {
    /// `cadre login <relay-url> --key <auth-key>`.
    Key {
        url: String,
        auth_key: String,
        name: String,
        machine_only: bool,
        /// `--account`: which account on `url` enrols. `None` is the one account there, if one.
        account: Option<String>,
        /// `--trust-relay`: explicit consent for enrolling into a trusted-relay workspace (#981).
        trust_relay: bool,
    },
    /// `cadre login <relay-url>`.
    Device { url: String, name: String },
}

/// `cli.ts:618-639`.
///
/// `host_name` is a parameter rather than a call so a test can pin the default without depending on
/// the machine it runs on.
///
/// # Errors
///
/// The two usage lines, the misplaced-`--machine-only` refusal, and [`RETIRED_LOGIN_CODE`].
pub fn parse_login_args(args: &LoginArgs, host_name: &str) -> Result<LoginCommand, String> {
    // `const [url, code] = positionals`, then `if (!url)` / `if (code)` — the **falsy** tests, so
    // an explicitly empty positional reads as absent in both implementations.
    let url = args
        .positionals
        .first()
        .map(String::as_str)
        .unwrap_or_default();
    let code = args
        .positionals
        .get(1)
        .map(String::as_str)
        .unwrap_or_default();
    let name = || args.name.clone().unwrap_or_else(|| host_name.to_string());

    // `values.key !== undefined`, so `--key ""` takes this branch and sends an empty key rather
    // than falling through to the device flow.
    if let Some(auth_key) = args.key.as_deref() {
        if url.is_empty() || !code.is_empty() {
            return Err(KEY_USAGE.to_string());
        }
        if args.machine_only && args.account.is_some() {
            return Err(ACCOUNT_AND_MACHINE_ONLY.to_string());
        }
        return Ok(LoginCommand::Key {
            url: url.to_string(),
            auth_key: auth_key.to_string(),
            name: name(),
            machine_only: args.machine_only,
            account: args.account.clone(),
            trust_relay: args.trust_relay,
        });
    }
    if args.machine_only {
        return Err(MACHINE_ONLY_MISPLACED.to_string());
    }
    if args.account.is_some() {
        return Err(ACCOUNT_MISPLACED.to_string());
    }
    if url.is_empty() {
        return Err(DEVICE_USAGE.to_string());
    }
    // Retired, but still recognised, for the reason `pair` is: user invite codes went with
    // `POST /enroll/user`, which the relay no longer serves, so the only thing this form could
    // still do is 404.
    if !code.is_empty() {
        return Err(RETIRED_LOGIN_CODE.to_string());
    }
    Ok(LoginCommand::Device {
        url: url.to_string(),
        name: name(),
    })
}

/// `cadre pair` — the refusal, and nothing else. No argument is parsed, exactly as
/// `cli.ts:606-617` parses none.
pub fn run_pair() -> u8 {
    usage_refusal(PAIR_RETIRED)
}

pub async fn run_login(args: &LoginArgs) -> u8 {
    let parsed = match parse_login_args(args, &default_machine_name()) {
        Ok(parsed) => parsed,
        Err(message) => return usage_refusal(&message),
    };
    match parsed {
        LoginCommand::Key {
            url,
            auth_key,
            name,
            machine_only,
            account,
            trust_relay,
        } => {
            run_login_key(
                &url,
                &auth_key,
                &name,
                machine_only,
                account.as_deref(),
                trust_relay,
            )
            .await
        }
        LoginCommand::Device { url, name } => run_login_device(&url, &name).await,
    }
}

async fn run_login_key(
    url: &str,
    auth_key: &str,
    name: &str,
    machine_only: bool,
    account: Option<&str>,
    trust_relay: bool,
) -> u8 {
    let config_dir = cadred::paths::default_config_dir();
    // A named account answers "who enrols" outright -- and is held to the relay being enrolled
    // into, since an account is bound to exactly one. Everything after `user` is unchanged, so a
    // named account takes exactly the path the one account on the relay would have taken.
    if let Some(account) = account {
        let user = match cadred::paths::resolve_named_account(&config_dir, Some(account), Some(url))
        {
            Ok(user) => user,
            Err(refusal) => {
                eprintln!("{refusal}");
                return 1;
            }
        };
        return enrol_with_key(
            url,
            auth_key,
            name,
            false,
            Some(user),
            config_dir,
            trust_relay,
        )
        .await;
    }
    // Any account on the relay being enrolled into, not "the one identity this machine had".
    // `read_user_config` could only ever answer about one relay, so enrolling into a second relay
    // you were signed in to still refused; with `accounts/` the question is answerable.
    cadred::paths::migrate_user_config(&config_dir);
    // Signed-in records only. A signed-out one keeps its key on disk to decrypt archives
    // (#203 SF), and its refresh token was what sign-out revoked -- not that key -- so selecting it
    // here would enrol the machine as an account the user had signed out of. (Raised by an
    // independent review.)
    let accounts: Vec<cadred::paths::Account> = cadred::paths::read_accounts(&config_dir)
        .into_iter()
        .filter(cadred::paths::Account::is_signed_in)
        .collect();
    let on_this_relay: Vec<&cadred::paths::Account> = accounts
        .iter()
        .filter(|account| same_relay(&account.relay_url, url))
        .collect();
    // Several accounts on the relay being enrolled into: refuse rather than take the first by id.
    // Enrolment spends an auth key and stamps the binding, so guessing here would put the machine
    // in a workspace as an identity the operator did not choose — and `--machine-only` is the
    // documented way to enrol without naming one.
    if on_this_relay.len() > 1 && !machine_only {
        eprintln!(
            "{}",
            cadred::paths::AccountRefusal::AmbiguousRelay {
                relay_url: url.to_string(),
                account_ids: on_this_relay.iter().map(|a| a.account_id.clone()).collect(),
            }
        );
        return 1;
    }
    let user = on_this_relay.first().map(|account| (*account).clone());
    let signed_in_here = user.is_some();
    if !signed_in_here && !machine_only {
        // The refusal names *a* relay this machine is signed in to, as it always did. With several
        // it names the first by account id, which is stable rather than arbitrary.
        eprintln!(
            "{}",
            not_signed_in_to_enroll(
                url,
                accounts.first().map(|account| account.relay_url.as_str())
            )
        );
        return 1;
    }
    enrol_with_key(
        url,
        auth_key,
        name,
        machine_only,
        user,
        config_dir,
        trust_relay,
    )
    .await
}

/// The enrolment half of `cadre login --key`, once the enrolling account (or none, for
/// `--machine-only`) is decided.
async fn enrol_with_key(
    url: &str,
    auth_key: &str,
    name: &str,
    machine_only: bool,
    user: Option<cadred::paths::Account>,
    config_dir: std::path::PathBuf,
    trust_relay: bool,
) -> u8 {
    let signed_in_here = user.is_some();

    let http: Arc<dyn cadre_archive::HttpTransport> =
        Arc::new(cadred::http::DaemonHttpTransport::default());
    // Which account the binding records as its owner. Empty for `--machine-only` even when somebody
    // *is* signed in on this relay: the flag says "enrol the machine, not me", and stamping the
    // account would contradict the `user_token` that is withheld on the same condition.
    let account_id = if machine_only {
        String::new()
    } else {
        user.as_ref()
            .map(|user| user.account_id.clone())
            .unwrap_or_default()
    };
    let user_token = if signed_in_here && !machine_only {
        // `signedInHere` implies a user, which is how the TypeScript reads `user.publicKey` here
        // without a null check.
        let Some(user) = user else {
            return report_error("the account disappeared mid-login");
        };
        // `parsed.url.replace(/\/$/, "")` — the enrolment call strips the slash itself, but the
        // authentication that precedes it is given the stripped URL explicitly.
        match super::account_auth::authenticate_account(
            &user,
            url.strip_suffix('/').unwrap_or(url),
            http.clone(),
        )
        .await
        {
            Ok(token) => Some(token),
            Err(err) if err.names_the_account() => {
                eprintln!("{err}");
                return 1;
            }
            Err(err) => return report_error(&err.to_string()),
        }
    } else {
        None
    };

    let first_attempt = run_enroll_machine(&EnrollMachineOptions {
        relay_url: url.to_string(),
        auth_key: auth_key.to_string(),
        name: name.to_string(),
        config_dir: config_dir.clone(),
        user_token: user_token.clone(),
        account_id: account_id.clone(),
        // `cadre login --key` takes no `--workspace`: the key names one, and this verb never asks
        // the relay which. So the one-machine invariant is checked *after* the redemption here --
        // see `run_enroll_machine`, and `orphaned_machine_id` for what that costs.
        workspace_id: None,
        require_private: !trust_relay,
        http: http.clone(),
    })
    .await;
    let enrolled = match first_attempt {
        Err(err) if err.starts_with(TRUSTED_CONSENT_REQUIRED_ERROR) => {
            let label = err
                .strip_prefix(TRUSTED_CONSENT_REQUIRED_ERROR)
                .and_then(|s| s.strip_prefix(": "))
                .unwrap_or("this workspace");
            match confirm_trusted_relay_consent(label, trust_relay, true) {
                Ok(()) => {
                    run_enroll_machine(&EnrollMachineOptions {
                        relay_url: url.to_string(),
                        auth_key: auth_key.to_string(),
                        name: name.to_string(),
                        config_dir,
                        user_token,
                        account_id,
                        workspace_id: None,
                        require_private: false,
                        http,
                    })
                    .await
                }
                Err(consent_err) => Err(consent_err),
            }
        }
        other => other,
    };
    match enrolled {
        Ok(enrolled) if !enrolled.binding_written => {
            // Already enrolled for this `(relay, workspace, account)`. A success, and the sentence
            // says which machine it is rather than implying a new one was made.
            println!(
                "this machine is already {} in workspace {}; nothing was written",
                enrolled.machine_id, enrolled.workspace_id
            );
            if let Some(orphan) = &enrolled.orphaned_machine_id {
                println!(
                    "the key created a second machine row ({orphan}) that this daemon will not \
                     carry; remove it on the relay"
                );
            }
            0
        }
        Ok(enrolled) => {
            println!(
                "paired as machine {} in workspace {}; config written to {}",
                enrolled.machine_id,
                enrolled.workspace_id,
                enrolled.config_path.display()
            );
            println!(
                "{}",
                match enrolled.membership {
                    None => "the machine joined the workspace; you did not - nobody is signed in here, so `cadre ps` will stay empty until someone is".to_string(),
                    Some(membership) => format!(
                        "you are a member of workspace {} as {}; `cadre ps` should now show this machine",
                        enrolled.workspace_id, membership.role
                    ),
                }
            );
            0
        }
        Err(message) => report_error(&message),
    }
}

async fn run_login_device(url: &str, name: &str) -> u8 {
    let config_dir = cadred::paths::default_config_dir();
    let http: Arc<dyn cadre_archive::HttpTransport> =
        Arc::new(cadred::http::DaemonHttpTransport::default());
    let result = run_device_login(&DeviceLoginOptions {
        display_name: Some(name.to_string()),
        ..DeviceLoginOptions::new(url, config_dir, http)
    })
    .await;
    match result {
        Ok(login) => {
            println!(
                "logged in as user {}; config written to {}",
                login.user_id,
                login.config_path.display()
            );
            0
        }
        Err(message) => report_error(&message),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn login_args(positionals: &[&str]) -> LoginArgs {
        LoginArgs {
            positionals: positionals.iter().map(|s| (*s).to_string()).collect(),
            name: None,
            key: None,
            machine_only: false,
            account: None,
            trust_relay: false,
        }
    }

    /// `cli.test.ts`: "parses login for the device flow and defaults the display name".
    #[test]
    fn a_bare_login_is_the_device_flow_named_after_this_machine() {
        assert_eq!(
            parse_login_args(&login_args(&["http://relay.test"]), "dev-box").expect("device"),
            LoginCommand::Device {
                url: "http://relay.test".into(),
                name: "dev-box".into()
            }
        );
        let named = LoginArgs {
            name: Some("Yihao".into()),
            ..login_args(&["http://relay.test"])
        };
        assert_eq!(
            parse_login_args(&named, "dev-box").expect("named"),
            LoginCommand::Device {
                url: "http://relay.test".into(),
                name: "Yihao".into()
            }
        );
    }

    /// `cli.test.ts`: "parses login --key as a machine enrollment".
    #[test]
    fn a_key_login_is_a_machine_enrollment_named_after_this_machine() {
        let args = LoginArgs {
            key: Some("K1".into()),
            ..login_args(&["http://relay.test"])
        };
        assert_eq!(
            parse_login_args(&args, "dev-box").expect("key"),
            LoginCommand::Key {
                url: "http://relay.test".into(),
                auth_key: "K1".into(),
                name: "dev-box".into(),
                machine_only: false,
                account: None,
                trust_relay: false,
            }
        );
        let headless = LoginArgs {
            machine_only: true,
            ..args
        };
        assert!(matches!(
            parse_login_args(&headless, "dev-box").expect("machine-only"),
            LoginCommand::Key {
                machine_only: true,
                ..
            }
        ));
    }

    #[test]
    fn a_key_login_with_no_relay_or_a_stray_positional_gets_its_own_usage_line() {
        let no_url = LoginArgs {
            key: Some("K1".into()),
            ..login_args(&[])
        };
        assert_eq!(
            parse_login_args(&no_url, "dev-box").expect_err("no url"),
            KEY_USAGE
        );
        let with_code = LoginArgs {
            key: Some("K1".into()),
            ..login_args(&["http://relay.test", "CODE"])
        };
        assert_eq!(
            parse_login_args(&with_code, "dev-box").expect_err("code"),
            KEY_USAGE
        );
        assert_eq!(
            KEY_USAGE,
            "usage: cadre login <relay-url> --key <auth-key> [--name <machine-name>] [--machine-only | --account <account-id>]"
        );
    }

    /// `--account` (#203) selects which existing account enrols with a key. The device flow has no
    /// existing account to select, and `--machine-only` enrols as none, so both are refused.
    #[test]
    fn account_applies_only_to_a_key_login_and_never_beside_machine_only() {
        let device = LoginArgs {
            account: Some("acc".into()),
            ..login_args(&["http://relay.test"])
        };
        assert_eq!(
            parse_login_args(&device, "dev-box").expect_err("device"),
            ACCOUNT_MISPLACED
        );
        let both = LoginArgs {
            key: Some("K1".into()),
            machine_only: true,
            account: Some("acc".into()),
            ..login_args(&["http://relay.test"])
        };
        assert_eq!(
            parse_login_args(&both, "dev-box").expect_err("both"),
            ACCOUNT_AND_MACHINE_ONLY
        );
        let named = LoginArgs {
            key: Some("K1".into()),
            account: Some("acc".into()),
            ..login_args(&["http://relay.test"])
        };
        assert!(matches!(
            parse_login_args(&named, "dev-box").expect("named"),
            LoginCommand::Key { account: Some(ref id), machine_only: false, .. } if id == "acc"
        ));
    }

    /// `--machine-only` skips the membership half of an enrolment, so it means nothing without a
    /// key — and saying so is better than accepting it and doing nothing.
    #[test]
    fn machine_only_without_a_key_is_refused_by_name() {
        let args = LoginArgs {
            machine_only: true,
            ..login_args(&["http://relay.test"])
        };
        assert_eq!(
            parse_login_args(&args, "dev-box").expect_err("machine-only"),
            "--machine-only only applies to `cadre login <relay-url> --key <auth-key>`"
        );
    }

    #[test]
    fn a_login_with_no_relay_url_gets_the_device_usage_line() {
        assert_eq!(
            parse_login_args(&login_args(&[]), "dev-box").expect_err("bare"),
            DEVICE_USAGE
        );
        // The falsy test: an explicitly empty positional reads as absent.
        assert_eq!(
            parse_login_args(&login_args(&[""]), "dev-box").expect_err("empty"),
            DEVICE_USAGE
        );
    }

    /// `cli.test.ts`: the retired `<code>` form names the two spellings that work.
    #[test]
    fn the_retired_code_form_names_the_two_spellings_that_work() {
        let err = parse_login_args(&login_args(&["http://relay.test", "CODE"]), "dev-box")
            .expect_err("code");
        assert_eq!(
            err,
            "cadre login <relay-url> <code> is retired: user invite codes were replaced by the device flow.\n  sign in as a human:  cadre login <relay-url>\n  enrol this machine:  cadre login <relay-url> --key <auth-key> [--name <machine-name>]\nThe device flow opens the page the relay nominates; approve the code shown there and this\nmachine is signed in. Enrolling a machine instead needs an auth key minted for its workspace."
        );
    }

    /// `cli.test.ts`: "answers the retired pair verb with the command that replaced it".
    #[test]
    fn the_retired_pair_verb_names_the_command_that_replaced_it() {
        assert_eq!(
            PAIR_RETIRED,
            "cadre pair is retired: pairing codes were replaced by workspace auth keys.\n  enrol this machine:  cadre login <relay-url> --key <auth-key> [--name <machine-name>]\n  sign in as a human:  cadre login <relay-url>\nAn auth key is minted per workspace by someone who can manage it; ask for one for the\nworkspace this machine should belong to."
        );
        assert_eq!(run_pair(), crate::errors::EXIT_USAGE);
    }

    /// The refusal that keeps an unspent key unspent, in both of its readings.
    #[test]
    fn the_enrollment_refusal_distinguishes_nobody_signed_in_from_signed_in_elsewhere() {
        assert_eq!(
            not_signed_in_to_enroll("http://relay.test", None),
            "error: no human is signed in on this machine, so enrolling would add the machine to the workspace and not you\n  sign in first:  cadre login http://relay.test\n  then re-run this command - the key has not been spent\n  enrolling a headless machine nobody signs in on? add --machine-only"
        );
        assert_eq!(
            not_signed_in_to_enroll("http://relay.test", Some("http://other.test")),
            "error: this machine is signed in to http://other.test, not to http://relay.test, so enrolling would add the machine to the workspace and not you\n  sign in first:  cadre login http://relay.test\n  then re-run this command - the key has not been spent\n  enrolling a headless machine nobody signs in on? add --machine-only"
        );
    }

    /// One trailing slash is the difference `sameRelay` absorbs, and the only one.
    #[test]
    fn two_spellings_of_one_relay_differ_only_by_a_trailing_slash() {
        assert!(same_relay("http://relay.test", "http://relay.test/"));
        assert!(same_relay("http://relay.test/", "http://relay.test"));
        assert!(same_relay("http://relay.test", "http://relay.test"));
        assert!(!same_relay("http://relay.test", "http://other.test"));
        // Two trailing slashes are a different URL, because only one is stripped.
        assert!(!same_relay("http://relay.test//", "http://relay.test"));
        // Case and scheme are not absorbed: they are different relays as far as this is concerned.
        assert!(!same_relay("http://relay.test", "https://relay.test"));
    }

    /// The one function here with no TypeScript original. It must answer *something* usable,
    /// because the value becomes this machine's name on the relay.
    #[test]
    fn the_host_name_is_never_empty() {
        let name = hostname();
        assert!(!name.is_empty());
        assert_eq!(
            name.trim(),
            name,
            "a trailing newline would end up in the relay's machine list"
        );
    }
}
