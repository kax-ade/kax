//! Multi-machine E2E encrypted relay fleet client (`RelayAccounts` + `RelayFleetClient`).
//!
//! Uses Kax's real Rust relay stack directly:
//! - `kaxd::paths::read_accounts` / `resolve_named_account` (OS-vault-hydrated credentials;
//!   secret keys never cross into QuickJS)
//! - `kaxd::http::DaemonHttpTransport` (single TLS/CA trust policy)
//! - `kax_forwarder::rest::RelayRest` (Ed25519 challenge/verify bearer token minting)
//! - `kax_forwarder::multi_machine::MultiMachineTransport` +
//!   `kax_forwarder::relay_transport::RelayTransportClient` +
//!   `kax_forwarder::relay_transport::FileMachineKeyPins` (E2E secretbox sealing,
//!   KeyGrant unwrapping, and machine-key pinning).

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use kax_archive::{HttpRequest, HttpTransport};
use kax_forwarder::multi_machine::{MultiMachineTransport, MultiMachineTransportOptions};
use kax_forwarder::relay_transport::{
    FileMachineKeyPins, RelayIdentity, RelayTransportClient, RelayTransportClientOptions,
};
use kax_forwarder::rest::{RelayRest, RelayRestError};
use kax_protocol::generated::{
    ClientCommand, ClientHello, DaemonEvent, FsListDirCmd, FsReadFileCmd,
    MachineInfo, MachinePluginsReadCmd, PermissionDecision,
    PermissionDecisionDecision, PermissionDecisionScope, SessionAttach,
    SessionInput, SessionInterrupt, SessionList, SessionSetModel, SessionSetPermissionMode,
    ShellAttach, ShellClose, ShellInput, ShellOpen, ShellPtyTarget, ShellResize,
    SessionHistoryCmd, VcsRemoteCmd,
    VcsDiffCmd, VcsStatusRequest, VcsSummaryCmd,
};
use kax_transport::session_transport::SessionTransport;
use kax_transport::{base64_decode, base64_encode, BinaryFrameMessage, Subscription, PROTOCOL_VERSION};
use kaxd::http::DaemonHttpTransport;
use nsh_core::element::{spawn, Callback, Instance, Spawned};
use nsh_core::prelude::*;
use serde::Serialize;
use tokio::sync::{mpsc, oneshot};

use crate::{
    assemble_read_response, parse_permission_mode, resolve_state_dir,
    shell_data_event_json, PendingRead, PendingRequests, FS_READ_CHUNK,
    REQUEST_TIMEOUT_SECS, SHELL_OUTPUT_TYPE, SHELL_SNAPSHOT_TYPE,
};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AccountSummary {
    relay_only: bool,
    account_id: String,
    display_name: String,
    relay_url: String,
    user_id: String,
    signed_out: bool,
    has_secret_key: bool,
}

/// Discovery of saved Kax relay accounts hydrated from `~/.kax/accounts` + OS vault.
#[module]
pub struct RelayAccounts;

#[module]
impl RelayAccounts {
    /// A stable identity for local discovery pins across equivalent relay URLs.
    pub fn trust_endpoint(raw: String) -> Result<String, String> {
        let parsed = url::Url::parse(raw.trim()).map_err(|_| "Invalid relay URL".to_owned())?;
        Ok(parsed.as_str().trim_end_matches('/').to_owned())
    }

    /// Lists saved relay accounts without exposing private keys.
    pub fn list_accounts(state_dir: Option<String>) -> String {
        let dir = resolve_state_dir(state_dir.as_deref());
        let accounts: Vec<AccountSummary> = kaxd::paths::read_accounts(&dir)
            .into_iter()
            .filter(|a| !a.deleted_at_relay)
            .map(|a| AccountSummary {
                relay_only: a.relay_only,
                account_id: a.account_id,
                display_name: a.display_name,
                relay_url: a.relay_url,
                user_id: a.user_id,
                signed_out: a.signed_out,
                has_secret_key: !a.secret_key.is_empty(),
            })
            .collect();
        serde_json::to_string(&accounts).unwrap_or_else(|_| "[]".to_owned())
    }
}

enum RelaySignal {
    EventJson(String),
    Closed { code: u16, reason: String },
}

mod archive;
mod roster;

fn dispatch_draft(pool: &MultiMachineTransport, options: &str) -> Result<String, String> {
    let (id, command) = crate::draft::command(options)?;
    if !pool.dispatch_spawn(&command) {
        return Err("The selected machine is not ready. Check the connection and try again.".into());
    }
    Ok(id)
}

struct ActiveRelayFleet {
    archive: Arc<archive::Identity>,
    enrol_account: Option<String>,
    pool: Arc<MultiMachineTransport>,
    http: Arc<DaemonHttpTransport>,
    rest: RelayRest,
    relay_url: String,
    account_id: String,
    display_name: String,
    user_id: String,
    _event_sub: Subscription,
    _binary_sub: Option<Subscription>,
    _close_sub: Subscription,
    _dial_sub: Subscription,
    _pump_task: Spawned<()>,
    _credential_task: Spawned<()>,
}

// Keep terminal credential refusals distinct from transient transport errors.
// Only public account identifiers and the relay address cross the native boundary.
fn auth_failure(
    err: RelayRestError,
    context: &str,
    relay_url: &str,
    account_id: &str,
    display_name: &str,
    user_id: &str,
) -> Result<serde_json::Value, String> {
    let reason = match err {
        RelayRestError::DeviceRevoked => "device-revoked",
        RelayRestError::AccountSuspended => "account-suspended",
        other => return Err(format!("{context}: {other}")),
    };
    Ok(serde_json::json!({
        "connected": false,
        "credentialRefusal": reason,
        "relayUrl": relay_url,
        "accountId": account_id,
        "displayName": display_name,
        "userId": user_id,
    }))
}

fn shell_target(terminal_id: String) -> ShellPtyTarget {
    ShellPtyTarget {
        kind: ShellPtyTarget::KIND.to_owned(),
        terminal_id,
    }
}

async fn fetch_relay_machines(
    http: &dyn HttpTransport,
    relay_url: &str,
    bearer: &str,
) -> Result<Vec<MachineInfo>, String> {
    let base = relay_url.strip_suffix('/').unwrap_or(relay_url);
    let url = format!("{base}/machines");
    let response = http
        .send(HttpRequest {
            method: "GET",
            url,
            headers: vec![("authorization".to_owned(), format!("Bearer {bearer}"))],
            body: None,
        })
        .await
        .map_err(|err| format!("GET /machines failed: {err}"))?;

    if !response.ok() {
        return Err(format!(
            "GET /machines failed with HTTP {}: {}",
            response.status,
            response.text()
        ));
    }
    serde_json::from_slice::<Vec<MachineInfo>>(&response.body)
        .map_err(|err| format!("invalid /machines JSON: {err}"))
}

/// E2E-encrypted multi-machine relay client built on `MultiMachineTransport`
/// and `RelayTransportClient`.
#[class]
pub struct RelayFleetClient {
    login: Option<Arc<kaxd::desktop_login::Grant>>,
    login_revision: u64,
    registration_cancel: Arc<std::sync::atomic::AtomicBool>,
    recovery_cancel: Arc<std::sync::atomic::AtomicBool>,
    active: Option<ActiveRelayFleet>,
    pending: Arc<Mutex<PendingRequests>>,
    on_event_cb: Option<Callback<String>>,
}

impl RelayFleetClient {
    fn pool(&self) -> Result<(Arc<MultiMachineTransport>, String), String> {
        self.active
            .as_ref()
            .map(|a| (Arc::clone(&a.pool), a.user_id.clone()))
            .ok_or_else(|| "not connected to a Kax relay".to_owned())
    }

    async fn org_request(
        this: Instance<Self>,
        method: &'static str,
        route: String,
        body: Option<serde_json::Value>,
    ) -> Result<String, String> {
        Self::account_request(this, method, route, body, None).await
    }

    async fn account_request(
        this: Instance<Self>,
        method: &'static str,
        route: String,
        body: Option<serde_json::Value>,
        expected: Option<(&str, &str)>,
    ) -> Result<String, String> {
        let (http, rest, url) = this.with(|c| {
            let fleet = c.active.as_ref().ok_or("Relay disconnected")?;
            if expected.is_some_and(|(url,user)| fleet.relay_url != url || fleet.user_id != user) {
                return Err("The active relay account changed.".into());
            }
            Ok::<_, String>((Arc::clone(&fleet.http), fleet.rest.clone(), fleet.relay_url.clone()))
        })?;
        let bearer = rest.authenticate().await.map_err(|err| err.to_string())?;
        let response = http.send(HttpRequest {
            method,
            url: format!("{}{}", url.trim_end_matches('/'), route),
            headers: vec![
                ("authorization".into(), format!("Bearer {bearer}")),
                ("content-type".into(), "application/json".into()),
            ],
            body: body.map(|value| value.to_string().into_bytes()),
        }).await.map_err(|err| err.to_string())?;
        if !response.ok() {
            // Permission reads distinguish the relay's owner-only refusal
            // from a temporarily unreadable machine. Neither means no grants.
            if method == "GET" && route.ends_with("/permissions") && response.status == 401 {
                return Ok("null".into());
            }
            let detail = serde_json::from_slice::<serde_json::Value>(&response.body).unwrap_or_default();
            // Keep the relay's attributed collision for the shared move dialog.
            if response.status == 409 && route.ends_with("/checkouts") && method == "POST" {
                let conflict = detail.as_object().cloned().unwrap_or_default();
                return Ok(serde_json::json!({ "conflict": conflict }).to_string());
            }
            return Err(format!("{} (HTTP {})", detail["message"].as_str()
                .or_else(|| detail["error"].as_str()).unwrap_or("Workspace request failed"), response.status));
        }
        Ok(response.text())
    }
}

fn route_id(id: &str) -> Result<&str, String> {
    if id.is_empty() || !id.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_')) {
        return Err("Invalid workspace or project identifier".to_owned());
    }
    Ok(id)
}

#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum InviteAction {
    Pending,
    Requests,
    Links,
    Single { role: String },
    Reusable { role: String, uses: u32, days: u32 },
    Email { role: String, email: String },
    Revoke { link: String },
    Approve { user: String },
    Deny { user: String },
}

#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
enum Admission {
    Create {
        name: String,
        #[serde(rename = "trustMode")]
        trust_mode: kax_protocol::generated::WorkspaceTrustMode,
    },
    Consume { code: String },
    Invitations,
    Public,
    Accept { id: String },
    Decline { id: String },
    Request { id: String },
}

#[class]
impl RelayFleetClient {
    /// Creates a disconnected multi-machine relay client.
    pub fn new() -> Self {
        Self {
            login: None,
            login_revision: 0,
            registration_cancel: Arc::default(),
            recovery_cancel: Arc::default(),
            active: None,
            pending: Arc::new(Mutex::new(PendingRequests::default())),
            on_event_cb: None,
        }
    }

    /// Invalidate the outstanding grant, including requests still in flight.
    pub fn cancel_login(&mut self) {
        self.recovery_cancel.store(true, std::sync::atomic::Ordering::Relaxed);
        self.cancel_registration_proof();
        self.login_revision = self.login_revision.wrapping_add(1);
        self.login = None;
    }

    /// Leaving the form must not cancel a newly started phone or browser grant.
    pub fn cancel_registration_proof(&mut self) {
        self.registration_cancel.store(true, std::sync::atomic::Ordering::Relaxed);
    }

    /// Clear only the matching device's pending recovery acknowledgment.
    pub fn acknowledge_code(&self, id: String, code: String) -> Result<(), String> {
        kaxd::desktop_login::acknowledge(&resolve_state_dir(None), &id, &code)
    }

    /// Replace only the code wrap, or resume a prior unacknowledged code.
    pub async fn rotate_code(
        this: Instance<Self>, id: String, url: String, user: String, public: String, resume: bool,
    ) -> Result<String, String> {
        drop(this);
        kaxd::desktop_login::rotate_code(&resolve_state_dir(None), Arc::new(DaemonHttpTransport::new()),
            &id, &url, &user, &public, resume).await
    }

