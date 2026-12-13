use kax_protocol::generated::{
    BranchPoint, BranchSeed, BranchSeqSpace, ClientCommand, SessionBranch, SessionBranchExport,
};

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Options {
    machine_id: String,
    source_machine_id: Option<String>,
    source_session_id: String,
    vendor: String,
    model: Option<String>,
    at: Option<BranchPoint>,
    seed: Option<BranchSeed>,
    cwd: Option<String>,
    follow_up: Option<String>,
}

pub fn command(raw: &str, exporting: bool) -> Result<(String, ClientCommand), String> {
    let opt: Options = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    let vendor = crate::parse_vendor(&opt.vendor)?;
    if opt.machine_id.is_empty()
        || opt.source_session_id.is_empty()
        || opt.source_machine_id.as_deref() == Some("")
        || opt
            .at
            .as_ref()
            .is_some_and(|point| point.seq < 0 || point.space != BranchSeqSpace::Live)
    {
        return Err("Missing branch address or invalid message".into());
    }
    let id = format!("branch-{}", uuid::Uuid::new_v4());
    let cmd = if exporting {
        ClientCommand::SessionBranchExport(SessionBranchExport {
            r#type: SessionBranchExport::TYPE.into(),
            request_id: id.clone(),
            session_id: opt.source_session_id,
            machine_id: opt.machine_id,
            at: opt.at,
            vendor,
            model: opt.model,
        })
    } else {
        if opt.source_machine_id.is_some() != opt.seed.is_some()
            || (opt.seed.is_some() && opt.cwd.as_deref().unwrap_or("").trim().is_empty())
        {
            return Err("A remote branch requires an export and a target folder".into());
        }
        ClientCommand::SessionBranch(SessionBranch {
            r#type: SessionBranch::TYPE.into(),
            request_id: id.clone(),
            machine_id: opt.machine_id,
            source_session_id: opt.source_session_id,
            source_machine_id: opt.source_machine_id,
            at: opt.at,
            vendor,
            model: opt.model,
            seed: opt.seed,
            cwd: opt.cwd,
            follow_up: opt.follow_up,
            provider_switch: None,
            defer_input: None,
            rewind_request_id: None,
        })
    };
    Ok((id, cmd))
}

#[cfg(test)]
mod tests {
    #[test]
    fn normal_fork_cannot_suspend_or_rewind_the_source() {
        let mut args = serde_json::json!({"machineId":"m","vendor":"codex","sourceSessionId":"s"});
        for exporting in [false, true] {
            let (id, cmd) = super::command(&args.to_string(), exporting).unwrap();
            let wire = serde_json::to_value(cmd).unwrap();
            assert_eq!(wire["requestId"], id);
            assert_eq!(
                wire[if exporting {
                    "sessionId"
                } else {
                    "sourceSessionId"
                }],
                "s"
            );
            assert!(wire.get("providerSwitch").is_none());
            assert!(wire.get("rewindRequestId").is_none());
        }
        args["providerSwitch"] = true.into();
        assert!(super::command(&args.to_string(), false).is_err());
    }
}
