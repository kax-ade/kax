use kax_protocol::generated::{
    ClientCommand, SessionSpawn, SpawnArgs, SpawnTarget, SpawnTargetProject,
};

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Draft {
    machine_id: String,
    project_id: String,
    org_project_id: Option<String>,
    checkout_id: Option<String>,
    vendor: String,
    model: Option<String>,
    permission_mode: Option<String>,
}

/// Local and relay drafts both address a registered folder on one host. The
/// daemon resolves its cwd. Only the checkout's own attribution pair can pass
/// through to the open-ended adapter arguments.
pub fn command(raw: &str) -> Result<(String, ClientCommand), String> {
    let draft: Draft = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    if draft.machine_id.trim().is_empty() || draft.project_id.trim().is_empty() {
        return Err("Choose a registered project folder.".into());
    }
    let mut extra = std::collections::BTreeMap::new();
    match (draft.checkout_id, draft.org_project_id) {
        (None, None) => {}
        (Some(checkout), Some(project))
            if !checkout.trim().is_empty() && !project.trim().is_empty() =>
        {
            extra.insert("checkoutId".into(), checkout.into());
            extra.insert("orgProjectId".into(), project.into());
        }
        _ => return Err("Choose a current checkout in this workspace.".into()),
    }
    let request_id = format!("spawn-{}", uuid::Uuid::new_v4());
    let command = ClientCommand::SessionSpawn(SessionSpawn {
        args: SpawnArgs {
            adapter_id: None,
            cols: None,
            endpoint: None,
            env: None,
            mcp_servers: None,
            mode: None,
            model: draft
                .model
                .filter(|m| !m.trim().is_empty() && m.trim() != "default"),
            permission_mode: draft
                .permission_mode
                .as_deref()
                .map(str::trim)
                .filter(|mode| !mode.is_empty())
                .map(crate::parse_permission_mode)
                .transpose()?,
            profile_id: None,
            rows: None,
            extra,
        },
        conversation_id: None,
        cwd: None,
        machine_id: draft.machine_id,
        request_id: Some(request_id.clone()),
        target: Some(SpawnTarget::SpawnTargetProject(SpawnTargetProject {
            kind: SpawnTargetProject::KIND.into(),
            project_id: draft.project_id,
        })),
        r#type: SessionSpawn::TYPE.into(),
        vendor: crate::parse_vendor(&draft.vendor)?,
    });
    Ok((request_id, command))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn shared_draft_targets_the_daemon_folder_and_files_under_its_checkout() {
        let (id,cmd)=command(r#"{"machineId":"host","projectId":"child","vendor":"codex","model":"gpt","permissionMode":"ask","orgProjectId":"org","checkoutId":"checkout"}"#).unwrap();
        assert_eq!(
            serde_json::to_value(cmd).unwrap(),
            json!({
                "type":"session.spawn","machineId":"host","vendor":"codex","requestId":id,
                "target":{"kind":"project","projectId":"child"},
                "args":{"model":"gpt","permissionMode":"ask","orgProjectId":"org","checkoutId":"checkout"}
            })
        );
    }

    #[test]
    fn personal_drafts_omit_default_model_and_reject_partial_checkout_or_path_override() {
        let mut draft =
            json!({"machineId":"local","projectId":"p","vendor":"claude","model":" default ","permissionMode":" "});
        let (_, cmd) = command(&draft.to_string()).unwrap();
        let wire = serde_json::to_value(cmd).unwrap();
        assert_eq!(wire["args"], json!({}));
        assert!(wire.get("cwd").is_none());
        for field in ["orgProjectId", "checkoutId", "cwd", "env"] {
            draft[field] = json!("unexpected");
            assert!(command(&draft.to_string()).is_err());
            draft.as_object_mut().unwrap().remove(field);
        }
    }
}
