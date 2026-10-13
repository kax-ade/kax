//! JSON-RPC 2.0 envelopes, decoded by **key presence** rather than by `Option` fields.
//!
//! `cadre-plugin-ipc` records the defect this avoids: with `result: Option<Value>`, serde reads an
//! absent `result` and an explicit `"result": null` identically, so a void success arrives as
//! "neither a result nor an error". Here a message is parsed as a JSON object and classified by
//! which keys it carries, so `{"id":1,"result":null}` is a success and `{"id":1}` is malformed.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// The `jsonrpc` member every message carries.
pub const JSONRPC: &str = "2.0";

/// A JSON-RPC error object.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl RpcError {
    #[must_use]
    pub fn new(code: i64, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            data: None,
        }
    }

    #[must_use]
    pub fn with_data(mut self, data: Value) -> Self {
        self.data = Some(data);
        self
    }

    /// The refusal for an operation a worker did not advertise, carrying the worker's own reason.
    #[must_use]
    pub fn unsupported(capability: &str, reason: &str) -> Self {
        Self::new(
            crate::protocol::code::CAPABILITY_UNSUPPORTED,
            format!("{capability} is not supported by this provider worker: {reason}"),
        )
        .with_data(serde_json::json!({ "capability": capability, "reason": reason }))
    }

    #[must_use]
    pub fn invalid_params(message: impl Into<String>) -> Self {
        Self::new(crate::protocol::code::INVALID_PARAMS, message)
    }

    #[must_use]
    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(crate::protocol::code::INTERNAL_ERROR, message)
    }
}

impl std::fmt::Display for RpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} (code {})", self.message, self.code)
    }
}

impl std::error::Error for RpcError {}

/// One decoded message.
#[derive(Clone, Debug, PartialEq)]
pub enum Message {
    Request {
        id: u64,
        method: String,
        params: Value,
    },
    Notification {
        method: String,
        params: Value,
    },
    Response {
        id: u64,
        outcome: Result<Value, RpcError>,
    },
}

impl Message {
    /// Serialize for the wire.
    #[must_use]
    pub fn encode(&self) -> Vec<u8> {
        let mut obj = Map::new();
        obj.insert("jsonrpc".into(), Value::String(JSONRPC.into()));
        match self {
            Self::Request { id, method, params } => {
                obj.insert("id".into(), Value::from(*id));
                obj.insert("method".into(), Value::String(method.clone()));
                obj.insert("params".into(), params.clone());
            }
            Self::Notification { method, params } => {
                obj.insert("method".into(), Value::String(method.clone()));
                obj.insert("params".into(), params.clone());
            }
            Self::Response { id, outcome } => {
                obj.insert("id".into(), Value::from(*id));
                match outcome {
                    Ok(result) => {
                        obj.insert("result".into(), result.clone());
                    }
                    Err(error) => {
                        obj.insert(
                            "error".into(),
                            serde_json::to_value(error).unwrap_or(Value::Null),
                        );
                    }
                }
            }
        }
        // A `Map` of `Value`s always serializes.
        serde_json::to_vec(&Value::Object(obj)).unwrap_or_default()
    }

    /// Classify a frame.
    ///
    /// # Errors
    ///
    /// A sentence naming what was wrong. The caller decides whether that ends the connection — the
    /// supervisor treats it as a protocol violation, the SDK answers an invalid request.
    pub fn decode(bytes: &[u8]) -> Result<Self, String> {
        let value: Value = serde_json::from_slice(bytes)
            .map_err(|err| format!("a frame was not valid JSON: {err}"))?;
        let Value::Object(mut obj) = value else {
            return Err("a frame was not a JSON object".into());
        };
        if obj.get("jsonrpc").and_then(Value::as_str) != Some(JSONRPC) {
            return Err("a frame did not declare jsonrpc \"2.0\"".into());
        }
        let id = match obj.get("id") {
            None => None,
            Some(id) => Some(
                id.as_u64()
                    .ok_or_else(|| "a frame's id was not a non-negative integer".to_string())?,
            ),
        };
        let method = match obj.remove("method") {
            None => None,
            Some(Value::String(method)) => Some(method),
            Some(_) => return Err("a frame's method was not a string".into()),
        };
        let has_result = obj.contains_key("result");
        let has_error = obj.contains_key("error");
        match (method, id) {
            (Some(method), id) => {
                if has_result || has_error {
                    return Err("a request carried a result or an error".into());
                }
                let params = obj.remove("params").unwrap_or(Value::Null);
                Ok(match id {
                    Some(id) => Self::Request { id, method, params },
                    None => Self::Notification { method, params },
                })
            }
            (None, Some(id)) => match (has_result, has_error) {
                (true, false) => Ok(Self::Response {
                    id,
                    outcome: Ok(obj.remove("result").unwrap_or(Value::Null)),
                }),
                (false, true) => {
                    let error: RpcError =
                        serde_json::from_value(obj.remove("error").unwrap_or(Value::Null))
                            .map_err(|err| format!("a response's error was malformed: {err}"))?;
                    Ok(Self::Response {
                        id,
                        outcome: Err(error),
                    })
                }
                (true, true) => Err("a response carried both a result and an error".into()),
                (false, false) => Err("a response carried neither a result nor an error".into()),
            },
            (None, None) => Err("a frame had neither a method nor an id".into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_shape_round_trips_and_a_null_result_stays_a_success() {
        for message in [
            Message::Request {
                id: 3,
                method: "session/send".into(),
                params: serde_json::json!({ "text": "hi" }),
            },
            Message::Notification {
                method: "session/event".into(),
                params: serde_json::json!({ "seq": 0 }),
            },
            Message::Response {
                id: 3,
                outcome: Ok(Value::Null),
            },
            Message::Response {
                id: 4,
                outcome: Err(RpcError::unsupported("setModel", "no API for it")),
            },
        ] {
            let back = Message::decode(&message.encode()).expect("decode");
            assert_eq!(back, message);
        }
    }

    #[test]
    fn malformed_envelopes_are_refused_rather_than_guessed() {
        for bad in [
            &br#"[1]"#[..],
            br#"{"id":1,"result":1}"#,
            br#"{"jsonrpc":"2.0","id":1}"#,
            br#"{"jsonrpc":"2.0","id":1,"result":1,"error":{"code":1,"message":"x"}}"#,
            br#"{"jsonrpc":"2.0","id":-1,"result":1}"#,
            br#"{"jsonrpc":"2.0"}"#,
            br#"not json"#,
        ] {
            assert!(
                Message::decode(bad).is_err(),
                "{}",
                String::from_utf8_lossy(bad)
            );
        }
    }
}