    /// Only the OS dialog chooses a path; never take one from the UI.
    pub async fn save_kit(this: Instance<Self>, text: String, name: String) -> Result<bool, String> {
        drop(this);
        if !name.starts_with("kax-recovery-code-") || !name.ends_with(".txt") ||
            !name.bytes().all(|b| b.is_ascii_alphanumeric() || b".-_".contains(&b)) ||
            text.len()>16_384 || !text.starts_with("KAX recovery code\n") {
            return Err("Invalid recovery kit.".into());
        }
        let Some(file) = rfd::AsyncFileDialog::new().set_file_name(name)
            .add_filter("Text", &["txt"]).save_file().await else {return Ok(false)};
        tokio::task::spawn_blocking(move || kaxd::recovery_export::write_private_file(file.path(), text.as_bytes(), true))
            .await.map_err(|_| "Could not save the recovery kit.".to_owned())??;
        Ok(true)
    }

    /// Read versioned viewer pictures only through the matching active membership.
    pub async fn viewer_picture(
        this: Instance<Self>, url: String, user: String, viewer: String, version: String,
    ) -> Result<String, String> {
        let (http, rest) = this.with(|c| {
            let fleet = c.active.as_ref().filter(|f| f.relay_url == url && f.user_id == user)
                .ok_or("The active relay account changed.")?;
            Ok::<_, String>((Arc::clone(&fleet.http), fleet.rest.clone()))
        })?;
        let token = rest.authenticate().await.map_err(|_| "Could not verify this device.")?;
        crate::avatar::read(http.as_ref(), &url, &token, &viewer, Some(&version)).await
    }

    /// Read, replace or remove the signed-in membership's own avatar.
    pub async fn account_picture(
        this: Instance<Self>, id: String, url: String, user: String, action: String,
    ) -> Result<Option<String>, String> {
        drop(this);
        crate::avatar::picture(id,url,user,action).await
    }

    /// Replace the reviewed recovery identity after destructive confirmation.
    pub async fn reset_recovery_identity(
        this: Instance<Self>, id: String, url: String, user: String, reviewed: String,
    ) -> Result<String, String> {
        drop(this);
        kaxd::desktop_login::reset_recovery_identity(
            &resolve_state_dir(None), Arc::new(DaemonHttpTransport::new()), &id, &url, &user, &reviewed,
        ).await
    }

    /// Confirm deletion with the reviewed membership, independent of the active server.
    pub async fn delete_account(
        this: Instance<Self>, id: String, url: String, user: String, password: String,
    ) -> Result<String, String> {
        drop(this);
        kaxd::desktop_login::delete_account(
            &resolve_state_dir(None), Arc::new(DaemonHttpTransport::new()), &id, &url, &user, password,
        ).await
    }

    /// The host owns the picker, destination and all exported bytes.
    pub async fn export_account(
        this: Instance<Self>, id: String, url: String, user: String, key: Option<String>,
    ) -> Result<String, String> {
        drop(this);
        let dir = resolve_state_dir(None);
        let Some(export) = kaxd::desktop_login::AccountFile::prepare(
            &dir, Arc::new(DaemonHttpTransport::new()), &id, &url, &user, key.as_deref(),
        ).await? else { return Ok("expired".into()) };
        let picker = rfd::AsyncFileDialog::new().set_file_name(export.name());
        let picker = if key.is_some() { picker.add_filter("Text", &["txt"]) }
            else { picker.add_filter("JSON", &["json"]) };
        let Some(file) = picker.save_file().await else { return Ok("cancelled".into()) };
        tokio::task::spawn_blocking(move || export.save(&dir, file.path()))
            .await.map_err(|_| "Could not save the export.".to_owned())??;
        Ok("saved".into())
    }

    /// Inspect a sign-in or decide the previously reviewed request.
    pub async fn sign_in_request(
        this: Instance<Self>, id: String, url: String, user: String, action: String,
    ) -> Result<String, String> {
        drop(this);
        kaxd::desktop_login::sign_in_request(
            &resolve_state_dir(None), Arc::new(DaemonHttpTransport::new()),
            &id, &url, &user, &action,
        ).await
    }

    /// Probe the selected membership or approve one reviewed device.
    pub async fn account_recovery(
        this: Instance<Self>, id: String, url: String, user: String, review: Option<String>,
    ) -> Result<String, String> {
        drop(this);
        kaxd::desktop_login::account_recovery(
            &resolve_state_dir(None), Arc::new(DaemonHttpTransport::new()),
            &id, &url, &user, review.as_deref(),
        ).await
    }

    /// Verify an approval, code or key against this membership's root.
    pub async fn recover_device(this: Instance<Self>, id: String, method: String, value: String) -> Result<bool, String> {
        let cancel = this.with_mut(|c| {
            c.recovery_cancel.store(true, std::sync::atomic::Ordering::Relaxed);
            c.recovery_cancel=Arc::default();
            c.recovery_cancel.clone()
        });
        kaxd::desktop_login::recover(&resolve_state_dir(None), Arc::new(DaemonHttpTransport::new()),
            &id, &method, value, || !cancel.load(std::sync::atomic::Ordering::Relaxed)).await
    }

    /// Check for an optional registration challenge and solve off the UI thread.
    pub async fn registration_proof(this: Instance<Self>, relay: String) -> Result<String, String> {
        let cancel = this.with_mut(|c| {
            c.cancel_registration_proof();
            c.registration_cancel = Arc::default();
            c.registration_cancel.clone()
        });
        kaxd::desktop_login::registration::prepare(&DaemonHttpTransport::new(), &relay, cancel).await
    }

    /// Register without persisting a login before email confirmation.
    pub async fn register_account(
        relay: String, email: String, password: String, name: String, proof: String,
    ) -> Result<String, String> {
        kaxd::desktop_login::registration::register(
            &DaemonHttpTransport::new(), &relay, &email, &password, &name, &proof,
        ).await
    }

    /// Register the device and return the saved ID with any one-time recovery code.
    pub async fn password_login(
        this: Instance<Self>,
        relay: String,
        email: String,
        password: String,
    ) -> Result<String, String> {
        let revision = this.with_mut(|c| {
            c.cancel_login();
            c.login_revision
        });
        let dir = resolve_state_dir(None);
        let http = DaemonHttpTransport::new();
        let account = kaxd::desktop_login::password_login(&http, &dir, &relay, &email, &password).await?;
        let result = this.with_mut(|c| {
            if c.login_revision != revision {
                return Err("Sign-in cancelled.".into());
            }
            account.save(&dir)
        });
        account.finish(&dir, &http, result, Some(&password)).await
    }

    /// Start browser approval; only return its public URL, user code and poll interval.
    pub async fn begin_login(this: Instance<Self>, relay: String) -> Result<String, String> {
        let revision = this.with_mut(|c| {
            c.cancel_login();
            c.login_revision
        });
        let grant = kaxd::desktop_login::Grant::start(&DaemonHttpTransport::new(), relay).await?;
        this.with_mut(|c| {
            if c.login_revision != revision {
                return Err("Sign-in cancelled.".into());
            }
            let public = grant.public_request()?;
            c.login = Some(Arc::new(grant));
            Ok(public)
        })
    }

    /// Return the poll state or the saved ID with any one-time recovery code.
    pub async fn poll_login(this: Instance<Self>) -> Result<String, String> {
        use kaxd::desktop_login::LoginPoll;
        let grant = this.with(|c| c.login.clone()).ok_or("Sign-in cancelled.")?;
        let dir = resolve_state_dir(None);
        let http = DaemonHttpTransport::new();
        let account = match grant.poll(&http, &dir).await? {
            LoginPoll::Pending => return Ok("pending".into()),
            LoginPoll::RateLimited => return Ok("rate-limited".into()),
            terminal @ (LoginPoll::Denied | LoginPoll::Expired) => {
                this.with_mut(|c| {
                    if c.login.as_ref().is_some_and(|active| Arc::ptr_eq(active, &grant)) {
                        c.cancel_login();
                    }
                });
                return Ok(if matches!(terminal, LoginPoll::Denied) { "denied" } else { "expired" }.into());
            }
            LoginPoll::Approved(account) => account,
        };
        let result = this.with_mut(|c| {
            if !c.login.as_ref().is_some_and(|active| Arc::ptr_eq(active, &grant)) {
                return Err("Sign-in cancelled.".into());
            }
            c.cancel_login();
            account.save(&dir)
        });
        account.finish(&dir, &http, result, None).await.map(|saved| format!("approved:{saved}"))
    }

    /// Read the authenticated account's workspaces, projects and checkouts.
    pub async fn org_tree(this: Instance<Self>) -> Result<String, String> {
        Self::org_request(this, "GET", "/org".into(), None).await
    }

    /// Create a workspace using the relay's default trust mode.
    pub async fn create_org_workspace(this: Instance<Self>, name: String) -> Result<String, String> {
        let name = name.trim();
        if name.is_empty() {
            return Err("Enter a workspace name.".into());
        }
        Self::org_request(this, "POST", "/workspaces".into(), Some(serde_json::json!({"name":name}))).await
    }

    /// Workspace admission is bound to the account selected when the rail dialog opened.
    pub async fn workspace_admission(
        this: Instance<Self>, raw: String, expected_url: String, expected_user: String,
    ) -> Result<String, String> {
        use Admission::*;
        if !this.with(|c| c.active.as_ref().is_some_and(|fleet|
            fleet.relay_url == expected_url && fleet.user_id == expected_user)) {
            return Err("The active relay account changed.".into());
        }
        let action: Admission = serde_json::from_str(&raw).map_err(|_| "Invalid workspace request.")?;
        let (method, route, body) = match action {
            Create { name, trust_mode } if !name.trim().is_empty() =>
                ("POST", "/workspaces".into(), Some(serde_json::json!({"name":name.trim(),"trustMode":trust_mode}))),
            Consume { code } if !code.trim().is_empty() =>
                ("POST", "/invites/workspace/consume".into(), Some(serde_json::json!({"code":code.trim()}))),
            Invitations => ("GET", "/invitations".into(), None),
            Public => ("GET", "/workspaces/public".into(), None),
            Accept { id } => ("POST", format!("/invitations/{}/accept", route_id(&id)?), None),
            Decline { id } => ("POST", format!("/invitations/{}/decline", route_id(&id)?), None),
            Request { id } => ("POST", format!("/workspaces/{}/join-requests", route_id(&id)?), Some(serde_json::json!({}))),
            _ => return Err("Enter a workspace name or invitation.".into()),
        };
        Self::org_request(this, method, route, body).await
    }

    /// Create one named workspace project, even before it has a checkout.
    pub async fn create_org_project(this: Instance<Self>, workspace_id: String, name: String) -> Result<String, String> {
        Self::org_request(this, "POST", format!("/workspaces/{}/projects", route_id(&workspace_id)?),
            Some(serde_json::json!({"name":name}))).await
    }

    /// File a registered daemon folder under the workspace project.
    pub async fn create_checkout(
        this: Instance<Self>, project_id: String, machine_id: String, path: String, daemon_project_id: String,
    ) -> Result<String, String> {
        Self::org_request(this, "POST", format!("/projects/{}/checkouts", route_id(&project_id)?),
            Some(serde_json::json!({"machineId":machine_id,"path":path,"daemonProjectId":daemon_project_id}))).await
    }

    /// Account identity used for project permissions.
    #[getter]
    pub fn relay_user_id(&self) -> Option<String> {
        self.active.as_ref().map(|a| a.user_id.clone())
    }

