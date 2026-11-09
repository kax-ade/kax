//! Owner-reviewed Tripo Studio membership work, separate from Gear Zero coin custody.
mod auth;
mod client;
mod coins;
mod jobs;
mod journal;
mod vault;

use crate::{
    asset_studio::{StudioAuthorizer, StudioError},
    plugins::ServicePlugin,
};
use auth::Account;
use base64::Engine;
use cadre_fs::{is_relay_connection, requester_of, FsAccess, ReplyContext};
use cadre_protocol::generated::{PluginCall, Role};
use journal::{Job, Scope, Spec};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
type Error = StudioError;
type Result<T> = std::result::Result<T, Error>;
pub const PLUGIN_ID: &str = "cadre.tripo";
const REVIEW: &str = "cadre-plugin-bridge.tripo.review";
const AUTHORIZE: &str = "cadre-plugin-bridge.tripo.authorize";
const AUTH_START: &str = "cadre-plugin-bridge.tripo.auth.start";
const ADOPT_REVIEW: &str = "cadre-plugin-bridge.tripo.adopt.review";
const ADOPT: &str = "cadre-plugin-bridge.tripo.adopt.confirm";
const CANCEL: &str = "cadre-plugin-bridge.tripo.cancel";
fn fail(code: &str, message: &str) -> Error {
    StudioError::recoverable(code, message)
}
fn digest(bytes: &[u8]) -> String {
    crate::node_runtime::sha256_hex(bytes)
}
fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn text<'a>(p: &'a Value, key: &str) -> Result<&'a str> {
    p[key]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 4096)
        .ok_or_else(|| fail("INVALID_PARAMS", "Invalid Tripo request parameters."))
}
fn id(p: &Value) -> Result<&str> {
    let id = text(p, "id")?;
    uuid::Uuid::parse_str(id)
        .map_err(|_| fail("INVALID_PARAMS", "Choose a retained Tripo request."))?;
    Ok(id)
}
fn owner(call: &PluginCall, ctx: &dyn ReplyContext) -> String {
    format!(
        "{}:{}:{}",
        ctx.connection_id(),
        serde_json::to_string(&call.context).unwrap(),
        call.instance_id.as_deref().unwrap_or("service")
    )
}
#[derive(Clone)]
struct Review {
    owner: String,
    scope: Scope,
    account: String,
    revision: String,
    generation: u64,
    spec: Spec,
    id: String,
    expires: Instant,
    candidate: Option<(String, String)>,
}
#[derive(Clone)]
struct Approval {
    connection: String,
    scope: Scope,
    account: String,
    revision: String,
    generation: u64,
    expires: Instant,
}
struct Inner {
    authorizer: Arc<StudioAuthorizer>,
    auth: Arc<auth::Auth>,
    jobs: jobs::Jobs,
    enabled: AtomicBool,
    generation: AtomicU64,
    reviews: Mutex<HashMap<String, Review>>,
    approvals: Mutex<HashMap<String, Approval>>,
    coin_reviews: Mutex<HashMap<String, journal::CoinReceipt>>,
    coin_active: Mutex<HashMap<String, String>>,
}
#[derive(Clone)]
pub struct Router(Arc<Inner>);
impl Router {
    pub fn new(
        authorizer: StudioAuthorizer,
        state: &Path,
        http: Arc<crate::http::DaemonHttpTransport>,
    ) -> Self {
        let namespace = digest(state.to_string_lossy().as_bytes());
        Self::with_dependencies(
            authorizer,
            state,
            client::Client::new(http.clone()),
            Arc::new(vault::Keychain(namespace)),
            http,
        )
    }
    fn with_dependencies(
        authorizer: StudioAuthorizer,
        state: &Path,
        client: client::Client,
        vault: Arc<dyn vault::Vault>,
        download: Arc<dyn client::Download>,
    ) -> Self {
        Self(Arc::new(Inner {
            authorizer: Arc::new(authorizer),
            auth: Arc::new(auth::Auth::new(client, vault)),
            jobs: jobs::Jobs {
                journal: journal::Journal::new(state),
                download,
                running: tokio::sync::Mutex::new(()),
            },
            enabled: AtomicBool::new(false),
            generation: AtomicU64::new(0),
            reviews: Mutex::new(HashMap::new()),
            approvals: Mutex::new(HashMap::new()),
            coin_reviews: Mutex::new(HashMap::new()),
            coin_active: Mutex::new(HashMap::new()),
        }))
    }
    fn check(&self, ctx: &dyn ReplyContext, generation: u64) -> Result<()> {
        if !self.0.enabled.load(Ordering::SeqCst) || self.generation() != generation {
            return Err(fail("PLUGIN_DISABLED", "Tripo membership is disabled."));
        }
        if !ctx.invocation_active()
            || is_relay_connection(ctx.connection_id())
            || self.0.authorizer.role_of(&requester_of(ctx)) != Some(Role::Owner)
        {
            return Err(fail(
                "OWNER_UI_REQUIRED",
                "Tripo membership requires this machine's local owner connection.",
            ));
        }
        Ok(())
    }
    fn check_scope(
        &self,
        call: &PluginCall,
        ctx: &dyn ReplyContext,
        generation: u64,
        scope: &Scope,
        account: &Account,
        spec: Option<&Spec>,
    ) -> Result<()> {
        self.check(ctx, generation)?;
        self.0.auth.current(account.epoch)?;
        self.0
            .authorizer
            .check_session_root(&scope.session, &requester_of(ctx), &scope.root)?;
        scope.check()?;
        if call.context.session_id.as_deref() != Some(scope.session.as_str()) {
            return Err(fail("TRIPO_SCOPE_CHANGED", "Use the original native chat."));
        }
        if let Some(spec) = spec {
            if let Some(custody) = &spec.custody {
                crate::toolbox_custody::check(
                    Path::new(&scope.root),
                    &json!({"expectedToolboxCustody":custody}),
                )?;
            }
        }
        Ok(())
    }
    async fn scope(&self, call: &PluginCall, ctx: &dyn ReplyContext) -> Result<Scope> {
        let session = call.context.session_id.as_deref().ok_or_else(|| {
            fail(
                "WORKSPACE_REQUIRED",
                "Open Tripo membership from a writable native chat.",
            )
        })?;
        if ctx.agent_session().is_some_and(|native| native != session) {
            return Err(fail(
                "OWNER_UI_REQUIRED",
                "Agents may only use their own native chat's reviewed Tripo work.",
            ));
        }
        let workspace = self
            .0
            .authorizer
            .resolve(session, &requester_of(ctx), FsAccess::Write)
            .await?;
        let root = std::fs::canonicalize(workspace.root).map_err(|_| {
            fail(
                "TRIPO_SCOPE_CHANGED",
                "The native workspace is unavailable.",
            )
        })?;
        Scope::new(
            session,
            root.to_str().ok_or_else(|| {
                fail(
                    "TRIPO_SCOPE_CHANGED",
                    "The native workspace path is invalid.",
                )
            })?,
        )
    }
    fn store_review(&self, review: Review) -> Result<String> {
        let mut reviews = self.0.reviews.lock().unwrap();
        reviews.retain(|_, r| r.expires > Instant::now());
        if reviews.len() >= 64 {
            return Err(fail("TRIPO_BUSY", "Tripo review is busy. Retry shortly."));
        }
        let token = uuid::Uuid::new_v4().simple().to_string();
        reviews.insert(token.clone(), review);
        Ok(token)
    }
    fn take_review(
        &self,
        call: &PluginCall,
        ctx: &dyn ReplyContext,
        p: &Value,
        account: &Account,
        scope: &Scope,
        generation: u64,
    ) -> Result<Review> {
        let review = self
            .0
            .reviews
            .lock()
            .unwrap()
            .remove(text(p, "token")?)
            .ok_or_else(|| {
                fail(
                    "TRIPO_REVIEW_EXPIRED",
                    "Review this exact Tripo request again.",
                )
            })?;
        if review.owner != owner(call, ctx)
            || review.scope != *scope
            || review.account != account.id
            || review.revision != account.revision
            || review.generation != generation
            || review.expires <= Instant::now()
        {
            return Err(fail(
                "TRIPO_REVIEW_CHANGED",
                "The account, chat or request changed. Review again.",
            ));
        }
        self.check_scope(call, ctx, generation, scope, account, Some(&review.spec))?;
        Ok(review)
    }
    async fn answer(
        &self,
        call: &PluginCall,
        ctx: &dyn ReplyContext,
        generation: u64,
    ) -> Result<Value> {
        self.check(ctx, generation)?;
        if call.plugin_id != PLUGIN_ID
            || !matches!(
                call.contribution_id.as_str(),
                "cadre.tripo.editor" | "cadre.tripo.service"
            )
        {
            return Err(fail("UNKNOWN_METHOD", "Unknown Tripo contribution."));
        }
        let p = call.params.as_ref().cloned().unwrap_or_else(|| json!({}));
        if p.to_string().len() > 24000 {
            return Err(fail(
                "INVALID_PARAMS",
                "Tripo parameters exceed the native limit.",
            ));
        }
        let agent = ctx.agent_session().is_some();
        if agent
            && !matches!(
                call.method.as_str(),
                "readiness"
                    | "generation.submit"
                    | "jobs.list"
                    | "jobs.get"
                    | "jobs.refresh"
                    | "jobs.read"
            )
        {
            return Err(fail("OWNER_UI_REQUIRED","Only the local owner UI may connect accounts or approve Tripo credits and public output."));
        }
        if coins::is_host(&call.method) {
            return self.coin_answer(call, ctx, generation, &p).await;
        }
        if call.method == AUTH_START {
            if p["confirmed"] != true {
                return Err(fail(
                    "OWNER_UI_REQUIRED",
                    "Review account data handling in the desktop first.",
                ));
            }
            let answer = self.0.auth.start(text(&p, "email")?).await?;
            self.check(ctx, generation)?;
            return Ok(answer);
        }
        if call.method == "auth.finish" {
            let answer = self.0.auth.finish(text(&p, "code")?).await?;
            self.check(ctx, generation)?;
            return Ok(answer);
        }
        if call.method == "auth.logout" {
            self.0.reviews.lock().unwrap().clear();
            self.0.approvals.lock().unwrap().clear();
            return self.0.auth.logout().await;
        }
        if call.method == "readiness" {
            if agent {
                let scope = self.scope(call, ctx).await?;
                self.check(ctx, generation)?;
                scope.check()?;
            }
            let result = match self.0.auth.account().await {
                Err(e)
                    if !matches!(
                        e.code.as_str(),
                        "TRIPO_LOGIN_REQUIRED" | "TRIPO_EXPIRED" | "TRIPO_PLATFORM"
                    ) =>
                {
                    self.0.auth.identity().await
                }
                result => result,
            };
            self.check(ctx, generation)?;
            return match result {
                Ok(account) => {
                    if agent {
                        Ok(
                            json!({"ready":account.credits!=Some(0),"creditPriceKnown":false,"provider":"tripo-membership"}),
                        )
                    } else {
                        Ok(account.view())
                    }
                }
                Err(e)
                    if matches!(
                        e.code.as_str(),
                        "TRIPO_LOGIN_REQUIRED" | "TRIPO_EXPIRED" | "TRIPO_PLATFORM"
                    ) =>
                {
                    Ok(json!({"ready":false,"connected":false,"reason":e.message}))
                }
                Err(e) => Err(e),
            };
        }
        let scope = self.scope(call, ctx).await?;
        let account = self.0.auth.account().await?;
        self.check_scope(call, ctx, generation, &scope, &account, None)?;
        if call.method == REVIEW {
            let prompt = text(&p, "prompt")?.trim().to_owned();
            let faces = p["faces"].as_u64().unwrap_or(5000);
            if prompt.chars().count() > 1000
                || !(1000..=100000).contains(&faces)
                || p.get("faces").is_some_and(|v| v.as_u64().is_none())
                || p.get("keepPrivate").is_some_and(|v| !v.is_boolean())
            {
                return Err(fail(
                    "INVALID_PARAMS",
                    "Use a prompt of at most 1000 characters and 1000–100000 faces.",
                ));
            }
            let request = id(&p)?.to_owned();
            let keep_private = p["keepPrivate"] != false;
            let spec = Spec {
                prompt,
                faces,
                keep_private,
                public: account.public(keep_private),
                custody: p.get("expectedToolboxCustody").cloned(),
            };
            self.check_scope(call, ctx, generation, &scope, &account, Some(&spec))?;
            if account.credits == Some(0) {
                return Err(fail(
                    "TRIPO_CREDITS",
                    "The account currently has no Tripo credits.",
                ));
            }
            let token = self.store_review(Review {
                owner: owner(call, ctx),
                scope: scope.clone(),
                account: account.id.clone(),
                revision: account.revision.clone(),
                generation,
                spec: spec.clone(),
                id: request,
                expires: Instant::now() + Duration::from_secs(90),
                candidate: None,
            })?;
            return Ok(
                json!({"token":token,"account":account.view(),"prompt":spec.prompt,"faces":spec.faces,"public":spec.public,"root":scope.root,"sessionId":scope.session,"expiresIn":90}),
            );
        }
        if call.method == AUTHORIZE {
            let review = self.take_review(call, ctx, &p, &account, &scope, generation)?;
            if review.candidate.is_some() {
                return Err(fail(
                    "INVALID_PARAMS",
                    "This is an adoption review, not generation approval.",
                ));
            }
            if account.credits == Some(0) {
                return Err(fail(
                    "TRIPO_CREDITS",
                    "The account currently has no Tripo credits.",
                ));
            }
            let mut spec = review.spec;
            jobs::admit(&account, &spec)?;
            spec.public &= account.public(spec.keep_private);
            let job = Job {
                id: review.id.clone(),
                scope: scope.clone(),
                account: account.id.clone(),
                spec,
                status: "approved".into(),
                sent_at: 0,
                before: vec![],
                operator: None,
                project: None,
                export_operator: None,
                progress: 0,
                export_attempted: false,
                original: false,
                uncertain_charge: false,
                uncertain_export_charge: false,
                adopted: false,
                error: None,
                result_bytes: None,
                sha256: None,
            };
            self.0.jobs.journal.begin(job.clone())?;
            self.0.approvals.lock().unwrap().insert(
                job.id.clone(),
                Approval {
                    connection: ctx.connection_id().into(),
                    scope,
                    account: account.id,
                    revision: account.revision,
                    generation,
                    expires: review.expires,
                },
            );
            return Ok(job.view());
        }
        if call.method == "jobs.list" {
            let offset = p["historyOffset"].as_u64().unwrap_or(0) as usize;
            if offset > 256
                || !offset.is_multiple_of(8)
                || p.get("historyOffset").is_some_and(|v| v.as_u64().is_none())
            {
                return Err(fail("INVALID_PARAMS", "Choose a valid native job page."));
            }
            let jobs = self.0.jobs.journal.list(&scope, &account.id)?;
            return Ok(
                json!({"jobs":jobs.iter().rev().skip(offset).take(8).map(Job::view).collect::<Vec<_>>(),"next":if jobs.len()>offset+8 {Some(offset+8)}else{None},"total":jobs.len()}),
            );
        }
        let job = self.0.jobs.journal.get(&scope, &account.id, id(&p)?)?;
        self.check_scope(call, ctx, generation, &scope, &account, Some(&job.spec))?;
        let check = || self.check_scope(call, ctx, generation, &scope, &account, Some(&job.spec));
        match call.method.as_str() {
            "generation.submit" => {
                if job.status != "approved" {
                    return Ok(job.view());
                }
                let approved=self.0.approvals.lock().unwrap().get(&job.id).cloned().ok_or_else(||fail("TRIPO_APPROVAL_EXPIRED","Owner approval expired or the issuing connection closed. Cancel this unsent approval and review a new request."))?;
                let admission = || {
                    check()?;
                    if approved.scope != scope
                        || approved.account != account.id
                        || approved.revision != account.revision
                        || approved.generation != generation
                        || approved.expires <= Instant::now()
                        || (!agent && approved.connection != ctx.connection_id())
                        || !self.0.approvals.lock().unwrap().contains_key(&job.id)
                    {
                        return Err(fail(
                            "TRIPO_APPROVAL_EXPIRED",
                            "The original owner approval is no longer current.",
                        ));
                    }
                    Ok(())
                };
                let answer = self
                    .0
                    .jobs
                    .submit(&self.0.auth, &account, job.clone(), admission)
                    .await;
                if self
                    .0
                    .jobs
                    .journal
                    .get(&scope, &account.id, &job.id)?
                    .status
                    != "approved"
                {
                    self.0.approvals.lock().unwrap().remove(&job.id);
                }
                answer
            }
            "jobs.get" => Ok(job.view()),
            "jobs.refresh" => {
                self.0
                    .jobs
                    .refresh(
                        &self.0.auth,
                        &account,
                        job.clone(),
                        p["original"] == true,
                        check,
                    )
                    .await
            }
            "jobs.read" => {
                if job.status != "completed" {
                    return Err(fail(
                        "TRIPO_NOT_COMPLETE",
                        "Retrieve this provider output first.",
                    ));
                }
                let offset = p["offset"]
                    .as_u64()
                    .ok_or_else(|| fail("INVALID_PARAMS", "Choose a valid byte offset."))?
                    as usize;
                let bytes = self.0.jobs.journal.bytes(&job)?;
                if offset > bytes.len() {
                    return Err(fail("INVALID_PARAMS", "Byte offset exceeds this model."));
                }
                Ok(
                    json!({"offset":offset,"total":bytes.len(),"sha256":job.sha256,"base64":base64::engine::general_purpose::STANDARD.encode(&bytes[offset..bytes.len().min(offset+24576)])}),
                )
            }
            CANCEL => {
                let _lock = self.0.jobs.running.lock().await;
                let _operation = self.0.jobs.journal.operation()?;
                check()?;
                let mut current = self.0.jobs.journal.get(&scope, &account.id, &job.id)?;
                if current.status != "approved" {
                    return Err(fail("TRIPO_ALREADY_SENT","This task was sent or is uncertain. It cannot be cancelled or refunded locally."));
                }
                current.status = "failed".into();
                current.error = Some(
                    "Owner cancelled before provider dispatch; no generation was sent.".into(),
                );
                self.0.jobs.journal.update(&current)?;
                self.0.approvals.lock().unwrap().remove(&current.id);
                Ok(current.view())
            }
            "jobs.candidates" | ADOPT_REVIEW => {
                if !job.uncertain_charge || job.operator.is_some() {
                    return Err(fail("TRIPO_ADOPTION_INVALID","Only an uncertain task without a provider identity can inspect recovery candidates."));
                }
                let candidates = self.0.auth.client.newest(&account.jwt).await?;
                check()?;
                let candidates: Vec<Value> = candidates
                    .into_iter()
                    .filter(|v| {
                        v["at"]
                            .as_f64()
                            .is_some_and(|at| at >= job.sent_at.saturating_sub(10000) as f64)
                            && v["operator"]
                                .as_str()
                                .is_some_and(|op| !job.before.iter().any(|old| old == op))
                    })
                    .collect();
                if call.method == "jobs.candidates" {
                    return Ok(
                        json!({"candidates":candidates,"provenanceVerified":false,"newGenerationBlocked":true}),
                    );
                }
                let operator = text(&p, "operator")?;
                let project = text(&p, "project")?;
                if !candidates
                    .iter()
                    .any(|v| v["operator"] == operator && v["project"] == project)
                {
                    return Err(fail(
                        "TRIPO_ADOPTION_INVALID",
                        "This exact task is no longer a candidate on the original account.",
                    ));
                }
                let token = self.store_review(Review {
                    owner: owner(call, ctx),
                    scope,
                    account: account.id,
                    revision: account.revision,
                    generation,
                    spec: job.spec.clone(),
                    id: job.id.clone(),
                    expires: Instant::now() + Duration::from_secs(90),
                    candidate: Some((operator.into(), project.into())),
                })?;
                Ok(
                    json!({"token":token,"job":job.view(),"operator":operator,"project":project,"provenanceVerified":false,"newGenerationBlocked":true}),
                )
            }
            ADOPT => {
                let _lock = self.0.jobs.running.lock().await;
                let _operation = self.0.jobs.journal.operation()?;
                let review = self.take_review(call, ctx, &p, &account, &scope, generation)?;
                if review.id != job.id {
                    return Err(fail(
                        "TRIPO_ADOPTION_INVALID",
                        "The recovery request changed.",
                    ));
                }
                let (operator, project) = review.candidate.ok_or_else(|| {
                    fail(
                        "TRIPO_ADOPTION_INVALID",
                        "Review one exact original-account candidate first.",
                    )
                })?;
                let current = self.0.auth.client.newest(&account.jwt).await?;
                check()?;
                if !current
                    .iter()
                    .any(|v| v["operator"] == operator && v["project"] == project)
                {
                    return Err(fail(
                        "TRIPO_ADOPTION_INVALID",
                        "The selected account candidate changed.",
                    ));
                }
                let mut job = self.0.jobs.journal.get(&scope, &account.id, &job.id)?;
                if job.operator.is_some() || !job.uncertain_charge {
                    return Err(fail(
                        "TRIPO_ADOPTION_INVALID",
                        "This request already has a task identity.",
                    ));
                }
                job.operator = Some(operator);
                job.project = Some(project);
                job.status = "working".into();
                job.adopted = true;
                job.error=Some("Owner selected this output; its prompt/settings were not verified. The original charge remains uncertain and blocks new generation.".into());
                self.0.jobs.journal.update(&job)?;
                Ok(job.view())
            }
            _ => Err(fail("UNKNOWN_METHOD", "Unknown Tripo membership method.")),
        }
    }
}
impl ServicePlugin for Router {
    fn writes(&self, method: &str) -> Option<bool> {
        Some(!matches!(
            method,
            "readiness" | "jobs.get" | "jobs.list" | "jobs.read"
        ))
    }
    fn generation(&self) -> u64 {
        self.0.generation.load(Ordering::SeqCst)
    }
    fn set_enabled(&self, enabled: bool) {
        if self.0.enabled.swap(enabled, Ordering::SeqCst) != enabled {
            self.0.generation.fetch_add(1, Ordering::SeqCst);
            self.0.auth.invalidate();
        }
        if !enabled {
            self.0.reviews.lock().unwrap().clear();
            self.0.approvals.lock().unwrap().clear();
            self.0.coin_reviews.lock().unwrap().clear();
            self.0.coin_active.lock().unwrap().clear();
        }
    }
    fn on_disconnect(&self, connection: &str) {
        self.0
            .reviews
            .lock()
            .unwrap()
            .retain(|_, r| !r.owner.starts_with(&format!("{connection}:")));
        self.0
            .approvals
            .lock()
            .unwrap()
            .retain(|_, a| a.connection != connection);
        self.0
            .coin_reviews
            .lock()
            .unwrap()
            .retain(|_, r| r.connection != connection);
        self.0
            .coin_active
            .lock()
            .unwrap()
            .retain(|_, c| c != connection);
    }
    fn handle_authorized(
        &self,
        call: PluginCall,
        ctx: Arc<dyn ReplyContext>,
        generation: u64,
    ) -> futures::future::BoxFuture<'static, ()> {
        let router = self.clone();
        Box::pin(async move {
            let result = router.answer(&call, ctx.as_ref(), generation).await;
            crate::asset_studio::router::reply(ctx.as_ref(), &call, result);
        })
    }
    fn refuse(&self, ctx: &dyn ReplyContext, call: &PluginCall, message: &str) {
        crate::asset_studio::router::reply_unroutable(ctx, call, message);
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests;
