//! Independent package admission around one shared credential and filesystem engine.
use super::*;

impl Router {
    pub fn help_router(&self) -> Self {
        Self(Arc::new(Inner {
            #[cfg(test)]
            fail_language_probe: self.0.fail_language_probe,
            plugin_id: HELP_PLUGIN_ID,
            authorizer: self.0.authorizer.clone(),
            state_dir: self.0.state_dir.clone(),
            enabled: AtomicBool::new(false),
            generation: AtomicU64::new(0),
            tasks: self.0.tasks.clone(),
            auth_lock: self.0.auth_lock.clone(),
            locks: self.0.locks.clone(),
            http: self.0.http.clone(),
        }))
    }

    pub(super) fn authorize_method(&self, call: &PluginCall) -> Result<()> {
        let method = call.method.as_str();
        let common = matches!(
            method,
            "status" | "auth.start" | "auth.poll" | "auth.logout"
        );
        let project = matches!(
            method,
            "project.inspect"
                | "project.excludedStats"
                | "project.directories"
                | "project.configure"
                | "project.bind"
                | "scope.confirm"
                | "task.start"
                | "task.poll"
                | "task.cancel"
                | "conflict.read"
                | "conflict.resolve"
                | "recover"
                | "open.room"
        );
        let allowed = match (self.0.plugin_id, call.contribution_id.as_str()) {
            (PLUGIN_ID, "gear-zero-sync.editor" | "gear-zero-sync.service") => {
                common || project || matches!(method, "games.list" | "project.unbind")
            }
            (HELP_PLUGIN_ID, "gear-zero-help.editor") => common || method.starts_with("help."),
            (HELP_PLUGIN_ID, "gear-zero-help.delivery") => common || project,
            (HELP_PLUGIN_ID, "gear-zero-help.service") => {
                common || project || method.starts_with("help.")
            }
            _ => false,
        };
        if call.plugin_id != self.0.plugin_id || !allowed || !METHODS.contains(&method) {
            return Err(fail("UNKNOWN_METHOD", "当前插件不支持此操作。"));
        }
        Ok(())
    }

    pub(super) fn authorize_project(&self, state: &State, method: &str) -> Result<()> {
        let help = state
            .binding
            .as_ref()
            .is_some_and(|b| b["helpRequestId"].is_string());
        // Read-only state discovery lets restored old tabs redirect to the delivery editor.
        if self.0.plugin_id == PLUGIN_ID && help && method != "task.poll" {
            return Err(fail(
                "HELP_PLUGIN_REQUIRED",
                "这是接单项目，请在接单助手中打开交付面板。",
            ));
        }
        if self.0.plugin_id == HELP_PLUGIN_ID && !help {
            return Err(fail(
                "HELP_BINDING_REQUIRED",
                "交付面板仅支持通过接单助手下载的项目。",
            ));
        }
        Ok(())
    }

    pub(super) fn authorize_action(&self, state: &State, action: &str) -> Result<()> {
        let effective = if action == "resume" {
            state.action.as_str()
        } else {
            action
        };
        if self.0.plugin_id == PLUGIN_ID && effective == "upload" {
            // Resume only the original operation; workflow requires its frozen playable manifest.
            if action != "resume" || state.operation.is_none() {
                return Err(fail(
                    "SOURCE_ONLY",
                    "请使用构建并上传游戏；旧打包任务仅可按原快照恢复。",
                ));
            }
        }
        if self.0.plugin_id == HELP_PLUGIN_ID && effective == "push" {
            return Err(fail(
                "HELP_PLAYABLE_REQUIRED",
                "接单交付必须同时回传源码与试玩。",
            ));
        }
        Ok(())
    }
}