    /// Change only the fields belonging to the submitted workspace form.
    pub async fn update_workspace(
        this: Instance<Self>, id: String, name: Option<String>, visibility: Option<String>,
        description: Option<String>, expected_url: String, expected_user: String,
    ) -> Result<String, String> {
        let matches = this.with(|c| c.active.as_ref().is_some_and(|fleet|
            fleet.relay_url == expected_url && fleet.user_id == expected_user));
        if !matches {
            return Err("The active relay account changed.".into());
        }
        let body = match (name, visibility.as_deref()) {
            (Some(name), None) if !name.trim().is_empty() && description.is_none() =>
                serde_json::json!({"name":name.trim()}),
            (None, Some(mode @ ("private" | "public"))) => {
                let text = description.as_deref().map(str::trim).filter(|s| !s.is_empty());
                if text.is_some_and(|s| s.encode_utf16().count() > 500) {
                    return Err("Description must be at most 500 characters.".into());
                }
                serde_json::json!({"visibility":mode,"description":text})
            }
            _ => return Err("Invalid workspace update.".into()),
        };
        Self::org_request(this, "PATCH", format!("/workspaces/{}", route_id(&id)?), Some(body)).await
    }

    /// Read the workspace directory for inherited roles.
    pub async fn workspace_members(this: Instance<Self>, id: String) -> Result<String, String> {
        Self::org_request(this, "GET", format!("/workspaces/{}/members", route_id(&id)?), None).await
    }

    /// Manage invites for one workspace on the account shown in settings.
    pub async fn workspace_invite(
        this: Instance<Self>, id: String, raw: String, expected_url: String, expected_user: String,
    ) -> Result<String, String> {
        use InviteAction::*;
        if !this.with(|c| c.active.as_ref().is_some_and(|fleet|
            fleet.relay_url == expected_url && fleet.user_id == expected_user)) {
            return Err("The active relay account changed.".into());
        }
        let action: InviteAction = serde_json::from_str(&raw).map_err(|_| "Invalid invitation request")?;
        if let Single { role } | Reusable { role, .. } | Email { role, .. } = &action {
            if !matches!(role.as_str(), "admin" | "member" | "viewer") {
                return Err("Invalid invitation role.".into());
            }
        }
        let (method, suffix, body) = match action {
            Pending => ("GET", "invitations".into(), None),
            Requests => ("GET", "join-requests".into(), None),
            Links => ("GET", "invite-links".into(), None),
            Single { role } => ("POST", "invites".into(), Some(serde_json::json!({"role":role}))),
            Reusable { role, uses, days } if (1..=30).contains(&days) && uses <= i32::MAX as u32 =>
                ("POST", "invite-links".into(), Some(serde_json::json!({
                    "role":role, "maxUses":uses, "ttlSeconds":days*86_400
                }))),
            Email { role, email } if !email.trim().is_empty() =>
                ("POST", "invitations".into(), Some(serde_json::json!({"role":role,"email":email.trim()}))),
            Revoke { link } => ("DELETE", format!("invite-links/{}",route_id(&link)?), None),
            Approve { user } => ("PATCH", format!("join-requests/{}",route_id(&user)?),
                Some(serde_json::json!({"decision":"approve"}))),
            Deny { user } => ("PATCH", format!("join-requests/{}",route_id(&user)?),
                Some(serde_json::json!({"decision":"deny"}))),
            _ => return Err("Invalid invitation settings.".into()),
        };
        Self::org_request(this, method, format!("/workspaces/{}/{suffix}",route_id(&id)?), body).await
    }

    /// Read users known to the authenticated relay.
    pub async fn relay_directory(this: Instance<Self>) -> Result<String, String> {
        Self::org_request(this, "GET", "/users".into(), None).await
    }

    /// Read or update the storage policy, retaining unchanged byte quotas and recovery keys.
    pub async fn workspace_archive_settings(
        this: Instance<Self>, id: String, patch: Option<String>, expected_url: String, expected_user: String,
    ) -> Result<String, String> {
        use kax_protocol::generated::{WorkspaceArchiveSettingsRequest, WorkspaceArchiveSettingsResponse};
        if !this.with(|c| c.active.as_ref().is_some_and(|fleet|
            fleet.relay_url == expected_url && fleet.user_id == expected_user)) {
            return Err("The active relay account changed.".into());
        }
        let path = format!("/workspaces/{}/archive-settings", route_id(&id)?);
        let result = if let Some(raw) = patch {
            let change: WorkspaceArchiveSettingsRequest = serde_json::from_str(&raw)
                .map_err(|_| "Invalid archive settings.")?;
            if change.archive_retention_days.is_none_or(|n| n < 0) ||
                change.archive_quota_bytes.is_some_and(|n| n < 0) ||
                change.archive_enabled != Some(change.archive_mode.is_some()) ||
                change.recovery_mode.is_some() || change.org_recovery_public_key.is_some() {
                return Err("Invalid archive policy.".into());
            }
            Self::org_request(this, "PUT", path, Some(serde_json::json!(change))).await?
        } else {
            Self::org_request(this, "GET", path, None).await?
        };
        let policy: WorkspaceArchiveSettingsResponse = serde_json::from_str(&result)
            .map_err(|_| "Invalid workspace archive settings response.")?;
        if policy.id != id {
            return Err("Workspace changed.".into());
        }
        Ok(result)
    }

    /// Return the authenticated workspace's archive summaries, never transcript contents.
    pub async fn workspace_archives(
        this: Instance<Self>, id: String, expected_url: String, expected_user: String,
    ) -> Result<String, String> {
        if !this.with(|c| c.active.as_ref().is_some_and(|fleet|
            fleet.relay_url == expected_url && fleet.user_id == expected_user)) {
            return Err("The active relay account changed.".into());
        }
        let result = Self::org_request(this, "GET", format!("/workspaces/{}/archives",route_id(&id)?), None).await?;
        let list: kax_protocol::generated::WorkspaceArchivesResponse = serde_json::from_str(&result)
            .map_err(|_| "Invalid archive inventory.")?;
        if list.archives.iter().any(|item| item.workspace_id != id) {
            return Err("Workspace changed.".into());
        }
        Ok(result)
    }

    /// The archive route uses a session id, not the inventory row id. Pin
    /// the account from the confirmation before capturing the transport.
    pub async fn delete_archive(
        this: Instance<Self>, session_id: String, expected_url: String, expected_user: String,
    ) -> Result<String, String> {
        let encoded = archive::segment(&session_id)?;
        let result = Self::account_request(this, "DELETE", format!("/archives/{encoded}"), None,
            Some((&expected_url, &expected_user))).await?;
        let reply: kax_protocol::generated::ArchiveDeleteResponse = serde_json::from_str(&result)
            .map_err(|_| "Invalid archive deletion response.")?;
        if !reply.deleted || reply.session_id != session_id {
            return Err("The relay did not confirm archive deletion.".into());
        }
        Ok(result)
    }

    /// Return the saved signing public key for an eligible fork target.
    pub fn archive_machine_key(&self, machine: String) -> String {
        self.active.as_ref().and_then(|fleet| fleet.archive.pin(&machine)).unwrap_or_default()
    }

    /// Request a new session, rewrapping a sealed archive key in Rust.
    pub async fn fork_archive(
        this: Instance<Self>, raw: String, expected_url: String, expected_user: String,
    ) -> Result<String, String> {
        archive::fork(this, &raw, &expected_url, &expected_user).await
    }

    /// Read a bounded archive window, verifying and decrypting objects locally.
    pub async fn view_archive(
        this: Instance<Self>, raw: String, expected_url: String, expected_user: String,
    ) -> Result<String, String> {
        archive::view(this, &raw, &expected_url, &expected_user).await
    }

    /// Build an ATIF zip only on export. False means the user cancelled.
    pub async fn save_atif(this: Instance<Self>, id: String, document: String) -> Result<bool, String> {
        let identity = this.with(|c| c.active.as_ref().map(|f| f.archive.clone()))
            .ok_or("Relay disconnected.")?;
        let name = crate::sanitize_attachment_name(&id);
        let bytes = tokio::task::spawn_blocking(move || archive::pack(&document))
            .await.map_err(|_| "Archive export stopped.")??;
        if !this.with(|c| c.active.as_ref().is_some_and(|f| Arc::ptr_eq(&identity, &f.archive))) {
            return Err("The active account changed.".into());
        }
        let Some(file) = rfd::AsyncFileDialog::new()
            .set_file_name(format!("{name}.atif.zip"))
            .add_filter("ZIP", &["zip"]).save_file().await else {return Ok(false)};
        file.write(&bytes).await.map_err(|_| "Could not save archive.")?;
        Ok(true)
    }

    /// Read effective grants; a null report indicates the owner-only refusal.
    pub async fn machine_permissions(
        this: Instance<Self>, id: String, expected_url: String, expected_user: String,
    ) -> Result<String, String> {
        if !this.with(|c| c.active.as_ref().is_some_and(|fleet|
            fleet.relay_url == expected_url && fleet.user_id == expected_user)) {
            return Err("The active relay account changed.".into());
        }
        let result = Self::org_request(this, "GET", format!("/machines/{}/permissions", route_id(&id)?), None).await?;
        let report: Option<kax_protocol::generated::MachinePermissionsResponse> =
            serde_json::from_str(&result).map_err(|_| "Invalid machine permission report.")?;
        if report.as_ref().is_some_and(|row| row.machine_id != id) {
            return Err("Machine changed.".into());
        }
        Ok(result)
    }

