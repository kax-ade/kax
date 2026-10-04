//! The JSON-RPC message shapes, and the Codex app-server's approval method literals.
//!
//! **The shapes are vendor-neutral** — every driver using [`JsonRpcMessage`] goes through the same
//! three arms. The method literals below are Codex's: they were confirmed against
//! `codex app-server generate-ts` (codex 0.133.0), inspecting the `ServerRequest` union in the
//! generated `ServerRequest.ts`, and only `codex_app_server` matches on them. They live here
//! because this is where JSON-RPC method vocabulary belongs, not because the module is Codex's.
//!
//! Messages are carried as `serde_json::Value` rather than as a typed union, and that is the same
//! decision the TypeScript makes. The vendor's own union has dozens of members and no version
//! negotiation; a typed enum here would have to be edited on every codex release to keep compiling,
//! for members nothing downstream reads. What *is* typed is the three shapes the client dispatches
//! on — request, notification, response — because getting those wrong silently mis-routes every
//! frame.

use serde_json::Value;

/// A JSON-RPC message, classified by which fields it carries.
#[derive(Clone, Debug, PartialEq)]
pub enum JsonRpcMessage {
    /// `method` + `id`: the server asking *us* something. Today only approvals.
    Request {
        id: Value,
        method: String,
        params: Value,
    },
    /// `method`, no `id`: the event stream.
    Notification { method: String, params: Value },
    /// `id`, no `method`: an answer to something we sent.
    Response {
        id: Value,
        result: Option<Value>,
        error: Option<Value>,
    },
}

impl JsonRpcMessage {
    /// Classify one parsed line, or `None` when it is not a JSON-RPC message at all.
    ///
    /// The order matters and is the TypeScript's: `method` **and** `id` is a request; `method`
    /// alone is a notification; `id` alone is a response. A frame with neither is not one of ours.
    #[must_use]
    pub fn from_value(value: &Value) -> Option<Self> {
        let method = value.get("method").and_then(Value::as_str);
        let id = value.get("id");
        match (method, id) {
            (Some(method), Some(id)) => Some(Self::Request {
                id: id.clone(),
                method: method.to_string(),
                params: value.get("params").cloned().unwrap_or(Value::Null),
            }),
            (Some(method), None) => Some(Self::Notification {
                method: method.to_string(),
                params: value.get("params").cloned().unwrap_or(Value::Null),
            }),
            (None, Some(id)) => Some(Self::Response {
                id: id.clone(),
                result: value.get("result").cloned(),
                error: value.get("error").cloned(),
            }),
            (None, None) => None,
        }
    }
}

/// Server->client requests that require an approval reply (the subset CADRE handles).
pub const APPROVAL_METHODS: &[&str] = &[
    "execCommandApproval",
    "applyPatchApproval",
    "item/commandExecution/requestApproval",
    "item/fileChange/requestApproval",
    "item/permissions/requestApproval",
];

#[must_use]
pub fn is_approval_method(method: &str) -> bool {
    APPROVAL_METHODS.contains(&method)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_three_shapes_are_told_apart_by_which_fields_are_present() {
        // Mis-routing here is silent: a server request read as a notification means an approval that
        // is never answered, and the CLI blocks forever.
        assert!(matches!(
            JsonRpcMessage::from_value(&json!({ "jsonrpc": "2.0", "id": 1, "method": "x" })),
            Some(JsonRpcMessage::Request { .. })
        ));
        assert!(matches!(
            JsonRpcMessage::from_value(&json!({ "jsonrpc": "2.0", "method": "x" })),
            Some(JsonRpcMessage::Notification { .. })
        ));
        assert!(matches!(
            JsonRpcMessage::from_value(&json!({ "jsonrpc": "2.0", "id": 1, "result": {} })),
            Some(JsonRpcMessage::Response { .. })
        ));
        assert!(JsonRpcMessage::from_value(&json!({ "jsonrpc": "2.0" })).is_none());
    }

    #[test]
    fn both_the_legacy_and_the_v2_approval_methods_are_recognised() {
        // The v2 requests reject the legacy reply variants outright, so a method this list misses
        // is a tool call nothing can approve.
        assert!(is_approval_method("execCommandApproval"));
        assert!(is_approval_method("item/commandExecution/requestApproval"));
        assert!(!is_approval_method("turn/started"));
    }
}
