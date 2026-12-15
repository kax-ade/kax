use kax_protocol::generated::{
    BranchPoint, BranchSeed, BranchSeqSpace, BranchSide, ClientCommand, SessionBranch,
    SessionBranchExport, SessionInput, SessionRewind, SessionRewindAction,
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
    rewind_request_id: Option<String>,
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
    let rewind = opt.rewind_request_id.is_some();
    if rewind
        && (exporting
            || opt.at.is_some()
            || opt.seed.is_some()
            || opt.cwd.is_some()
            || opt.follow_up.is_some()
            || opt.source_machine_id.is_some()
            || opt.rewind_request_id.as_deref() == Some(""))
    {
        return Err("A rewind requires the frozen source and deferred input".into());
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
            defer_input: rewind.then_some(true),
            rewind_request_id: opt.rewind_request_id,
        })
    };
    Ok((id, cmd))
}

pub fn providers(machine_id: String) -> (String, ClientCommand) {
    use kax_protocol::generated::MachineProvidersReadCmd;
    let id = uuid::Uuid::new_v4().to_string();
    let cmd = MachineProvidersReadCmd {
        r#type: MachineProvidersReadCmd::TYPE.into(),
        request_id: Some(id.clone()),
        machine_id,
    };
    (id, ClientCommand::MachineProvidersReadCmd(cmd))
}

/// Draft preflight uses the daemon's cache, unlike a manual single-provider retest.
pub fn probe_providers(machine_id: String) -> (String, ClientCommand) {
    use kax_protocol::generated::MachineProvidersProbeCmd;
    let id = uuid::Uuid::new_v4().to_string();
    let cmd = MachineProvidersProbeCmd {
        r#type: MachineProvidersProbeCmd::TYPE.into(),
        request_id: Some(id.clone()),
        machine_id,
        force: None,
        vendors: None,
    };
    (id, ClientCommand::MachineProvidersProbeCmd(cmd))
}

/// A live provider switch always follows the latest cut on its own machine.
/// The caller persists the request ID before launch so a retry cannot fork twice.
pub fn switch(raw: &str) -> Result<ClientCommand, String> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Switch {
        request_id: String,
        machine_id: String,
        source_session_id: String,
        vendor: String,
        model: Option<String>,
        cwd: String,
    }
    let args: Switch = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    if args.request_id.is_empty()
        || args.machine_id.is_empty()
        || args.source_session_id.is_empty()
        || args.cwd.is_empty()
    {
        return Err("Missing provider switch destination".into());
    }
    Ok(ClientCommand::SessionBranch(SessionBranch {
        r#type: SessionBranch::TYPE.into(),
        request_id: args.request_id,
        machine_id: args.machine_id,
        source_session_id: args.source_session_id,
        source_machine_id: None,
        vendor: crate::parse_vendor(&args.vendor)?,
        model: args.model,
        cwd: Some(args.cwd),
        provider_switch: Some(true),
        defer_input: Some(true),
        at: None,
        seed: None,
        follow_up: None,
        rewind_request_id: None,
    }))
}

pub fn rewind(raw: &str) -> Result<ClientCommand, String> {
    let cmd: SessionRewind = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    let apply = cmd.action == SessionRewindAction::Apply;
    if cmd.r#type != SessionRewind::TYPE
        || cmd.machine_id.is_empty()
        || cmd.session_id.is_empty()
        || cmd.request_id.is_empty()
        || cmd.at.space != BranchSeqSpace::Live
        || cmd.at.side != BranchSide::User
        || cmd.at.seq < 0
        || apply != cmd.expected_version.is_some()
        || cmd
            .expected_version
            .as_ref()
            .is_some_and(|v| v.is_empty() || v.len() > 200)
        || cmd.file_selection.as_ref().is_some_and(|paths| {
            !apply
                || paths.len() > 4096
                || paths
                    .iter()
                    .any(|p| p.is_empty() || p.chars().count() > 512)
        })
    {
        return Err("Invalid rewind request".into());
    }
    Ok(ClientCommand::SessionRewind(cmd))
}

pub fn recovered_input(
    session_id: String,
    text: String,
    client_msg_id: String,
    user_id: String,
    effort: Option<String>,
    reply_language: Option<String>,
) -> Result<SessionInput, String> {
    if session_id.is_empty() || client_msg_id.is_empty() || text.trim().is_empty() {
        return Err("Invalid recovered input".into());
    }
    Ok(SessionInput {
        r#type: SessionInput::TYPE.into(),
        session_id,
        client_msg_id,
        user_id,
        text,
        effort: crate::parse_effort(effort)?,
        reply_language: crate::parse_reply_language(reply_language)?,
        mentions: vec![],
        plugin_origin: None,
        queue_when_busy: true,
        steer: false,
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn draft_check_uses_machine_defaults_without_forcing_a_turn() {
        let (id, cmd) = super::probe_providers("laptop".into());
        let wire = serde_json::to_value(cmd).unwrap();
        assert_eq!(wire["requestId"], id);
        assert_eq!(wire["machineId"], "laptop");
        assert_eq!(wire["type"], "machine.providers.probe");
        assert!(wire.get("force").is_none());
        assert!(wire.get("vendors").is_none());
    }

    #[test]
    fn switch_can_only_launch_an_empty_continuation() {
        let mut args = serde_json::json!({"requestId":"r","machineId":"m","sourceSessionId":"s","cwd":"/repo","vendor":"claude"});
        let cmd = super::switch(&args.to_string()).unwrap();
        let wire = serde_json::to_value(cmd).unwrap();
        assert_eq!(wire["requestId"], "r");
        assert_eq!(wire["providerSwitch"], true);
        assert_eq!(wire["deferInput"], true);
        args["followUp"] = "do not send".into();
        assert!(super::switch(&args.to_string()).is_err());
    }

    #[test]
    fn rewind_binds_the_preview_and_defers_continuation_input() {
        let mut request = serde_json::json!({"type":"session.rewind","machineId":"m","sessionId":"s",
            "requestId":"r","at":{"space":"live","seq":4,"side":"user"},"action":"apply"});
        assert!(super::rewind(&request.to_string()).is_err());
        request["expectedVersion"] = "token".into();
        let cmd = super::rewind(&request.to_string()).unwrap();
        assert_eq!(serde_json::to_value(cmd).unwrap(), request);
        let mut args = serde_json::json!({"machineId":"m","vendor":"codex","sourceSessionId":"s","rewindRequestId":"r"});
        let (_, cmd) = super::command(&args.to_string(), false).unwrap();
        assert_eq!(serde_json::to_value(cmd).unwrap()["deferInput"], true);
        args["followUp"] = "must not send".into();
        assert!(super::command(&args.to_string(), false).is_err());
    }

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
