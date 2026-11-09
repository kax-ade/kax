//! The local owner's finite chat allowance and first text-only Gear Zero generation.
//! All paid admission and refund facts live in `gear_zero_allowance`, never frame storage.
use super::*;
use crate::{gear_zero_allowance as allowance, gear_zero_wallet as wallet};

pub(super) const GRANT_QUOTE: &str = "cadre-plugin-bridge.gearZero.allowance.quote";
pub(super) const GRANT_CONFIRM: &str = "cadre-plugin-bridge.gearZero.allowance.confirm";
const OPERATION: &str = "gemini.generate";
struct Grant {
    owner: String,
    credential: String,
    view: u64,
    scope: allowance::Scope,
    revision: u64,
    limit: u64,
    spent: u64,
    held: u64,
    expires: Instant,
}
pub(super) struct Generations {
    pub journal: allowance::Journal,
    grants: Mutex<HashMap<String, Grant>>,
}
impl Generations {
    pub fn new(state: &Path) -> Self {
        Self {
            journal: allowance::Journal::new(state),
            grants: Mutex::new(HashMap::new()),
        }
    }
    pub fn forget_owner(&self, owner: &str) {
        self.grants.lock().unwrap().retain(|_, q| q.owner != owner);
    }
    pub fn forget_connection(&self, prefix: &str) {
        self.grants
            .lock()
            .unwrap()
            .retain(|_, q| !q.owner.starts_with(prefix));
    }
    pub fn clear(&self) {
        self.grants.lock().unwrap().clear();
    }
}
pub(super) struct GenerationCall<'a> {
    pub call: &'a PluginCall,
    pub ctx: &'a dyn ReplyContext,
    pub generation: u64,
    pub owner: &'a str,
    pub view: Option<u64>,
    pub server: &'a str,
    pub credential: &'a str,
}
impl GenerationCall<'_> {
    fn check(&self, router: &Router, scope: &allowance::Scope) -> Result<()> {
        if let Some(view) = self.view {
            router.check(self.generation, self.owner, view)?;
        } else if !router.0.enabled.load(Ordering::SeqCst) || router.generation() != self.generation
        {
            return Err(fail("PLUGIN_DISABLED", "The plugin is disabled."));
        }
        if !self.ctx.invocation_active() {
            return Err(fail(
                "SESSION_ENDED",
                "The agent registration ended. No new generation can be admitted.",
            ));
        }
        if self.call.method != "generation.revoke" {
            router.same_credential(self.server, self.credential)?;
        }
        router
            .0
            .authorizer
            .check_session_root(&scope.session, &requester_of(self.ctx), &scope.root)
    }
}
pub(super) fn uncertain() -> StudioError {
    fail("GENERATION_UNCERTAIN", "This request was admitted and may have charged. Its reservation is retained. Cadre will not submit it again; read a known job or check Gear Zero before starting different work.")
}
fn expected_price(wallet: &Value) -> Result<u64> {
    wallet::coins(&wallet["prices"][OPERATION])
        .or_else(|| wallet::coins(&wallet["prices"]["image.generate"]))
        .ok_or_else(|| {
            fail(
                "PRICE_UNAVAILABLE",
                "Gear Zero did not name an image-generation price. Nothing was submitted.",
            )
        })
}
fn generation_input(params: &Value) -> Result<(&str, &str, u64)> {
    let id = string(params, "requestId")?;
    let prompt = params["prompt"]
        .as_str()
        .ok_or_else(|| fail("INVALID_PARAMS", "Supply a text prompt."))?;
    let cost = wallet::coins(&params["expectedCoinCost"]).ok_or_else(|| {
        fail(
            "INVALID_PARAMS",
            "Read the native generation quote and supply its exact expectedCoinCost.",
        )
    })?;
    if !allowance::request_id(id)
        || prompt.trim().is_empty()
        || prompt.chars().count() > 4000
        || prompt.len() > 16000
        || params
            .get("operation")
            .is_some_and(|operation| operation != OPERATION)
        || params
            .get("parameters")
            .is_some_and(|p| !p.as_object().is_some_and(|object| object.is_empty()))
        || [
            "inputId",
            "inputAssetId",
            "references",
            "sourceAssetId",
            "sourceJobId",
        ]
        .iter()
        .any(|key| params.get(key).is_some())
    {
        return Err(fail(
            "INVALID_PARAMS",
            "Only one text-only image request with an empty parameters object is supported.",
        ));
    }
    Ok((id, prompt, cost))
}
fn job_fields<'a>(
    value: &'a Value,
    request: &allowance::Request,
) -> Result<(&'a str, u64, &'a str, Option<&'a str>)> {
    let job = value["jobId"]
        .as_str()
        .filter(|id| allowance::resource_id(id, "genjob_"))
        .ok_or_else(uncertain)?;
    let cost = wallet::coins(&value["coinCost"])
        .filter(|cost| *cost == request.cost)
        .ok_or_else(uncertain)?;
    let status = value["status"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 64)
        .ok_or_else(uncertain)?;
    if value
        .get("requestId")
        .is_some_and(|id| id.as_str() != Some(request.request_id.as_str()))
    {
        return Err(uncertain());
    }
    let valid_asset = |id: &&str| allowance::resource_id(id, "genasset_");
    let asset = value["assetId"].as_str().filter(valid_asset).or_else(|| {
        value["assets"]
            .as_array()
            .filter(|assets| assets.len() <= 16)
            .and_then(|assets| {
                assets
                    .iter()
                    .find_map(|asset| asset["assetId"].as_str().filter(valid_asset))
            })
    });
    Ok((job, cost, status, asset))
}
impl Router {
    async fn generation_scope(
        &self,
        invocation: &GenerationCall<'_>,
        account: &str,
    ) -> Result<allowance::Scope> {
        let session = invocation
            .call
            .context
            .session_id
            .as_deref()
            .filter(|s| !s.is_empty() && s.len() <= 256)
            .ok_or_else(|| {
                fail(
                    "SESSION_REQUIRED",
                    "Open the Asset Library from the chat whose allowance you want to use.",
                )
            })?;
        let workspace = self
            .0
            .authorizer
            .resolve_context(
                &invocation.call.context,
                &requester_of(invocation.ctx),
                FsAccess::Write,
            )
            .await?;
        let root = Path::new(&workspace.root)
            .canonicalize()
            .map_err(|_| fail("WORKSPACE_CHANGED", "The chat workspace is unavailable."))?;
        let root = root
            .to_str()
            .filter(|root| root.len() <= 4096)
            .ok_or_else(|| {
                fail(
                    "WORKSPACE_CHANGED",
                    "The chat workspace cannot be represented safely.",
                )
            })?;
        let scope = allowance::Scope {
            server: invocation.server.into(),
            account: account.into(),
            session: session.into(),
            root: root.into(),
        };
        invocation.check(self, &scope)?;
        Ok(scope)
    }
    async fn generation_account(&self, server: &str, needs_generation: bool) -> Result<Value> {
        let account = self
            .0
            .client
            .api(server, "GET", "/me?libraryPurchases=1", None, true)
            .await?;
        wallet::require_billing(&account)?;
        if needs_generation
            && (account["capabilities"]["generatedAssets"]
                .as_u64()
                .unwrap_or(0)
                < 1
                || account["capabilities"]["assetGenerations"]
                    .as_u64()
                    .unwrap_or(0)
                    < 1)
        {
            return Err(fail(
                "SERVER_UPDATE_REQUIRED",
                "This Gear Zero environment does not expose asset generation.",
            ));
        }
        if needs_generation && account["canGenerateAssets"] != true {
            return Err(fail(
                "GENERATION_REQUIRED",
                "This account is not permitted to generate assets.",
            ));
        }
        Ok(account)
    }
    async fn generation_price(&self, server: &str) -> Result<(Value, u64)> {
        let capabilities = self
            .0
            .client
            .api(server, "GET", "/asset-generations/capabilities", None, true)
            .await?;
        if !capabilities["operations"]
            .as_array()
            .filter(|operations| operations.len() <= 256)
            .is_some_and(|operations| {
                operations.iter().any(|operation| {
                    operation["operation"] == OPERATION && operation["available"] == true
                })
            })
        {
            return Err(fail(
                "GENERATION_UNAVAILABLE",
                "This Gear Zero account does not list text-only image generation as available.",
            ));
        }
        let wallet = wallet::read(&self.0.client, server).await?;
        let price = expected_price(&wallet)?;
        Ok((wallet, price))
    }
    fn allowance_answer(&self, scope: &allowance::Scope, credential: &str) -> Result<Value> {
        let view = self.0.generations.journal.view(scope)?;
        let current = view.authorization.as_deref() == Some(digest(credential.as_bytes()).as_str());
        Ok(
            json!({"sessionId":scope.session,"accountId":scope.account,"server":scope.server,"authorizationCurrent":current,"allowance":view}),
        )
    }
    pub(super) async fn generation_answer(
        &self,
        invocation: GenerationCall<'_>,
        params: &Value,
    ) -> Result<Value> {
        let method = invocation.call.method.as_str();
        if method == "generation.revoke" {
            // Revocation can disable a retained account purse even while logged out; it never
            // waits for a provider request or increases the allowance.
            let account = string(params, "accountId")?;
            if account.len() > 256 {
                return Err(fail("INVALID_PARAMS", "Invalid account."));
            }
            let scope = self.generation_scope(&invocation, account).await?;
            let result = self.0.generations.journal.revoke(&scope)?;
            return Ok(json!({"revoked":true,"allowance":result}));
        }
        let _auth = self.0.auth_lock.lock().await;
        let account = self
            .generation_account(
                invocation.server,
                !matches!(method, "generation.allowance" | "generation.job"),
            )
            .await?;
        let account_id = wallet::require_billing(&account)?;
        let scope = self.generation_scope(&invocation, account_id).await?;
        match method {
            "generation.allowance" => self.allowance_answer(&scope, invocation.credential),
            "generation.capabilities" => {
                let (wallet, price) = self.generation_price(invocation.server).await?;
                invocation.check(self, &scope)?;
                Ok(
                    json!({"operation":OPERATION,"cost":price,"coins":wallet["coins"],"policyRevision":wallet["policyRevision"],"accountId":account_id,"sessionId":scope.session,"server":scope.server}),
                )
            }
            GRANT_QUOTE => {
                let view = invocation.view.ok_or_else(|| {
                    fail(
                        "OWNER_UI_REQUIRED",
                        "Use the chat allowance confirmation in the desktop UI.",
                    )
                })?;
                let limit = wallet::coins(&params["limit"])
                    .filter(|limit| *limit <= allowance::MAX_ALLOWANCE)
                    .ok_or_else(|| {
                        fail(
                            "INVALID_PARAMS",
                            "Choose a finite chat allowance from 0 to 200 coins.",
                        )
                    })?;
                let allowance = self.0.generations.journal.view(&scope)?;
                let wallet = wallet::read(&self.0.client, invocation.server).await?;
                invocation.check(self, &scope)?;
                let token = uuid::Uuid::new_v4().simple().to_string();
                let mut grants = self.0.generations.grants.lock().unwrap();
                grants.retain(|_, q| q.expires > Instant::now() && q.owner != invocation.owner);
                if grants.len() >= 64 {
                    return Err(fail("BUSY", "Allowance review is busy. Please retry."));
                }
                grants.insert(
                    token.clone(),
                    Grant {
                        owner: invocation.owner.into(),
                        credential: invocation.credential.into(),
                        view,
                        scope: scope.clone(),
                        revision: allowance.revision,
                        limit,
                        spent: allowance.spent,
                        held: allowance.held,
                        expires: Instant::now() + Duration::from_secs(90),
                    },
                );
                Ok(
                    json!({"token":token,"limit":limit,"spent":allowance.spent,"held":allowance.held,"remaining":limit.saturating_sub(allowance.spent+allowance.held),"coins":wallet["coins"],"revision":allowance.revision,"server":scope.server,"accountId":account_id,"accountName":account["name"],"sessionId":scope.session,"expiresIn":90}),
                )
            }
            GRANT_CONFIRM => {
                let view = invocation.view.ok_or_else(|| {
                    fail(
                        "OWNER_UI_REQUIRED",
                        "Use the desktop allowance confirmation.",
                    )
                })?;
                let grant = self.0.generations.grants.lock().unwrap().remove(string(params, "token")?).filter(|q| q.owner == invocation.owner && q.credential == invocation.credential && q.view == view && q.scope == scope && q.expires > Instant::now())
                    .ok_or_else(|| fail("QUOTE_EXPIRED", "The allowance review expired or its chat/account changed. Review it again."))?;
                wallet::read(&self.0.client, invocation.server).await?;
                self.generation_scope(&invocation, account_id).await?;
                if grant.expires <= Instant::now() {
                    return Err(fail(
                        "QUOTE_EXPIRED",
                        "The allowance review expired. Review it again.",
                    ));
                }
                invocation.check(self, &scope)?;
                self.0.generations.journal.set_limit(
                    &scope, grant.revision, grant.limit,
                    &digest(invocation.credential.as_bytes()),
                    |current| {
                        if grant.expires <= Instant::now() {
                            return Err(fail("QUOTE_EXPIRED", "The allowance review expired. Review it again."));
                        }
                        if current.spent != grant.spent || current.held != grant.held {
                            return Err(fail("ALLOWANCE_CHANGED", "Spending or pending holds changed during the review. Review the allowance again."));
                        }
                        invocation.check(self, &scope)
                    },
                )?;
                self.allowance_answer(&scope, invocation.credential)
            }
            "generation.submit" => {
                let (id, prompt, expected_cost) = generation_input(params)?;
                let fingerprint = digest(
                    &serde_json::to_vec(&json!([OPERATION, prompt, {}, expected_cost])).unwrap(),
                );
                if let Some(prior) = self.0.generations.journal.prior(&scope, id, &fingerprint)? {
                    return Ok(
                        json!({"request":prior,"replayed":false,"retained":true,"state":self.allowance_answer(&scope, invocation.credential)?}),
                    );
                }
                let view = self.0.generations.journal.view(&scope)?;
                if view.authorization.as_deref()
                    != Some(digest(invocation.credential.as_bytes()).as_str())
                {
                    return Err(fail("ALLOWANCE_REQUIRED", "Review a finite allowance for this chat and current account login before generating."));
                }
                let (wallet, price) = self.generation_price(invocation.server).await?;
                if price != expected_cost {
                    return Err(fail(
                        "PRICE_CHANGED",
                        "The generation price changed. Read the current quote before submitting.",
                    ));
                }
                if wallet["coins"].as_u64().unwrap() < price {
                    return Err(fail(
                        "NOT_ENOUGH_COINS",
                        "The Gear Zero balance does not cover this generation.",
                    ));
                }
                self.generation_scope(&invocation, account_id).await?;
                let pending = self.0.generations.journal.reserve(
                    &scope,
                    allowance::Request {
                        purse: scope.key(),
                        request_id: id.into(),
                        fingerprint,
                        revision: view.revision,
                        cost: price,
                        policy: wallet["policyRevision"].as_u64().unwrap(),
                        phase: allowance::Phase::Reserved,
                        prepared_at: chrono::Utc::now().to_rfc3339(),
                        job_id: None,
                        status: "reserved".into(),
                        asset_id: None,
                    },
                    wallet["coins"].as_u64().unwrap(),
                )?;
                if let Err(error) = self
                    .0
                    .generations
                    .journal
                    .dispatch(&scope, id, || invocation.check(self, &scope))
                {
                    // Only a still-Reserved entry may be released; a flush error may already
                    // have persisted Dispatched and must conservatively keep its hold.
                    let _ = self
                        .0
                        .generations
                        .journal
                        .cancel_before_dispatch(&scope, id);
                    return Err(error);
                }
                let value = self.0.client.api(invocation.server, "POST", "/asset-generations", Some(json!({"operation":OPERATION,"prompt":prompt,"parameters":{},"requestId":id,"expectedCoinCost":price})), true).await.map_err(|_| uncertain())?;
                let (job, cost, status, asset) = job_fields(&value, &pending)?;
                let request = self.0.generations.journal.settle(
                    &scope,
                    id,
                    allowance::Settlement {
                        job,
                        cost,
                        status,
                        asset,
                        refunded: false,
                    },
                )?;
                invocation.check(self, &scope)?;
                Ok(
                    json!({"request":request,"retained":false,"state":self.allowance_answer(&scope, invocation.credential)?}),
                )
            }
            "generation.job" => {
                let id = string(params, "requestId")?;
                let view = self.0.generations.journal.view(&scope)?;
                let request = view
                    .requests
                    .iter()
                    .find(|r| r.request_id == id)
                    .ok_or_else(|| {
                        fail(
                            "REQUEST_UNKNOWN",
                            "That request is not retained for this chat/account. No job was read.",
                        )
                    })?;
                let Some(job) = request.job_id.as_deref() else {
                    return Ok(
                        json!({"request":request,"unresolved":true,"state":self.allowance_answer(&scope, invocation.credential)?}),
                    );
                };
                let value = self
                    .0
                    .client
                    .api(
                        invocation.server,
                        "GET",
                        &format!("/asset-generations/{job}"),
                        None,
                        true,
                    )
                    .await?;
                invocation.check(self, &scope)?;
                let (returned_job, cost, status, asset) = job_fields(&value, request)?;
                if returned_job != job {
                    return Err(uncertain());
                }
                let request = self.0.generations.journal.settle(
                    &scope,
                    id,
                    allowance::Settlement {
                        job: returned_job,
                        cost,
                        status,
                        asset,
                        refunded: value["coinsRefunded"] == true,
                    },
                )?;
                Ok(
                    json!({"request":request,"state":self.allowance_answer(&scope, invocation.credential)?}),
                )
            }
            _ => Err(fail("UNKNOWN_METHOD", "Unknown generation operation.")),
        }
    }
}
