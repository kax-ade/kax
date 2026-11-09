//! Fixed-origin Studio API. No browser impersonation, redirects, or paid-call retries.
use super::{fail, Result};
use cadre_archive::{HttpRequest, HttpTransport};
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};

pub(super) const MODEL: &str = "v3.1-20260211";
pub(super) const MAX_MODEL: usize = 32 * 1024 * 1024;
pub(super) const JSON_MAX: usize = 4 * 1024 * 1024;

#[derive(Clone)]
pub(super) struct Client {
    pub http: Arc<dyn HttpTransport>,
    pub auth: String,
    pub api: String,
}
impl Client {
    pub fn new(http: Arc<dyn HttpTransport>) -> Self {
        Self {
            http,
            auth: "https://auth.tripo3d.ai".into(),
            api: "https://api.tripo3d.ai/v2/studio".into(),
        }
    }
    async fn request(
        &self,
        origin: &str,
        method: &'static str,
        path: &str,
        body: Option<Value>,
        mut headers: Vec<(String, String)>,
    ) -> Result<Value> {
        headers.extend([
            ("user-agent".into(), "Cadre/Tripo-membership".into()),
            ("content-type".into(), "application/json".into()),
        ]);
        let request = HttpRequest {
            method,
            url: format!("{origin}{path}"),
            headers,
            body: body.map(|v| serde_json::to_vec(&v).unwrap()),
        };
        let response = tokio::time::timeout(
            Duration::from_secs(60),
            self.http.send_bounded(request, JSON_MAX),
        )
        .await
        .map_err(|_| {
            fail(
                "TRIPO_NETWORK",
                "Tripo did not answer. Read the retained job before starting other work.",
            )
        })?
        .map_err(|_| {
            fail(
                "TRIPO_NETWORK",
                "Tripo did not answer. Read the retained job before starting other work.",
            )
        })?;
        match response.status {
            401 => {
                return Err(fail(
                    "TRIPO_EXPIRED",
                    "Reconnect the original Tripo account.",
                ))
            }
            429 => {
                return Err(fail(
                    "TRIPO_RATE_LIMIT",
                    "Tripo refused this request because of its rate limit.",
                ))
            }
            410 => {
                return Err(fail(
                    "TRIPO_CODE_EXPIRED",
                    "This email code expired. Request another code.",
                ))
            }
            400 => {
                return Err(fail(
                    "TRIPO_REFUSED",
                    "Tripo refused the email, code, or request. Check it before trying again.",
                ))
            }
            500..=599 => {
                return Err(fail(
                    "TRIPO_NETWORK",
                    "Tripo is unavailable. A sent generation may still have been charged.",
                ))
            }
            200..=299 => (),
            _ => {
                return Err(fail(
                    "TRIPO_RESPONSE",
                    "Tripo returned an unexpected response. Sent work is retained without replay.",
                ))
            }
        }
        serde_json::from_slice(&response.body).map_err(|_| {
            fail(
                "TRIPO_RESPONSE",
                "Tripo returned unreadable data. Sent work is retained without replay.",
            )
        })
    }
    pub async fn auth(
        &self,
        method: &'static str,
        path: &str,
        body: Option<Value>,
        session: Option<&str>,
    ) -> Result<Value> {
        let headers = session
            .map(|s| vec![("x-session-token".into(), s.into())])
            .unwrap_or_default();
        self.request(&self.auth, method, path, body, headers).await
    }
    pub async fn api(
        &self,
        jwt: &str,
        method: &'static str,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value> {
        let answer = self
            .request(
                &self.api,
                method,
                path,
                body,
                vec![
                    ("authorization".into(), format!("Bearer {jwt}")),
                    ("origin".into(), "https://studio.tripo3d.ai".into()),
                ],
            )
            .await?;
        let code = answer["code"].as_i64().ok_or_else(|| {
            fail(
                "TRIPO_RESPONSE",
                "Tripo returned an invalid response envelope.",
            )
        })?;
        if code == 0 {
            return Ok(answer["data"].clone());
        }
        let (code, message) = match code {
            1002 => ("TRIPO_EXPIRED", "Reconnect the original Tripo account."),
            1007 => ("TRIPO_RATE_LIMIT", "Tripo refused this request because of its rate limit."),
            6102 => ("TRIPO_MEMBERSHIP", "This export requires a paid Tripo membership; the original model can be retrieved."),
            2010 | 5003 => ("TRIPO_CREDITS", "This account has insufficient Tripo credits."),
            2003 | 6105 | 12003 => ("TRIPO_LIMIT", "Tripo has another task running. Wait for it to finish."),
            1004 | 1013 | 1014 | 2001 | 2004 | 2034 | 2039 | 3000 | 6104 => ("TRIPO_REFUSED", "Tripo refused this request. Check the account and task in Tripo Studio."),
            // Unknown codes do not establish that a paid submit was refused before acceptance.
            _ => ("TRIPO_RESPONSE", "Tripo returned an unknown result. Sent work is retained without replay."),
        };
        Err(fail(code, message))
    }
    pub async fn newest(&self, jwt: &str) -> Result<Vec<Value>> {
        let value = self
            .api(
                jwt,
                "GET",
                "/assets/v2?size=20&offset=0&asset_type=mine",
                None,
            )
            .await?;
        let projects = value["projects"]
            .as_array()
            .filter(|p| p.len() <= 20)
            .ok_or_else(|| {
                fail(
                    "TRIPO_RESPONSE",
                    "Tripo history was unreadable. No candidate was adopted.",
                )
            })?;
        Ok(projects.iter().filter_map(|p| {
            let operator = identifier(&p["operator"]["operator_id"])?;
            let project = identifier(&p["id"]).or_else(|| identifier(&p["project_id"]))?;
            let at = p["operator"]["created_at"].as_f64().filter(|v| v.is_finite() && *v > 0.)?;
            Some(json!({"operator":operator,"project":project,"at":if at < 1e12 { at * 1000. } else {at}}))
        }).collect())
    }
}
pub(super) fn identifier(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| {
        !s.is_empty()
            && s.len() <= 256
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
    })
}
pub(super) fn escaped(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes()).collect()
}
pub(super) fn definite(error: &crate::asset_studio::StudioError) -> bool {
    matches!(
        error.code.as_str(),
        "TRIPO_EXPIRED"
            | "TRIPO_RATE_LIMIT"
            | "TRIPO_REFUSED"
            | "TRIPO_LIMIT"
            | "TRIPO_CREDITS"
            | "TRIPO_MEMBERSHIP"
    )
}
pub(super) fn cdn(url: &str) -> bool {
    url::Url::parse(url).is_ok_and(|u| {
        u.scheme() == "https"
            && u.username().is_empty()
            && u.password().is_none()
            && u.port_or_known_default() == Some(443)
            && u.host_str().is_some_and(|h| {
                ["tripo3d.ai", "tripo3d.com"]
                    .iter()
                    .any(|base| h == *base || h.ends_with(&format!(".{base}")))
            })
    })
}

#[async_trait::async_trait]
pub(super) trait Download: Send + Sync {
    async fn model(&self, url: &str) -> Result<Vec<u8>>;
}
#[async_trait::async_trait]
impl Download for crate::http::DaemonHttpTransport {
    async fn model(&self, url: &str) -> Result<Vec<u8>> {
        self.download_allowlisted(url, crate::http::DownloadLimits { max_bytes: MAX_MODEL, timeout: Duration::from_secs(300) }, cdn, 3).await
            .map_err(|_| fail("TRIPO_DOWNLOAD", "The Tripo model could not be downloaded safely. The original task is retained; retry retrieval without generating again."))
    }
}
