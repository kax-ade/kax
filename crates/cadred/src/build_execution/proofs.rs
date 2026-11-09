//! Fixed native capture readers and explicit owner-only vision admissions.
use super::{
    judge::{self, CaptureFact, Judgment, State},
    model::*,
    native::Activity,
    proof_join,
    router::{Router, Services},
};
use crate::{
    providers::ProvidersStore,
    web_preview::hidden_playtest::{HiddenReceipt, Store},
};
use cadre_fs::ReplyContext;
use cadre_protocol::generated::{PluginCall, Vendor};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, Mutex},
};
use tokio::sync::watch;
use uuid::Uuid;

pub(super) struct Proofs {
    pub store: Store,
    pub runner: judge::Runner,
    pub providers: Arc<ProvidersStore>,
    pub jobs: Mutex<HashMap<Uuid, watch::Sender<bool>>>,
}
impl Proofs {
    pub fn new(
        store: Store,
        registry: Arc<cadre_daemon::AdapterRegistry>,
        providers: Arc<ProvidersStore>,
    ) -> Self {
        Self {
            store,
            runner: judge::Runner::new(registry),
            providers,
            jobs: Mutex::new(HashMap::new()),
        }
    }
    pub fn stop(&self) {
        for cancel in self.jobs.lock().unwrap().values() {
            let _ = cancel.send(true);
        }
    }
}

fn associated(record: &Record, receipt: &HiddenReceipt) -> bool {
    if receipt.scope.owner_id != record.owner || receipt.scope.machine_id != record.machine_id {
        return false;
    }
    let root = Path::new(&receipt.scope.project_root);
    receipt.source.origin_root == receipt.scope.project_root
        && (root == record.root.canonical
            || record
                .integration
                .as_ref()
                .is_some_and(|t| root == t.worktree)
            || record.tasks.iter().any(|t| {
                t.session_id.is_some()
                    && t.session_id == receipt.scope.session_id
                    && t.thread
                        .as_ref()
                        .is_some_and(|thread| root == thread.worktree)
            }))
}
fn fact(store: &Store, receipt: &HiddenReceipt, frame: Uuid) -> Result<(CaptureFact, Vec<u8>)> {
    let frame = receipt
        .frames
        .iter()
        .find(|f| f.id == frame)
        .ok_or("Native capture frame is unavailable.")?;
    let commit = receipt.source.git_commit.clone().ok_or("This capture has no native exact-revision build proof. Observed HEAD is not derivation evidence.")?;
    let exact = receipt
        .source
        .exact_build
        .as_ref()
        .ok_or("Exact checkout build proof is unavailable.")?;
    if exact.requested_root != receipt.scope.project_root
        || receipt.source.origin_root != receipt.scope.project_root
        || exact.checkout_head != commit
        || exact.output_revision != receipt.source.revision
    {
        return Err("Exact checkout/build provenance does not match the capture.".into());
    }
    let full = serde_json::to_vec(&json!({"actions":receipt.actions,"observations":receipt.observations,"report":receipt.report})).map_err(|e| e.to_string())?;
    let observations = if full.len() <= 12_000 {
        String::from_utf8(full).map_err(|e| e.to_string())?
    } else {
        serde_json::to_string(&json!({"omitted":true,"reason":"Native action/observation content exceeds the image judge text bound. No gameplay score may be inferred from omitted records.","sha256":judge::sha(&full),"actions":receipt.actions.len(),"observations":receipt.observations.len()})).map_err(|e| e.to_string())?
    };
    let capture = CaptureFact {
        receipt_id: receipt.id,
        frame_id: frame.id,
        artifact_id: receipt.source.artifact_id,
        project_root: receipt.scope.project_root.clone(),
        origin_root: receipt.source.origin_root.clone(),
        input_tree: exact.input_tree.clone(),
        source_directory: receipt.source.directory.clone(),
        owner_id: receipt.scope.owner_id.clone(),
        machine_id: receipt.scope.machine_id.clone(),
        session_id: receipt.scope.session_id.clone(),
        git_commit: commit,
        source_sha256: receipt.source.revision.clone(),
        png_sha256: frame.sha256.clone(),
        bytes: frame.bytes,
        width: frame.width,
        height: frame.height,
        captured_at: frame.captured_at.to_string(),
        observations,
    };
    let bytes = store.hidden_frame(receipt.id, frame.id)?;
    capture.verify_png(&bytes)?;
    Ok((capture, bytes))
}
fn worker(record: &Record, services: &Services, receipt: &HiddenReceipt, task: Uuid) -> bool {
    let session = receipt.scope.session_id.as_deref();
    proof_join::worker(
        record,
        task,
        proof_join::ScreenScope {
            owner: &receipt.scope.owner_id,
            machine: &receipt.scope.machine_id,
            root: &receipt.scope.project_root,
            directory: &receipt.source.directory,
            session,
            native_running: session
                .is_some_and(|s| services.native.activity(s) == Activity::Running),
            receipt_running: receipt.state == "running",
            exact_checkout: receipt.source.exact_build.as_ref().is_some_and(|exact| {
                exact.requested_root == receipt.scope.project_root
                    && receipt.source.origin_root == receipt.scope.project_root
                    && receipt.source.git_commit.as_deref() == Some(exact.checkout_head.as_str())
                    && exact.output_revision == receipt.source.revision
            }),
        },
    )
}
fn id(value: &Value, key: &str) -> Result<Uuid> {
    value[key]
        .as_str()
        .and_then(|s| Uuid::parse_str(s).ok())
        .filter(|v| !v.is_nil())
        .ok_or_else(|| format!("Choose a native {key}."))
}