    /// Apply a single sharing, role-grid or individual permission change on the selected relay.
    pub async fn set_machine_permissions(
        this: Instance<Self>, id: String, raw: String, expected_url: String, expected_user: String,
    ) -> Result<String, String> {
        use kax_protocol::generated::{MachineRoleGrid, MachinePermissionSetting};
        #[derive(serde::Deserialize)]
        #[serde(untagged, deny_unknown_fields)]
        enum Change {
            Sharing { shared: bool },
            Grid { roles: MachineRoleGrid },
            Person { #[serde(rename = "userId")] user: String, permission: MachinePermissionSetting },
        }
        if !this.with(|c| c.active.as_ref().is_some_and(|fleet|
            fleet.relay_url == expected_url && fleet.user_id == expected_user)) {
            return Err("The active relay account changed.".into());
        }
        let path = format!("/machines/{}", route_id(&id)?);
        let change: Change = serde_json::from_str(&raw).map_err(|_| "Invalid machine permission.")?;
        let (url, body) = match change {
            Change::Sharing { shared } => (format!("{path}/sharing"),serde_json::json!({"shared":shared})),
            Change::Grid { roles } => (format!("{path}/permissions/roles"),serde_json::json!(roles)),
            Change::Person { user, permission } => (
                format!("{path}/permissions/users/{}",route_id(&user)?),serde_json::json!({"permission":permission})),
        };
        Self::org_request(this, "PUT", url, Some(body)).await
    }

    /// Add, change, or remove a non-owner workspace membership.
    pub async fn change_workspace_member(
        this: Instance<Self>, id: String, person: String, role: Option<String>, adding: bool,
        expected_url: String, expected_user: String,
    ) -> Result<String, String> {
        if !this.with(|c| c.active.as_ref().is_some_and(|fleet|
            fleet.relay_url == expected_url && fleet.user_id == expected_user)) {
            return Err("The active relay account changed.".into());
        }
        let path = format!("/workspaces/{}/members", route_id(&id)?);
        let user = route_id(&person)?;
        match (adding, role.as_deref()) {
            (false, None) =>
                Self::org_request(this, "DELETE", format!("{path}/{user}"), None).await,
            (true, Some("admin" | "member" | "viewer")) =>
                Self::org_request(this, "POST", path,
                    Some(serde_json::json!({"userId":user,"role":role}))).await,
            (false, Some("admin" | "member" | "viewer")) =>
                Self::org_request(this, "PATCH", format!("{path}/{user}"),
                    Some(serde_json::json!({"role":role}))).await,
            _ => Err("Invalid workspace member role.".into()),
        }
    }

    /// Read explicit project owners and role overrides.
    pub async fn project_members(this: Instance<Self>, id: String) -> Result<String, String> {
        Self::org_request(this, "GET", format!("/projects/{}/members", route_id(&id)?), None).await
    }

    /// Rename a project without modifying its checkouts.
    pub async fn rename_org_project(
        this: Instance<Self>, id: String, name: String,
    ) -> Result<String, String> {
        Self::org_request(this, "PATCH", format!("/projects/{}", route_id(&id)?),
            Some(serde_json::json!({ "name": name }))).await
    }

    /// Delete only the relay project and its associations.
    pub async fn delete_org_project(this: Instance<Self>, id: String) -> Result<String, String> {
        Self::org_request(this, "DELETE", format!("/projects/{}", route_id(&id)?), None).await
    }

    /// Set a role override, or remove it to inherit workspace access.
    pub async fn set_project_role(
        this: Instance<Self>, id: String, user_id: String, role: Option<String>,
    ) -> Result<String, String> {
        let path = format!("/projects/{}/members", route_id(&id)?);
        match role.as_deref() {
            None => Self::org_request(this, "DELETE",
                format!("{path}/{}", route_id(&user_id)?), None).await,
            Some("viewer" | "member" | "admin") => Self::org_request(this, "POST", path,
                Some(serde_json::json!({ "userId": user_id, "role": role }))).await,
            _ => Err("Invalid project role".to_owned()),
        }
    }

    /// Transfer project ownership to another workspace member.
    pub async fn transfer_project_ownership(
        this: Instance<Self>, id: String, user_id: String,
    ) -> Result<String, String> {
        Self::org_request(this, "POST", format!("/projects/{}/transfer-ownership", route_id(&id)?),
            Some(serde_json::json!({ "userId": user_id }))).await
    }

    /// Set or clear a workspace override. The daemon's own name is untouched.
    pub async fn rename_machine(
        this: Instance<Self>, id: String, name: Option<String>, expected_url: String, expected_user: String,
    ) -> Result<String, String> {
        if !this.with(|c| c.active.as_ref().is_some_and(|fleet|
            fleet.relay_url == expected_url && fleet.user_id == expected_user)) {
            return Err("The active relay account changed.".into());
        }
        let name = name.map(|s| s.trim().to_owned());
        if name.as_deref() == Some("") {
            return Err("Machine name is required.".into());
        }
        let result = Self::org_request(this, "PATCH", format!("/machines/{}", route_id(&id)?),
            Some(serde_json::json!({ "name": name }))).await?;
        let row: MachineInfo = serde_json::from_str(&result).map_err(|_| "Invalid machine response.")?;
        if row.machine_id != id || row.name.trim().is_empty() {
            return Err("Machine changed.".into());
        }
        Ok(result)
    }

    /// List machine permissions as resolved for the connected identity.
    pub async fn machine_access(this: Instance<Self>) -> Result<String, String> {
        Self::org_request(this, "GET", "/machines/access".into(), None).await
    }

    /// Retract the relay association, retaining the daemon's registration.
    pub async fn delete_checkout(this: Instance<Self>, id: String) -> Result<String, String> {
        Self::org_request(this, "DELETE", format!("/checkouts/{}", route_id(&id)?), None).await
    }

    /// Recheck the repository provider on the selected machine.
    pub fn reconnect_project(&self, machine_id: String, project_id: String) -> Result<(), String> {
        let (pool, _) = self.pool()?;
        if !pool.reconnect_project_on(&machine_id, &project_id) {
            return Err("The selected machine is not connected.".into());
        }
        Ok(())
    }

    /// Remove a registration on one machine. Never retract its checkout on a mere send.
    pub async fn unregister_folder(
        this: Instance<Self>,
        machine_id: String,
        project_id: String,
    ) -> Result<(), String> {
        use kax_protocol::generated::ProjectLifecycleChange;
        let (pool, _) = this.with(|c| c.pool())?;
        let (tx, mut rx) = mpsc::channel(1);
        let target = machine_id.clone();
        let project = project_id.clone();
        let _subscription = pool.on_machine_event(move |source, event| {
            if let DaemonEvent::ProjectLifecycle(event) = event {
                if source == target
                    && event.change == ProjectLifecycleChange::Removed
                    && event.project.project_id == project
                {
                    let _ = tx.try_send(());
                }
            }
        });
        if !pool.remove_project_on(&machine_id, &project_id) {
            return Err("The selected machine is not connected.".to_owned());
        }
        tokio::time::timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS), rx.recv())
            .await
            .map_err(|_| "The machine did not confirm removal. Refresh before retrying.".to_owned())?
            .ok_or_else(|| "Folder removal cancelled".to_owned())
    }

    /// List worktrees only on the host of the selected project.
    pub fn list_worktrees(&self, machine_id: String, project_id: String) -> Result<(), String> {
        use kax_protocol::generated::WorktreeListCmd;
        let (pool, _) = self.pool()?;
        let command = ClientCommand::WorktreeListCmd(WorktreeListCmd {
            project_id,
            sizes: None,
            r#type: WorktreeListCmd::TYPE.into(),
        });
        if !pool.worktree_on(&machine_id, &command) {
            return Err("The selected machine is not connected.".into());
        }
        Ok(())
    }

    /// Pin a worktree header action to its originating host.
    pub fn worktree_action(&self, machine_id: String, id: String, action: String) -> Result<String, String> {
        let (pool, _) = self.pool()?;
        let (request, command) = crate::worktree_action(id, &action)?;
        if !pool.worktree_on(&machine_id, &command) {
            return Err("The selected machine is not connected.".into());
        }
        Ok(request)
    }

    /// Probe a file on the selected session machine under its current grants.
    pub fn stat_file(&self, machine_id: String, path: String) -> Result<String, String> {
        let (pool, _) = self.pool()?;
        if !pool.connected_machines().contains(&machine_id) {
            return Err("The selected machine is not connected.".into());
        }
        let (id, command) = crate::stat_command(machine_id, path);
        SessionTransport::send(pool.as_ref(), &command);
        Ok(id)
    }

    /// Send project.add only to the selected machine. Its lifecycle event acknowledges the request.
    pub fn register_folder(&self, machine_id: String, path: String, request_id: String) -> Result<(), String> {
        use kax_protocol::generated::ProjectAddCmd;
        let (pool, _) = self.pool()?;
        if !pool.connected_machines().contains(&machine_id) {
            return Err("The selected machine is not connected.".to_owned());
        }
        SessionTransport::send(pool.as_ref(), &ClientCommand::ProjectAddCmd(ProjectAddCmd {
            machine_id, path, request_id: Some(request_id), parent_project_id: None,
            r#type: ProjectAddCmd::TYPE.to_owned(),
        }));
        Ok(())
    }

    /// Refresh sessions after attaching a folder to a workspace project.
    pub fn refresh_sessions(&self) -> Result<(), String> {
        let (pool, _) = self.pool()?;
        SessionTransport::send(pool.as_ref(), &ClientCommand::SessionList(SessionList {
            r#type: SessionList::TYPE.to_owned(),
        }));
        Ok(())
    }

    /// Registers the event callback receiving relay state, machine roster, presence,
    /// and E2E-decrypted `DaemonEvent` JSON frames.
    pub fn on_event(&mut self, callback: Callback<String>) {
        self.on_event_cb = Some(callback);
    }

    /// Save the selected account's next connection policy without changing a live pool.
    pub fn set_relay_only(&self, id: String, url: String, user: String, enabled: bool) -> Result<(), String> {
        kaxd::paths::set_account_relay_only(&resolve_state_dir(None), &id, &url, &user, enabled)
    }

    /// All online members must have an open data channel for the fleet badge.
    #[getter]
    pub fn peer_connected(&self) -> bool {
        self.active.as_ref().is_some_and(|a| a.pool.transport_info().mode == kax_transport::session_transport::TransportMode::P2p)
    }

    /// Live connection policy, independent of the preference for the next dial.
    #[getter]
    pub fn relay_only(&self) -> bool {
        self.active.as_ref().is_some_and(|a| a.pool.transport_info().relay_only)
    }

    /// Whether connected to a relay account.
    #[getter]
    pub fn is_connected(&self) -> bool {
        self.active.is_some()
    }

    /// The connected relay URL, or `null`.
    #[getter]
    pub fn relay_url(&self) -> Option<String> {
        self.active.as_ref().map(|a| a.relay_url.clone())
    }

    /// Connects to the selected saved account (or default active account), authenticates
    /// via Ed25519 challenge/verify, discovers remote machines, and dials online peers
    /// through `MultiMachineTransport` + `RelayTransportClient` with key pinning.
    pub async fn connect_account(
        this: Instance<Self>,
        account_id: Option<String>,
        state_dir: Option<String>,
    ) -> Result<String, String> {
        let prev = this.with_mut(|c| c.active.take());
        if let Some(prev) = prev {
            SessionTransport::close(prev.pool.as_ref()).await;
        }

        let dir: PathBuf = resolve_state_dir(state_dir.as_deref());
        let account = kaxd::paths::resolve_named_account(&dir, account_id.as_deref(), None)
            .map_err(|refusal| format!("{refusal}"))?;

        if account.secret_key.is_empty() {
            return Err(format!(
                "account {} has no signing key available on this machine",
                account.account_id
            ));
        }

        let http = Arc::new(DaemonHttpTransport::new());
        let rest = RelayRest::new(
            account.relay_url.clone(),
            account.user_id.clone(),
            account.public_key.clone(),
            account.secret_key.clone(),
            Arc::clone(&http) as Arc<dyn HttpTransport>,
        );

        let token = match rest.authenticate().await {
            Ok(token) => token,
            Err(err) => {
                return auth_failure(
                    err,
                    "relay authentication failed",
                    &account.relay_url,
                    &account.account_id,
                    &account.display_name,
                    &account.user_id,
                )
                .map(|value| value.to_string());
            }
        };

        let machines = fetch_relay_machines(http.as_ref(), &account.relay_url, &token).await?;

        let relay_url_for_factory = account.relay_url.clone();
        let identity = RelayIdentity {
            user_id: account.user_id.clone(),
            public_key: account.public_key.clone(),
            secret_key: account.secret_key.clone(),
        };
        let http_for_factory = Arc::clone(&http) as Arc<dyn HttpTransport>;
        let pins_path = dir.join("known_machines.json");

        let relay_only = account.relay_only;
        let (refusal, mut refused) = tokio::sync::watch::channel(None);
        let rest = rest.with_credential_refusal(refusal.clone());
        let mut pool_opts = MultiMachineTransportOptions::new(move |machine_id: &str| {
            let mut opts = RelayTransportClientOptions::new(
                relay_url_for_factory.clone(),
                machine_id.to_owned(),
                identity.clone(),
                Arc::clone(&http_for_factory),
            );
            opts.relay_only = relay_only;
            opts.credential_refusal = Some(refusal.clone());
            opts.enable_webrtc();
            opts.machine_key_pins = Some(Arc::new(FileMachineKeyPins::new(
                pins_path.clone(),
                relay_url_for_factory.clone(),
            )));
            RelayTransportClient::new(opts) as Arc<dyn SessionTransport>
        });

        pool_opts.relay_only = relay_only;
        pool_opts.client_hello = Some(ClientHello {
            name: account.display_name.clone(),
            protocol_version: Some(PROTOCOL_VERSION.to_owned()),
            supported_contribution_kinds: Some(
                kax_protocol::plugin_roster::all_contribution_kinds(),
            ),
            token: None,
            r#type: ClientHello::TYPE.to_owned(),
            user_id: account.user_id.clone(),
        });

        let pool = MultiMachineTransport::new(pool_opts);
        SessionTransport::connect(pool.as_ref())
            .await
            .map_err(|err| format!("relay multi-machine pool failed: {err}"))?;

        let (tx, mut rx) = mpsc::unbounded_channel::<RelaySignal>();
        let pending = this.with(|c| Arc::clone(&c.pending));

        let tx_event = tx.clone();
        let pending_event = Arc::clone(&pending);
        let event_sub = pool.on_machine_event(
            move |source, event| {
                match event {
                    DaemonEvent::FsListDirResult(res) => {
                        if let Some(waiter) = pending_event
                            .lock()
                            .expect("pending lock")
                            .list_dir
                            .remove(&res.request_id)
                        {
                            let _ = waiter.send(res.clone());
                        }
                    }
                    DaemonEvent::FsReadFileResult(res) if source == res.machine_id => {
                        let mut map = pending_event.lock().expect("pending lock");
                        let pending_entry = map.read_file.remove_entry(&res.request_id);
                        let pending_entry = pending_entry.and_then(|(id, entry)| {
                            if entry.machine_id == source {
                                Some(entry)
                            } else {
                                map.read_file.insert(id, entry);
                                None
                            }
                        });
                        drop(map);
                        if let Some(entry) = pending_entry {
                            if let Some(waiter) = entry.tx {
                                let response = assemble_read_response(res, entry.chunks, entry.image, entry.video);
                                let _ = waiter.send(Ok(response));
                            }
                        }
                    }
                    DaemonEvent::FsMkdirResult(res) if source == res.machine_id => {
                        if let Some(waiter) = pending_event.lock().expect("pending lock").mkdir.remove(&res.request_id) {
                            let _ = waiter.send(res.clone());
                        }
                    }
                    DaemonEvent::FsWriteFileResult(res) if source == res.machine_id => {
                        if let Some(waiter) = pending_event
                            .lock()
                            .expect("pending lock")
                            .write_file
                            .remove(&res.request_id)
                        {
                            let _ = waiter.send(res.clone());
                        }
                    }
                    DaemonEvent::ShellOpened(opened) => {
                        if let Some(req_id) = &opened.request_id {
                            if let Some(waiter) = pending_event
                                .lock()
                                .expect("pending lock")
                                .shell_open
                                .remove(req_id)
                            {
                                let _ = waiter.send(opened.terminal.clone());
                            }
                        }
                    }
                    DaemonEvent::ShellOutput(out) => {
                        if let Some(bytes) = base64_decode(&out.data_b64) {
                            let _ = tx_event.send(RelaySignal::EventJson(shell_data_event_json(
                                &out.terminal_id,
                                &bytes,
                                false,
                            )));
                        }
                        return;
                    }
                    DaemonEvent::ShellSnapshot(snap) => {
                        if let Some(bytes) = base64_decode(&snap.data_b64) {
                            let _ = tx_event.send(RelaySignal::EventJson(shell_data_event_json(
                                &snap.terminal_id,
                                &bytes,
                                true,
                            )));
                        }
                        return;
                    }
                    DaemonEvent::VcsStatusResult(res) => {
                        if let Some(waiter) = pending_event
                            .lock()
                            .expect("pending lock")
                            .vcs_status
                            .remove(&res.request_id)
                        {
                            let _ = waiter.send(res.clone());
                        }
                    }
                    DaemonEvent::VcsDiffResult(res) => {
                        if let Some(waiter) = pending_event
                            .lock()
                            .expect("pending lock")
                            .vcs_diff
                            .remove(&res.request_id)
                        {
                            let _ = waiter.send(res.clone());
                        }
                    }
                    _ => {}
                }

                // Preserve transport attribution even for an empty list or an error
                // with no machine identifier in its protocol payload.
                #[derive(serde::Serialize)]
                struct Attributed<'a> {
                    #[serde(rename = "sourceMachineId")]
                    source: &'a str,
                    #[serde(flatten)]
                    event: &'a DaemonEvent,
                }
                if let Ok(json) = serde_json::to_string(&Attributed { source, event }) {
                    let _ = tx_event.send(RelaySignal::EventJson(json));
                }
            },
        );

        let pending_bin = Arc::clone(&pending);
        let tx_bin = tx.clone();
        let binary_sub = SessionTransport::on_binary(
            pool.as_ref(),
            Arc::new(move |msg: &BinaryFrameMessage| match msg.header.r#type.as_str() {
                FS_READ_CHUNK => {
                    let mut map = pending_bin.lock().expect("pending lock");
                    if let Some(entry) = map.read_file.get_mut(&msg.header.request_id) {
                        if msg.header.machine_id.as_deref() == Some(entry.machine_id.as_str()) {
                            entry.append(msg.header.seq, &msg.payload);
                        }
                    }
                }
                SHELL_OUTPUT_TYPE | SHELL_SNAPSHOT_TYPE => {
                    let terminal_id = msg
                        .header
                        .request_id
                        .strip_prefix("shell:")
                        .unwrap_or(&msg.header.request_id);
                    let is_snapshot = msg.header.r#type == SHELL_SNAPSHOT_TYPE;
                    let _ = tx_bin.send(RelaySignal::EventJson(shell_data_event_json(
                        terminal_id,
                        &msg.payload,
                        is_snapshot,
                    )));
                }
                _ => {}
            }),
        );

        let tx_dial = tx.clone();
        let dial_sub = pool.on_machine_dial_change(move |change| {
            let payload = serde_json::json!({
                "type": "nsh.relay.dial",
                "machineId": change.machine_id,
                "failure": change.failure.as_ref().map(|f| serde_json::json!({
                    "attempts": f.attempts,
                    "reason": f.reason,
                    "retryAfter": f.retry_after,
                })),
            })
            .to_string();
            let _ = tx_dial.send(RelaySignal::EventJson(payload));
        });

        let tx_close = tx.clone();
        let close_sub = SessionTransport::on_close(
            pool.as_ref(),
            Arc::new(move |info| {
                let _ = tx_close.send(RelaySignal::Closed {
                    code: info.code.unwrap_or(1000),
                    reason: info.reason.clone().unwrap_or_default(),
                });
            }),
        );

        let this_pump = this.clone();
        let pump_pool = Arc::downgrade(&pool);
        let pump_refused = refused.clone();
        let pump_task = spawn(async move {
            while let Some(sig) = rx.recv().await {
                if this_pump.is_disposed() {
                    break;
                }
                match sig {
                    RelaySignal::EventJson(json) => {
                        let cb = this_pump.with(|c| c.on_event_cb.clone());
                        if let Some(cb) = cb {
                            cb.post(json);
                        }
                    }
                    RelaySignal::Closed { code, reason } => {
                        if pump_refused.borrow().is_some() {
                            break;
                        }
                        let cb = this_pump.with_mut(|c| {
                            let pool = pump_pool.upgrade()?;
                            if !Arc::ptr_eq(&c.active.as_ref()?.pool, &pool) {
                                return None;
                            }
                            c.active = None;
                            c.on_event_cb.clone()
                        });
                        if let Some(cb) = cb {
                            let payload = serde_json::json!({
                                "type": "nsh.relay.state",
                                "state": "disconnected",
                                "code": code,
                                "reason": reason,
                            })
                            .to_string();
                            cb.post(payload);
                        }
                        break;
                    }
                }
            }
        });

        roster::reconcile(&pool, &machines).await;

        // The per-machine sign-ins run after the account's initial verify.
        let initial_refusal = refused.borrow().clone();
        if let Some(error) = initial_refusal {
            pump_task.cancel();
            drop((close_sub, dial_sub));
            SessionTransport::close(pool.as_ref()).await;
            return auth_failure(
                error,
                "relay machine authentication failed",
                &account.relay_url,
                &account.account_id,
                &account.display_name,
                &account.user_id,
            )
            .map(|value| value.to_string());
        }

        let connection_id = uuid::Uuid::new_v4().to_string();
        let summary = serde_json::json!({
            "connected": true,
            "connectionId": connection_id,
            "accountId": account.account_id,
            "userId": account.user_id,
            "displayName": account.display_name,
            "relayUrl": account.relay_url,
            "machines": machines,
        })
        .to_string();

        this.with_mut(|c| {
            // Automatic socket retries mint independently of roster refresh.
            // A posted callback can outlive its connection, even for the same account.
            let owner = this.clone();
            let watched = Arc::downgrade(&pool);
            let credential_task = spawn(async move {
                if refused.changed().await.is_err() || owner.is_disposed() {
                    return;
                }
                let Some(error) = refused.borrow().clone() else {
                    return;
                };
                let Some(pool) = watched.upgrade() else {
                    return;
                };
                let Some((fleet, cb)) = owner.with_mut(|c| {
                    let active = c.active.as_ref()?;
                    if !Arc::ptr_eq(&active.pool, &pool) {
                        return None;
                    }
                    Some((c.active.take()?, c.on_event_cb.clone()))
                }) else {
                    return;
                };
                // Do not forward late events or a generic disconnect while closing.
                fleet._pump_task.cancel();
                drop((fleet._close_sub, fleet._dial_sub));
                if let Some(cb) = cb {
                    if let Ok(mut value) = auth_failure(
                        error,
                        "relay reconnect failed",
                        &fleet.relay_url,
                        &fleet.account_id,
                        &fleet.display_name,
                        &fleet.user_id,
                    ) {
                        value["type"] = "nsh.relay.refused".into();
                        value["connectionId"] = connection_id.into();
                        cb.post(value.to_string());
                    }
                }
                SessionTransport::close(pool.as_ref()).await;
            });
            c.active = Some(ActiveRelayFleet {
                archive: Arc::new(archive::Identity::new(&dir, &account)),
                enrol_account: (dir == kaxd::paths::default_config_dir())
                    .then(|| account.account_id.clone()),
                account_id: account.account_id,
                pool,
                http,
                rest,
                relay_url: account.relay_url,
                display_name: account.display_name,
                user_id: account.user_id,
                _event_sub: event_sub,
                _binary_sub: binary_sub,
                _close_sub: close_sub,
                _dial_sub: dial_sub,
                _pump_task: pump_task,
                _credential_task: credential_task,
            });
        });

        Ok(summary)
    }

    /// Sign out only the named membership after disconnect. The saved record
    /// supplies the destination and credentials; a stale UI selection is refused.
    pub async fn sign_out(
        this: Instance<Self>,
        account_id: String,
        relay_url: String,
        user_id: String,
    ) -> Result<bool, String> {
        if this.with(|c| c.active.is_some()) {
            return Err("Disconnect before signing out.".to_owned());
        }
        let dir = resolve_state_dir(None);
        let account = kaxd::paths::resolve_named_account(&dir, Some(&account_id), None)
            .map_err(|err| err.to_string())?;
        if account.relay_url != relay_url || account.user_id != user_id {
            return Err("The saved server identity changed.".to_owned());
        }
        let outcome = kaxd::sign_out::sign_out(&dir, &account, &DaemonHttpTransport::new())
            .await
            .map_err(|err| err.to_string())?;
        Ok(!matches!(outcome, kaxd::sign_out::Revocation::Failed(_)))
    }

    /// Disconnects cleanly from the relay multi-machine pool.
    pub async fn disconnect(this: Instance<Self>) -> Result<(), String> {
        let prev = this.with_mut(|c| c.active.take());
        if let Some(prev) = prev {
            SessionTransport::close(prev.pool.as_ref()).await;
        }
        Ok(())
    }

    /// An invited member supplies their own key instead of a workspace id.
    pub async fn enrol_machine(
        this: Instance<Self>,
        account_id: String,
        relay_url: String,
        workspace_id: Option<String>,
        trust: bool,
        key: Option<String>,
    ) -> Result<String, String> {
        let current = this.with(|client| client.active.as_ref().is_some_and(|a| {
            a.enrol_account.as_ref() == Some(&account_id) && a.relay_url == relay_url
        }));
        if !current {
            return Err("The connected account changed.".into());
        }
        tokio::task::spawn_blocking(move || {
            crate::enrol::add(&relay_url, &account_id, workspace_id.as_deref(), trust, key)
        }).await.map_err(|_| "Machine setup failed.".to_owned())?
    }

    /// Refreshes the remote machine roster via `GET /machines`, reconciles the
    /// `MultiMachineTransport` pool, and returns JSON `{ machines, connectedMachines }`.
    pub async fn refresh_machines(this: Instance<Self>) -> Result<String, String> {
        let (pool, http, rest, relay_url) = this.with(|c| {
            let active = c
                .active
                .as_ref()
                .ok_or_else(|| "not connected to a Kax relay".to_owned())?;
            Ok::<_, String>((
                Arc::clone(&active.pool),
                Arc::clone(&active.http),
                active.rest.clone(),
                active.relay_url.clone(),
            ))
        })?;

        let token = match rest.authenticate().await {
            Ok(token) => token,
            Err(err) => {
                // A slow refresh must never invalidate a replacement connection.
                let reply = this.with_mut(|c| {
                    let active = c
                        .active
                        .as_ref()
                        .filter(|a| Arc::ptr_eq(&a.pool, &pool))
                        .ok_or_else(|| "Relay connection changed.".to_owned())?;
                    let reply = auth_failure(
                        err,
                        "relay token refresh failed",
                        &relay_url,
                        &active.account_id,
                        &active.display_name,
                        &active.user_id,
                    )?;
                    c.active = None;
                    Ok::<_, String>(reply)
                })?;
                SessionTransport::close(pool.as_ref()).await;
                return Ok(reply.to_string());
            }
        };
        let machines = fetch_relay_machines(http.as_ref(), &relay_url, &token).await?;

        if !this.with(|c| c.active.as_ref().is_some_and(|a| Arc::ptr_eq(&a.pool, &pool))) {
            return Err("Relay connection changed.".to_owned());
        }
        roster::reconcile(&pool, &machines).await;

        Ok(serde_json::json!({
            "machines": machines,
            "connectedMachines": pool.connected_machines(),
        })
        .to_string())
    }

    /// Attaches to a remote session over E2E-encrypted relay frames.
    pub fn attach_session(&self, session_id: String, from_seq: i64) -> Result<(), String> {
        let (pool, _) = self.pool()?;
        SessionTransport::send(
            pool.as_ref(),
            &ClientCommand::SessionAttach(SessionAttach {
                from_seq,
                session_id,
                r#type: SessionAttach::TYPE.to_owned(),
            }),
        );
        Ok(())
    }

    /// Rename only the selected machine's copy of this chat.
    pub fn rename_session(&self, machine_id: String, session_id: String, name: String) -> Result<String, String> {
        let (pool, _) = self.pool()?;
        let (id, command) = crate::rename_command(session_id, name);
        if !pool.rename_session_on(&machine_id, command) {
            return Err("The selected machine is offline".into());
        }
        Ok(id)
    }

    /// File or restore only the selected machine's copy of this chat.
    pub fn set_done(&self, machine_id: String, session_id: String, done: bool) -> Result<String, String> {
        let (pool, _) = self.pool()?;
        let (id, command) = crate::done_command(session_id, done);
        if !pool.set_done_on(&machine_id, command) {
            return Err("The selected machine is offline".into());
        }
        Ok(id)
    }

    /// Sends a user message to a remote session.
    pub fn send_input(
        &self,
        session_id: String,
        text: String,
        steer: bool,
        mentions_json: String,
        effort: Option<String>,
        reply_language: Option<String>,
    ) -> Result<String, String> {
        let (pool, user_id) = self.pool()?;
        let client_msg_id = format!("nsh-{}", uuid::Uuid::new_v4());
        SessionTransport::send(
            pool.as_ref(),
            &ClientCommand::SessionInput(SessionInput {
                client_msg_id: client_msg_id.clone(),
                effort: crate::parse_effort(effort)?,
                mentions: crate::parse_mentions(&mentions_json)?,
                plugin_origin: None,
                queue_when_busy: true,
                reply_language: crate::parse_reply_language(reply_language)?,
                session_id,
                steer,
                text,
                r#type: SessionInput::TYPE.to_owned(),
                user_id,
            }),
        );
        Ok(client_msg_id)
    }

    /// Interrupts a remote session.
    pub fn interrupt_session(&self, session_id: String) -> Result<(), String> {
        let (pool, user_id) = self.pool()?;
        SessionTransport::send(
            pool.as_ref(),
            &ClientCommand::SessionInterrupt(SessionInterrupt {
                session_id,
                r#type: SessionInterrupt::TYPE.to_owned(),
                user_id,
            }),
        );
        Ok(())
    }

    /// Grant a session role to another viewer on the session's machine.
    pub fn grant_role(&self, session_id: String, user_id: String, role: String) -> Result<(), String> {
        let (pool, _) = self.pool()?;
        let command = crate::role_command(session_id, user_id, &role)?;
        SessionTransport::send(pool.as_ref(), &command);
        Ok(())
    }

    /// Schedule a repeated prompt on this session.
    pub fn set_loop(&self, session_id: String, prompt: String, seconds: f64) -> Result<(), String> {
        let command = crate::loop_command(session_id, prompt, seconds)?;
        let (pool, _) = self.pool()?;
        SessionTransport::send(pool.as_ref(), &command);
        Ok(())
    }

    /// Set the target state explicitly so retries never toggle a loop.
    pub fn set_loop_status(&self, session_id: String, status: String) -> Result<(), String> {
        let command = crate::loop_status_command(session_id, &status)?;
        let (pool, _) = self.pool()?;
        SessionTransport::send(pool.as_ref(), &command);
        Ok(())
    }

    /// Manage a held input as the authenticated relay user.
    pub fn queue_action(
        &self,
        session_id: String,
        action: String,
        queued_id: Option<String>,
    ) -> Result<(), String> {
        let (pool, user_id) = self.pool()?;
        let cmd = crate::queue_command(session_id, user_id, &action, queued_id)?;
        SessionTransport::send(pool.as_ref(), &cmd);
        Ok(())
    }

    /// Request a context operation as the authenticated relay user.
    pub fn context_control(&self, session_id: String, action: String) -> Result<String, String> {
        let (pool, user_id) = self.pool()?;
        let (id, cmd) = crate::context_command(session_id, user_id, &action)?;
        SessionTransport::send(pool.as_ref(), &cmd);
        Ok(id)
    }

    /// Frame diffs travel on the attributed event stream, with a smaller budget.
    pub fn section_diff(
        &self,
        session_id: String,
        target: String,
        max_bytes: i64,
    ) -> Result<String, String> {
        let (pool, _) = self.pool()?;
        let request_id = format!("section-diff-{}", uuid::Uuid::new_v4());
        let command = ClientCommand::VcsDiffCmd(VcsDiffCmd {
            request_id: request_id.clone(),
            session_id,
            target,
            file_offset: None,
            max_bytes: Some(max_bytes.clamp(1, 32 * 1024)),
            r#type: VcsDiffCmd::TYPE.to_owned(),
        });
        SessionTransport::send(pool.as_ref(), &command);
        Ok(request_id)
    }

    /// Read branch review requests and referenced issues for the selected session.
    pub fn vcs_remote(&self, session_id: String) -> Result<String, String> {
        let (pool, _) = self.pool()?;
        let request_id = format!("remote-{}", uuid::Uuid::new_v4());
        let command = ClientCommand::VcsRemoteCmd(VcsRemoteCmd {
            request_id: request_id.clone(),
            session_id,
            r#type: VcsRemoteCmd::TYPE.to_owned(),
        });
        SessionTransport::send(pool.as_ref(), &command);
        Ok(request_id)
    }

    /// Walk the daemon's normalized history by opaque cursor for Git panel evidence.
    pub fn git_history(
        &self,
        machine_id: String,
        session_id: String,
        before: Option<String>,
        budget: Option<i64>,
    ) -> Result<String, String> {
        let (pool, _) = self.pool()?;
        let request_id = format!("git-history-{}", uuid::Uuid::new_v4());
        let command = ClientCommand::SessionHistoryCmd(SessionHistoryCmd {
            request_id: request_id.clone(),
            machine_id,
            session_id,
            before,
            max_bytes: Some(budget.unwrap_or(48 * 1024).clamp(1, 48 * 1024)),
            max_lines: None,
            r#type: SessionHistoryCmd::TYPE.to_owned(),
        });
        SessionTransport::send(pool.as_ref(), &command);
        Ok(request_id)
    }

    /// Request this session's Git summary; the reply arrives on the event stream.
    pub fn vcs_summary(&self, session_id: String) -> Result<String, String> {
        let (pool, _) = self.pool()?;
        let request_id = format!("summary-{}", uuid::Uuid::new_v4());
        let command = ClientCommand::VcsSummaryCmd(VcsSummaryCmd {
            request_id: request_id.clone(),
            session_id,
            r#type: VcsSummaryCmd::TYPE.to_owned(),
        });
        SessionTransport::send(pool.as_ref(), &command);
        Ok(request_id)
    }

    /// Route a transcript search or cancellation to the machine on the request.
    pub fn search_history(&self, options: String) -> Result<(), String> {
        let (pool, _) = self.pool()?;
        SessionTransport::send(pool.as_ref(), &crate::search_command(&options)?);
        Ok(())
    }

    /// Stop only the named background task on its parent session.
    pub fn stop_subagent(&self, session_id: String, subagent_id: String) -> Result<(), String> {
        let (pool, user_id) = self.pool()?;
        SessionTransport::send(
            pool.as_ref(),
            &crate::stop_subagent_command(session_id, user_id, subagent_id),
        );
        Ok(())
    }

    /// Message or background one child through its parent on the selected relay.
    pub fn subagent_action(
        &self,
        session_id: String,
        action: String,
        target: String,
        text: String,
    ) -> Result<(), String> {
        let (pool, user_id) = self.pool()?;
        let command = crate::subagent_command(session_id, user_id, &action, target, text)?;
        SessionTransport::send(pool.as_ref(), &command);
        Ok(())
    }

    /// Manage the agent PTY on the selected host.
    pub fn agent_terminal(&self, machine_id: String, session_id: String, action: String, data: String) -> Result<(), String> {
        let (pool, _) = self.pool()?;
        let command = crate::terminal_command(session_id, &action, data)?;
        if !pool.agent_terminal_on(&machine_id, &command) {
            return Err("The selected machine is not connected.".into());
        }
        Ok(())
    }

    /// Send a shared turn action to the selected host.
    pub fn keyboard_action(&self, machine_id: String, session_id: String, action: String) -> Result<(), String> {
        let (pool, user_id) = self.pool()?;
        let command = crate::keyboard_command(session_id, user_id, &action)?;
        if !pool.keyboard_on(&machine_id, &command) {
            return Err("The selected machine is not connected.".into());
        }
        Ok(())
    }

    /// Request takeover of a confirmed occupied session, without overriding a keyboard lease.
    pub fn takeover_session(&self, session_id: String, kill: bool) -> Result<String, String> {
        let (pool, user_id) = self.pool()?;
        let (client_msg_id, command) = crate::takeover_command(session_id, user_id, kill);
        SessionTransport::send(pool.as_ref(), &command);
        Ok(client_msg_id)
    }

    /// Address history to the machine that owns the conversation.
    pub fn read_rounds(
        &self,
        machine_id: String,
        session_id: String,
        round_id: Option<String>,
        cursor: Option<String>,
    ) -> Result<String, String> {
        let (id, command) = crate::rounds_command(machine_id, session_id, round_id, cursor)?;
        let (pool, _) = self.pool()?;
        SessionTransport::send(pool.as_ref(), &command);
        Ok(id)
    }

    /// Read a window from a background task. No offset starts at the tail.
    pub fn read_task_output(
        &self,
        machine_id: String,
        session_id: String,
        task_id: String,
        offset: Option<f64>,
    ) -> Result<String, String> {
        let (id, cmd) = crate::task_output_command(machine_id, session_id, task_id, offset)?;
        let (pool, _) = self.pool()?;
        SessionTransport::send(pool.as_ref(), &cmd);
        Ok(id)
    }

    /// Keep the copy on the machine that owns the transcript.
    pub fn keep_copy(&self, session_id: String) -> Result<String, String> {
        let (pool, _) = self.pool()?;
        let (id, command) = crate::keep_copy_command(session_id);
        SessionTransport::send(pool.as_ref(), &command);
        Ok(id)
    }

    /// Unlock a suspended conversation after confirmation. Does not start a turn.
    pub fn resume_session(&self, session_id: String) -> Result<String, String> {
        let (pool, _) = self.pool()?;
        let (id, command) = crate::resume_command(session_id);
        SessionTransport::send(pool.as_ref(), &command);
        Ok(id)
    }

    /// Route prompt assistance to its configured machine.
    pub fn prompt_action(&self, raw: String) -> Result<String, String> {
        let (pool, _) = self.pool()?;
        let (id, command) = crate::assistance::command(&raw)?;
        SessionTransport::send(pool.as_ref(), &command);
        Ok(id)
    }

    /// Address the selected remote daemon's computer-use settings.
    pub fn computer_use(&self, machine_id: String, action: String, enabled: Option<bool>) -> Result<String, String> {
        let (pool, _) = self.pool()?;
        let (id, cmd) = crate::computer_use::command(machine_id, action, enabled)?;
        SessionTransport::send(pool.as_ref(), &cmd);
        Ok(id)
    }

    /// Address one remote daemon's Node runtime and return the request ID.
    pub fn machine_node(&self, machine_id: String, action: String, path: Option<String>, version: Option<String>) -> Result<String, String> {
        let (pool, _) = self.pool()?;
        let (id, cmd) = crate::machine_node::command(machine_id, action, path, version)?;
        SessionTransport::send(pool.as_ref(), &cmd);
        Ok(id)
    }

    /// Run a single provider configuration request on the selected machine.
    pub fn provider_auth(&self, machine_id: String, vendor: String, action: String) -> Result<String, String> {
        let (pool, _) = self.pool()?;
        let (id, cmd) = crate::provider_control::auth(machine_id, &vendor, action)?;
        SessionTransport::send(pool.as_ref(), &cmd);
        Ok(id)
    }

    /// Refresh a vendor's models or replace its versioned list on one relay machine.
    pub fn provider_models(&self, machine_id: String, vendor: String, edit: Option<String>) -> Result<String, String> {
        let (pool, _) = self.pool()?;
        let (id, cmd) = crate::provider_control::models(machine_id, &vendor, edit)?;
        SessionTransport::send(pool.as_ref(), &cmd);
        Ok(id)
    }

    /// Ask for the selected remote machine's update plan, or send its confirmed scope.
    pub fn provider_cli(&self, machine_id: String, vendor: String, confirmed: Option<String>) -> Result<String, String> {
        let (pool, _) = self.pool()?;
        let (id, cmd) = crate::provider_control::cli(machine_id, &vendor, confirmed)?;
        SessionTransport::send(pool.as_ref(), &cmd);
        Ok(id)
    }

    /// Change how one relay machine resolves a provider executable.
    pub fn provider_executable(&self, machine_id: String, vendor: String, method: String, path: Option<String>, version: Option<String>) -> Result<String, String> {
        let (pool, _) = self.pool()?;
        let (id, cmd) = crate::provider_control::executable(machine_id, &vendor, &method, path, version)?;
        SessionTransport::send(pool.as_ref(), &cmd);
        Ok(id)
    }

    /// Request a private provider account operation or a confirmed Codex restart.
    pub fn provider_control(&self, machine_id: String, action: String, vendor: String, value: Option<String>) -> Result<String, String> {
        let (pool, _) = self.pool()?;
        let (id, cmd) = crate::provider_control::command(machine_id, &action, &vendor, value)?;
        SessionTransport::send(pool.as_ref(), &cmd);
        Ok(id)
    }

    /// Address a daemon name read or versioned write to one remote machine.
    pub fn machine_name(&self, machine_id: String, name: Option<String>, version: Option<String>) -> Result<String, String> {
        let (pool, _) = self.pool()?;
        let (id, cmd) = crate::machine_name::command(machine_id, name, version)?;
        SessionTransport::send(pool.as_ref(), &cmd);
        Ok(id)
    }

    /// Discover a remote draft's commands on its selected machine.
    pub fn list_commands(&self, machine_id: String, vendor: String, cwd: String) -> Result<String, String> {
        let (pool, _) = self.pool()?;
        let (id, cmd) = crate::draft_commands(machine_id, vendor, cwd)?;
        SessionTransport::send(pool.as_ref(), &cmd);
        Ok(id)
    }

    /// Resolve outstanding provider checks on the draft's machine.
    pub fn probe_providers(&self, machine_id: String) -> Result<String, String> {
        let (pool, _) = self.pool()?;
        let (id, cmd) = crate::branch::probe_providers(machine_id);
        SessionTransport::send(pool.as_ref(), &cmd);
        Ok(id)
    }

    /// Read remote provider configuration without running a probe.
    pub fn read_providers(&self, machine_id: String) -> Result<String,String> {
        let (pool, _) = self.pool()?;
        let (id,cmd) = crate::branch::providers(machine_id);
        SessionTransport::send(pool.as_ref(), &cmd);
        Ok(id)
    }

    /// Change the profile in place without creating a second chat.
    pub fn switch_profile(&self, session_id: String, profile_id: String) -> Result<(),String> {
        let (pool, _) = self.pool()?;
        SessionTransport::send(pool.as_ref(), &crate::profile_rebind(session_id,profile_id));
        Ok(())
    }

    /// Launch the confirmed switch on the source machine.
    pub fn switch_provider(&self, options: String) -> Result<(),String> {
        let (pool, _) = self.pool()?;
        SessionTransport::send(pool.as_ref(), &crate::branch::switch(&options)?);
        Ok(())
    }

    /// Route a rewind to the machine that owns the prompt.
    pub fn rewind_session(&self, options: String) -> Result<(), String> {
        let (pool, _) = self.pool()?;
        SessionTransport::send(pool.as_ref(), &crate::branch::rewind(&options)?);
        Ok(())
    }

    /// Send the confirmed prompt to the continuation on the original machine.
    pub fn send_recovered(
        &self, machine_id: String, session_id: String, text: String, client_msg_id: String,
        effort: Option<String>, reply_language: Option<String>,
    ) -> Result<(), String> {
        let (pool, user_id) = self.pool()?;
        let cmd = crate::branch::recovered_input(
            session_id, text, client_msg_id, user_id, effort, reply_language,
        )?;
        if !pool.send_input_on(&machine_id, cmd) {
            return Err("The continuation machine is offline".into());
        }
        Ok(())
    }

    /// Route an export to its source or a branch to its chosen target.
    pub fn branch_session(&self, options: String, exporting: bool) -> Result<String, String> {
        let (pool, _) = self.pool()?;
        let (id, command) = crate::branch::command(&options, exporting)?;
        SessionTransport::send(pool.as_ref(), &command);
        Ok(id)
    }

    /// Switches the model for a remote session.
    pub fn set_model(&self, session_id: String, model: String) -> Result<(), String> {
        let (pool, _) = self.pool()?;
        SessionTransport::send(
            pool.as_ref(),
            &ClientCommand::SessionSetModel(SessionSetModel {
                model,
                session_id,
                r#type: SessionSetModel::TYPE.to_owned(),
            }),
        );
        Ok(())
    }

    /// Request a confirmed model restart without interrupting a remote turn.
    pub fn rebind_model(&self, session_id: String, model: String) -> Result<(), String> {
        let (pool, _) = self.pool()?;
        SessionTransport::send(pool.as_ref(), &crate::rebind(session_id, Some(model)));
        Ok(())
    }

    /// Re-query the remote roster, or reconnect through a confirmed restart.
    pub fn refresh_mcp(&self, session_id: String, restart: bool) -> Result<(), String> {
        let (pool, user_id) = self.pool()?;
        SessionTransport::send(pool.as_ref(), &crate::mcp_command(session_id, user_id, restart));
        Ok(())
    }

    /// Updates the permission mode (`ask` | `auto` | `bypass` | `plan`) for a remote session.
    pub fn set_permission_mode(&self, session_id: String, mode: String) -> Result<(), String> {
        let (pool, user_id) = self.pool()?;
        let parsed = parse_permission_mode(&mode)?;
        SessionTransport::send(
            pool.as_ref(),
            &ClientCommand::SessionSetPermissionMode(SessionSetPermissionMode {
                mode: parsed,
                session_id,
                r#type: SessionSetPermissionMode::TYPE.to_owned(),
                user_id,
            }),
        );
        Ok(())
    }

    /// Spawns a new session on a remote machine.
    pub fn spawn_session(&self, options: String) -> Result<String, String> {
        let (pool, _) = self.pool()?;
        dispatch_draft(&pool, &options)
    }

    /// Answers a permission request on a remote session.
    pub fn decide_permission(
        &self,
        machine_id: String,
        session_id: String,
        request_id: String,
        decision: String,
        scope: String,
    ) -> Result<(), String> {
        let (pool, user_id) = self.pool()?;
        let parsed_decision = match decision.as_str() {
            "allow" => PermissionDecisionDecision::Allow,
            "deny" => PermissionDecisionDecision::Deny,
            other => return Err(format!("invalid permission decision: {other}")),
        };
        let parsed_scope = match scope.as_str() {
            "once" => PermissionDecisionScope::Once,
            "session" => PermissionDecisionScope::Session,
            other => return Err(format!("invalid permission scope: {other}")),
        };
        if !pool.decide_permission_on(
            &machine_id,
            PermissionDecision {
                decision: parsed_decision,
                request_id,
                scope: parsed_scope,
                session_id,
                r#type: PermissionDecision::TYPE.to_owned(),
                user_id,
            },
        ) {
            return Err("The selected machine is offline.".into());
        }
        Ok(())
    }

    /// Reply to a structured question on the originating relay machine only.
    pub fn answer_question(
        &self,
        machine_id: String,
        session_id: String,
        request_id: String,
        payload: String,
    ) -> Result<(), String> {
        let (pool, user_id) = self.pool()?;
        let answer = super::question_answer(session_id, request_id, user_id, &payload)?;
        if !pool.answer_question_on(&machine_id, answer) {
            return Err("The selected machine is offline.".into());
        }
        Ok(())
    }

    /// Return only the locations the remote daemon makes available to the file picker.
    pub async fn browse_roots(this: Instance<Self>, machine_id: String) -> Result<String, String> {
        use kax_protocol::generated::FsRootsCmd;
        let (pool, _) = this.with(|c| c.pool())?;
        let request_id = format!("roots-{}", uuid::Uuid::new_v4());
        let cmd = FsRootsCmd {
            machine_id: machine_id.clone(),
            request_id: request_id.clone(),
            r#type: FsRootsCmd::TYPE.to_owned(),
        };
        let (tx, mut rx) = mpsc::channel(1);
        let _subscription = pool.on_machine_event(move |source, event| {
            if let DaemonEvent::FsRootsResult(result) = event {
                if source == machine_id && result.request_id == request_id {
                    let _ = tx.try_send(result.clone());
                }
            }
        });
        SessionTransport::send(pool.as_ref(), &ClientCommand::FsRootsCmd(cmd));
        let roots = tokio::time::timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS), rx.recv())
            .await
            .map_err(|_| "remote fs.roots timed out".to_owned())?
            .ok_or("remote fs.roots cancelled")?;
        serde_json::to_string(&roots).map_err(|err| err.to_string())
    }

    /// Lists a directory on a remote machine via `fs.listDir`.
    pub async fn list_dir(
        this: Instance<Self>,
        machine_id: String,
        path: String,
    ) -> Result<String, String> {
        let (pool, pending) = this.with(|c| {
            let (p, _) = c.pool()?;
            Ok::<_, String>((p, Arc::clone(&c.pending)))
        })?;
        let request_id = format!("rls-{}", uuid::Uuid::new_v4());
        let (tx, rx) = oneshot::channel();
        pending
            .lock()
            .expect("pending lock")
            .list_dir
            .insert(request_id.clone(), tx);

        SessionTransport::send(
            pool.as_ref(),
            &ClientCommand::FsListDirCmd(FsListDirCmd {
                machine_id,
                path,
                request_id: request_id.clone(),
                stat: Some(true),
                r#type: FsListDirCmd::TYPE.to_owned(),
            }),
        );

        let result = tokio::time::timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS), rx)
            .await
            .map_err(|_| {
                pending
                    .lock()
                    .expect("pending lock")
                    .list_dir
                    .remove(&request_id);
                "remote fs.listDir timed out".to_owned()
            })?
            .map_err(|_| "remote fs.listDir cancelled".to_owned())?;

        serde_json::to_string(&result).map_err(|e| e.to_string())
    }

    /// Reads a file from a remote machine via E2E-encrypted `fs.readFile`.
    pub async fn read_file(
        this: Instance<Self>,
        machine_id: String,
        path: String,
        image: bool,
    ) -> Result<String, String> {
        let (pool, pending) = this.with(|c| {
            let (p, _) = c.pool()?;
            Ok::<_, String>((p, Arc::clone(&c.pending)))
        })?;
        let request_id = format!("rrd-{}", uuid::Uuid::new_v4());
        let (tx, rx) = oneshot::channel();
        pending.lock().expect("pending lock").read_file.insert(
            request_id.clone(),
            PendingRead {
                machine_id: machine_id.clone(),
                video: image && crate::chat_video(&path),
                image,
                received: 0,
                chunks: BTreeMap::new(),
                next_fallback_seq: 0,
                tx: Some(tx),
            },
        );

        SessionTransport::send(
            pool.as_ref(),
            &ClientCommand::FsReadFileCmd(FsReadFileCmd {
                machine_id,
                path,
                request_id: request_id.clone(),
                r#type: FsReadFileCmd::TYPE.to_owned(),
            }),
        );

        let result = tokio::time::timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS), rx)
            .await
            .map_err(|_| {
                pending
                    .lock()
                    .expect("pending lock")
                    .read_file
                    .remove(&request_id);
                "remote fs.readFile timed out".to_owned()
            })?
            .map_err(|_| "remote fs.readFile cancelled".to_owned())??;

        serde_json::to_string(&result).map_err(|e| e.to_string())
    }

    /// Writes UTF-8 content back to a file on a remote machine via `fs.writeFile`.
    pub async fn write_file(
        this: Instance<Self>,
        machine_id: String,
        path: String,
        content: String,
    ) -> Result<String, String> {
        let (client, pending) = this.with(|c| {
            Ok::<_, String>((c.pool()?.0, Arc::clone(&c.pending)))
        })?;
        let result = crate::upload::write(client.as_ref(), &pending, &machine_id, &path, content.as_bytes(), true).await?;
        serde_json::to_string(&result).map_err(|e| e.to_string())
    }

    /// Stage a pending file on the chat's machine and return the path after the daemon confirms it.
    pub async fn upload_attachment(
        this: Instance<Self>,
        machine_id: String,
        cwd: String,
        name: String,
        encoded: String,
    ) -> Result<String, String> {
        let (client, pending) = this.with(|c| {
            Ok::<_, String>((c.pool()?.0, Arc::clone(&c.pending)))
        })?;
        crate::upload::attachment(client.as_ref(), &pending, &machine_id, &cwd, &name, &encoded).await
    }

    /// Opens a remote PTY shell via E2E-encrypted relay frames.
    pub async fn open_shell(
        this: Instance<Self>,
        cwd: Option<String>,
        cols: Option<i64>,
        rows: Option<i64>,
        project_id: Option<String>,
    ) -> Result<String, String> {
        let (pool, pending) = this.with(|c| {
            let (p, _) = c.pool()?;
            Ok::<_, String>((p, Arc::clone(&c.pending)))
        })?;
        let request_id = format!("rsh-{}", uuid::Uuid::new_v4());
        let (tx, rx) = oneshot::channel();
        pending
            .lock()
            .expect("pending lock")
            .shell_open
            .insert(request_id.clone(), tx);

        SessionTransport::send(
            pool.as_ref(),
            &ClientCommand::ShellOpen(ShellOpen {
                cols: Some(cols.unwrap_or(100)),
                cwd: cwd.filter(|s| !s.trim().is_empty()),
                project_id,
                request_id: Some(request_id.clone()),
                rows: Some(rows.unwrap_or(28)),
                r#type: ShellOpen::TYPE.to_owned(),
            }),
        );

        let info = tokio::time::timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS), rx)
            .await
            .map_err(|_| {
                pending
                    .lock()
                    .expect("pending lock")
                    .shell_open
                    .remove(&request_id);
                "remote shell.open timed out".to_owned()
            })?
            .map_err(|_| "remote shell.open cancelled".to_owned())?;

        SessionTransport::send(
            pool.as_ref(),
            &ClientCommand::ShellAttach(ShellAttach {
                binary: Some(true),
                target: shell_target(info.terminal_id.clone()),
                r#type: ShellAttach::TYPE.to_owned(),
            }),
        );

        serde_json::to_string(&info).map_err(|e| e.to_string())
    }

    /// Sends input to a remote PTY shell.
    pub fn send_shell_input(&self, terminal_id: String, data: String) -> Result<(), String> {
        let (pool, _) = self.pool()?;
        SessionTransport::send(
            pool.as_ref(),
            &ClientCommand::ShellInput(ShellInput {
                data_b64: base64_encode(data.as_bytes()),
                target: shell_target(terminal_id),
                r#type: ShellInput::TYPE.to_owned(),
            }),
        );
        Ok(())
    }

    /// Resizes a remote PTY shell.
    pub fn resize_shell(&self, terminal_id: String, cols: i64, rows: i64) -> Result<(), String> {
        let (pool, _) = self.pool()?;
        SessionTransport::send(
            pool.as_ref(),
            &ClientCommand::ShellResize(ShellResize {
                cols: cols.max(10),
                rows: rows.max(4),
                target: shell_target(terminal_id),
                r#type: ShellResize::TYPE.to_owned(),
            }),
        );
        Ok(())
    }

    /// Closes a remote PTY shell.
    pub fn close_shell(&self, terminal_id: String) -> Result<(), String> {
        let (pool, _) = self.pool()?;
        SessionTransport::send(
            pool.as_ref(),
            &ClientCommand::ShellClose(ShellClose {
                target: shell_target(terminal_id),
                r#type: ShellClose::TYPE.to_owned(),
            }),
        );
        Ok(())
    }

    /// Read one package icon from the selected remote machine.
    pub async fn plugin_icon(
        this: Instance<Self>,
        machine_id: String,
        plugin_id: String,
        path: String,
    ) -> Option<String> {
        let (client, _) = this.with(|c| c.pool()).ok()?;
        crate::plugins::icons::package(client.as_ref(), true, machine_id, plugin_id, path).await
    }

    /// Read an installed Summary frame from the selected machine.
    pub async fn section_document(this: Instance<Self>, machine: String, plugin: String, entry: String) -> Option<String> {
        let (client, _) = this.with(|c| c.pool()).ok()?;
        crate::plugins::section::document(client.as_ref(), true, machine, plugin, entry).await
    }

    /// Dispatch a host-bound Summary service request.
    pub fn section_call(&self, raw: String) -> Result<String, String> {
        let (id, cmd) = crate::plugins::section::command(&raw)?;
        let (pool, _) = self.pool()?;
        SessionTransport::send(pool.as_ref(), &cmd);
        Ok(id)
    }

    /// Read the installed UI Studio editor document.
    pub async fn studio_document(this: Instance<Self>, machine_id: String) -> Option<String> {
        let (client, _) = this.with(|c| c.pool()).ok()?;
        crate::plugins::studio::document(client.as_ref(), true, machine_id).await
    }

    /// Ask the selected UI Studio service for a read-only project operation.
    pub fn studio_read(&self, machine_id: String, root: String, method: String, payload: String) -> Result<String, String> {
        let (pool, _) = self.pool()?;
        let (id, cmd) = crate::plugins::studio::read(machine_id, root, method, payload)?;
        SessionTransport::send(pool.as_ref(), &cmd);
        Ok(id)
    }

    /// Send the approved Studio task with its plugin attribution.
    pub fn studio_task(&self, session_id: String, text: String, name: String, effort: Option<String>, language: Option<String>) -> Result<String, String> {
        let (pool, user_id) = self.pool()?;
        let (id, cmd) = crate::plugins::studio::task(user_id, session_id, text, name, effort, language)?;
        SessionTransport::send(pool.as_ref(), &cmd);
        Ok(id)
    }

    /// Fetch only the validated sprite pixels from the selected machine.
    pub async fn desktop_pet_sheet(this: Instance<Self>, machine_id: String) -> Option<String> {
        let (client, _) = this.with(|c| c.pool()).ok()?;
        crate::plugins::icons::pet_sheet(client.as_ref(), true, machine_id).await
    }

    /// Requests the plugin roster from a remote machine (`machine.plugins.read`).
    pub fn read_plugins(&self, machine_id: String) -> Result<(), String> {
        let (pool, _) = self.pool()?;
        SessionTransport::send(
            pool.as_ref(),
            &ClientCommand::MachinePluginsReadCmd(MachinePluginsReadCmd {
                machine_id,
                request_id: None,
                r#type: MachinePluginsReadCmd::TYPE.to_owned(),
            }),
        );
        Ok(())
    }

    /// Request a read-only preview from the remote machine's GitHub plugin.
    pub fn github_preview(&self, machine_id: String, session_id: String, href: String) -> Result<String, String> {
        let (pool, _) = self.pool()?;
        let (id, cmd) = crate::plugins::preview(machine_id, session_id, &href)?;
        SessionTransport::send(pool.as_ref(), &cmd);
        Ok(id)
    }

    /// Add a remote package or answer its permission question.
    pub fn plugin_action(&self, machine_id: String, raw: String) -> Result<String, String> {
        let (pool, _) = self.pool()?;
        let (id, cmd) = crate::plugins::command(machine_id, &raw, false)?;
        SessionTransport::send(pool.as_ref(), &cmd);
        Ok(id)
    }

    /// Requests remote VCS status over E2E-encrypted relay frames (`vcs.status`).
    pub async fn vcs_status(
        this: Instance<Self>,
        machine_id: String,
        root: String,
        ignored: Option<bool>,
    ) -> Result<String, String> {
        let (pool, pending) = this.with(|c| {
            let (p, _) = c.pool()?;
            Ok::<_, String>((p, Arc::clone(&c.pending)))
        })?;
        let request_id = format!("rvcss-{}", uuid::Uuid::new_v4());
        let (tx, rx) = oneshot::channel();
        pending
            .lock()
            .expect("pending lock")
            .vcs_status
            .insert(request_id.clone(), tx);

        SessionTransport::send(
            pool.as_ref(),
            &ClientCommand::VcsStatusRequest(VcsStatusRequest {
                ignored,
                machine_id,
                request_id: request_id.clone(),
                root,
                r#type: VcsStatusRequest::TYPE.to_owned(),
            }),
        );

        let result = tokio::time::timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS), rx)
            .await
            .map_err(|_| {
                pending
                    .lock()
                    .expect("pending lock")
                    .vcs_status
                    .remove(&request_id);
                "remote vcs.status timed out".to_owned()
            })?
            .map_err(|_| "remote vcs.status cancelled".to_owned())?;

        serde_json::to_string(&result).map_err(|e| e.to_string())
    }

    /// Requests remote VCS diff over E2E-encrypted relay frames (`vcs.diff`).
    pub async fn vcs_diff(
        this: Instance<Self>,
        session_id: String,
        target: Option<String>,
    ) -> Result<String, String> {
        let (pool, pending) = this.with(|c| {
            let (p, _) = c.pool()?;
            Ok::<_, String>((p, Arc::clone(&c.pending)))
        })?;
        let request_id = format!("rvcsd-{}", uuid::Uuid::new_v4());
        let (tx, rx) = oneshot::channel();
        pending
            .lock()
            .expect("pending lock")
            .vcs_diff
            .insert(request_id.clone(), tx);

        SessionTransport::send(
            pool.as_ref(),
            &ClientCommand::VcsDiffCmd(VcsDiffCmd {
                file_offset: None,
                max_bytes: None,
                request_id: request_id.clone(),
                session_id,
                target: target.unwrap_or_else(|| "working".to_owned()),
                r#type: VcsDiffCmd::TYPE.to_owned(),
            }),
        );

        let result = tokio::time::timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS), rx)
            .await
            .map_err(|_| {
                pending
                    .lock()
                    .expect("pending lock")
                    .vcs_diff
                    .remove(&request_id);
                "remote vcs.diff timed out".to_owned()
            })?
            .map_err(|_| "remote vcs.diff cancelled".to_owned())?;

        serde_json::to_string(&result).map_err(|e| e.to_string())
    }
}