impl Router {
    pub(crate) fn with_proofs(
        mut self,
        store: Store,
        registry: Arc<cadre_daemon::AdapterRegistry>,
        providers: Arc<ProvidersStore>,
    ) -> Self {
        Arc::get_mut(&mut self.0)
            .expect("configure build proof readers before sharing the router")
            .proofs = Some(Proofs::new(store, registry, providers));
        self
    }
    pub(super) async fn proof_action(
        &self,
        services: &Arc<Services>,
        mut record: Record,
        call: &PluginCall,
        params: &Value,
        ctx: Arc<dyn ReplyContext>,
        generation: u64,
    ) -> Result<Value> {
        let proofs = self
            .0
            .proofs
            .as_ref()
            .ok_or("Native capture/judge integration is unavailable on this platform.")?;
        self.guard(&record, ctx.as_ref(), generation).await?;
        match call.method.as_str() {
            "proof.read" => {
                let captures = proofs
                    .store
                    .hidden_receipts()?
                    .into_iter()
                    .filter(|r| associated(&record, r))
                    .take(64)
                    .collect::<Vec<_>>();
                let mut workers = vec![];
                for task in &record.tasks {
                    if !matches!(task.role, TaskRole::Worker | TaskRole::Repair) {
                        continue;
                    }
                    if let Some(receipt) = captures
                        .iter()
                        .filter(|r| worker(&record, services, r, task.id))
                        .max_by_key(|r| r.started_at)
                    {
                        if let Some(frame) = receipt.latest_frame {
                            workers.push(json!({"taskId":task.id,"receiptId":receipt.id,"frameId":frame,"sourceSha256":receipt.source.revision}));
                        }
                    }
                }
                let captures = captures.iter().map(|r| json!({"id":r.id,"state":r.state,"scope":r.scope,"source":r.source,"frames":r.frames,"latestFrame":r.latest_frame})).collect::<Vec<_>>();
                return Ok(
                    json!({"version":1,"source":"native-capture","runId":record.id,"revision":record.revision,"captures":captures,"workers":workers,"totals":record.judgments.iter().map(|j|json!({"id":j.id,"total":j.appraisal.as_ref().and_then(|a|a.total())})).collect::<Vec<_>>(),"judgments":record.judgments}),
                );
            }
            "proof.frame" | "proof.play" => {
                let receipt = proofs.store.hidden_receipt(id(params, "receiptId")?)?;
                if !associated(&record, &receipt) {
                    return Err("This native receipt belongs to another build context.".into());
                }
                if call.method == "proof.play" {
                    if let Some(frame) = receipt.frames.first() {
                        let _ = fact(&proofs.store, &receipt, frame.id)?;
                    } else {
                        return Err("Native build has no retained capture frame.".into());
                    }
                    let commit = receipt
                        .source
                        .git_commit
                        .as_deref()
                        .ok_or("This capture does not prove an exact build revision.")?;
                    if !proof_join::version(&record, commit) {
                        return Err(
                            "This captured revision is outside the retained native build versions."
                                .into(),
                        );
                    }
                    // Integrity is checked before handing the opaque receipt to the fixed host.
                    let capture = proofs.store.hidden_playable(receipt.id)?;
                    if capture.info().revision != receipt.source.revision {
                        return Err("Frozen playable source changed.".into());
                    }
                    return Ok(
                        json!({"runId":record.id,"receiptId":receipt.id,"artifactId":receipt.source.artifact_id,"gitCommit":commit,"sourceSha256":receipt.source.revision,"workspacePath":receipt.scope.project_root,"sessionId":receipt.scope.session_id}),
                    );
                }
                let frame_id = id(params, "frameId")?;
                if params.get("taskId").is_some()
                    && (!worker(&record, services, &receipt, id(params, "taskId")?)
                        || receipt.latest_frame != Some(frame_id))
                {
                    return Err(
                        "This task/game is no longer running with that exact latest native frame."
                            .into(),
                    );
                }
                use base64::Engine as _;
                let bytes = proofs.store.hidden_frame(receipt.id, frame_id)?;
                return Ok(
                    json!({"receiptId":receipt.id,"frameId":frame_id,"sha256":judge::sha(&bytes),"png":base64::engine::general_purpose::STANDARD.encode(bytes)}),
                );
            }
            _ => {}
        }
        self.guard(&record, ctx.as_ref(), generation).await?;
        if params["revision"].as_u64() != Some(record.revision) {
            return Err("Build changed; refresh before accepting a vision request.".into());
        }
        if call.method == "judge.quote" {
            if record.judgments.len() >= judge::MAX_JUDGMENTS {
                return Err(
                    "The retained judge ledger is full. Existing provenance was kept.".into(),
                );
            }
            let target = proofs
                .store
                .hidden_receipt(id(params, "targetReceiptId")?)?;
            let build = proofs.store.hidden_receipt(id(params, "buildReceiptId")?)?;
            if !associated(&record, &target) || !associated(&record, &build) {
                return Err(
                    "Choose native target/build captures from this exact build context.".into(),
                );
            }
            let (target, _) = fact(&proofs.store, &target, id(params, "targetFrameId")?)?;
            let (build, _) = fact(&proofs.store, &build, id(params, "buildFrameId")?)?;
            if !proof_join::capture(&record, &build) {
                return Err("Native build capture does not match a retained exact version and source custody.".into());
            }
            let model = params["model"]
                .as_str()
                .ok_or("Choose an explicit Claude vision model.")?
                .to_owned();
            let rubric = params["rubric"]
                .as_str()
                .ok_or("Choose bounded judging instructions.")?
                .to_owned();
            let quote = Judgment::quote(
                self.0.runtime,
                model,
                proofs.providers.version(Vendor::Claude),
                rubric,
                target,
                build,
            )?;
            let revision = record.revision;
            record.judgments.push(quote);
            record.event(
                "Quoted one exact native-image vision appraisal. No provider turn started.",
            )?;
            let _serial = self.0.serial.lock().await;
            services.store.save(&record, Some(revision))?;
            return serde_json::to_value(record).map_err(|e| e.to_string());
        }
        let judge_id = id(params, "judgeId")?;
        if call.method == "judge.cancel" {
            if !record
                .judgments
                .iter()
                .any(|j| j.id == judge_id && j.state == State::Running)
            {
                return Err("This judge is not running.".into());
            }
            let jobs = proofs.jobs.lock().unwrap();
            let cancel = jobs.get(&judge_id).ok_or(
                "This judge has no current native process custody; refresh its interrupted state.",
            )?;
            let _ = cancel.send(true);
            return serde_json::to_value(record).map_err(|e| e.to_string());
        }
        if call.method != "judge.start" {
            return Err("Unknown native proof action.".into());
        }
        let judgment = record
            .judgments
            .iter_mut()
            .find(|j| j.id == judge_id)
            .ok_or("Vision quote is unavailable.")?;
        if judgment.state != State::Quoted
            || judgment.runtime != self.0.runtime
            || params["promptSha256"].as_str() != Some(&judgment.prompt_sha256)
            || params["confirmation"].as_str() != Some("I accept this exact paid vision appraisal")
            || judgment.provider_version != proofs.providers.version(Vendor::Claude)
        {
            return Err("Vision quote changed, expired with the daemon, or was already spent. Review a fresh request.".into());
        }
        let (target, target_bytes) = fact(
            &proofs.store,
            &proofs.store.hidden_receipt(judgment.target.receipt_id)?,
            judgment.target.frame_id,
        )?;
        let (build, build_bytes) = fact(
            &proofs.store,
            &proofs.store.hidden_receipt(judgment.build.receipt_id)?,
            judgment.build.frame_id,
        )?;
        if target != judgment.target || build != judgment.build {
            return Err("Native captures changed after consent. Review a new quote.".into());
        }
        let slot = proofs.runner.slot()?;
        judgment.state = State::Running;
        let job = judgment.clone();
        let revision = record.revision;
        record.event("Accepted one isolated tool-free Claude vision turn with exact native PNG bytes. Input will not be replayed.")?;
        let (cancel, receiver) = watch::channel(false);
        {
            let _serial = self.0.serial.lock().await;
            self.guard(&record, ctx.as_ref(), generation).await?;
            #[cfg(test)]
            {
                let boundary = self.0.judge_boundary.lock().unwrap().take();
                if let Some((reached, released)) = boundary {
                    reached.notify_one();
                    released.notified().await;
                }
            }
            // Disable flips the atomic fence before taking this same jobs lock. Either
            // admission observes disable, or disable subsequently cancels this job.
            let mut jobs = proofs.jobs.lock().unwrap();
            if !self.0.enabled.load(std::sync::atomic::Ordering::SeqCst)
                || self.0.generation.load(std::sync::atomic::Ordering::SeqCst) != generation
            {
                return Err("Game Build was disabled; vision admission is stopped.".into());
            }
            services.store.save(&record, Some(revision))?;
            jobs.insert(judge_id, cancel);
        }
        let router = self.clone();
        let services = services.clone();
        let run_id = record.id;
        tokio::spawn(async move {
            let Some(proofs) = router.0.proofs.as_ref() else {
                return;
            };
            let result = proofs
                .runner
                .run(job, [target_bytes, build_bytes], receiver, slot)
                .await;
            let _serial = router.0.serial.lock().await;
            let saved = (|| -> Result<()> {
                let mut record = services.store.read(run_id)?;
                let revision = record.revision;
                let entry = record
                    .judgments
                    .iter_mut()
                    .find(|j| j.id == judge_id)
                    .ok_or("Running judge disappeared.")?;
                if entry.state != State::Running || entry.runtime != router.0.runtime {
                    return Err("Judge completion fence changed; no result overwritten.".into());
                }
                *entry = result;
                record.event("Native vision turn settled. Appraisal and uncertainty retain exact image/prompt/provider provenance.")?;
                services.store.save(&record, Some(revision))
            })();
            if let Err(error) = saved {
                eprintln!("cadred: native judge completion not published: {error}");
            }
            proofs.jobs.lock().unwrap().remove(&judge_id);
        });
        serde_json::to_value(record).map_err(|e| e.to_string())
    }
}
