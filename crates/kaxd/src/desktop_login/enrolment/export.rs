//! Keep exported bytes on the native side, even when the save picker is cancelled.
use super::{approvals::membership, device_token, Account, HttpTransport};
use crate::recovery_export::{format_recovery_key_file, recovery_key_of, write_private_file};
use std::{path::Path, sync::Arc};
use zeroize::Zeroizing;

pub struct AccountFile {
    name: String,
    id: String,
    url: String,
    user: String,
    device: String,
    contents: Contents,
}
enum Contents {
    Key(String),
    Data(Zeroizing<Vec<u8>>),
}

impl AccountFile {
    /// A missing result means the sign-in expired.
    ///
    /// # Errors
    /// Reject unavailable memberships, stale keys and failed downloads.
    pub async fn prepare(
        dir: &Path,
        http: Arc<dyn HttpTransport>,
        id: &str,
        url: &str,
        user: &str,
        key: Option<&str>,
    ) -> Result<Option<Self>, String> {
        let account = membership(dir, id, url, user)?;
        let (name, contents) = if let Some(public) = key {
            if public.is_empty()
                || !recovery_key_of(&account).is_ok_and(|key| key.public_key == public)
            {
                return Err("The account key changed. Reopen Account and try again.".into());
            }
            let host = url::Url::parse(url)
                .ok()
                .and_then(|u| u.host_str().map(str::to_owned))
                .unwrap_or_default()
                .replace(
                    |c: char| !c.is_ascii_alphanumeric() && c != '.' && c != '-',
                    "_",
                );
            let date = time::UtcDateTime::now().date();
            (
                format!("kax-recovery-key-{host}-{date}.txt"),
                Contents::Key(public.into()),
            )
        } else {
            let token = device_token(&account, http.clone()).await?;
            let Some(data) = download(http.as_ref(), url, &token).await? else {
                return Ok(None);
            };
            ("kax-account-export.json".into(), Contents::Data(data))
        };
        Ok(Some(Self {
            name,
            id: id.into(),
            url: url.into(),
            user: user.into(),
            device: account.public_key,
            contents,
        }))
    }

    #[must_use]
    pub fn name(&self) -> &str {
        &self.name
    }

    /// # Errors
    /// Recheck the membership and key after the user chooses a destination.
    pub fn save(self, dir: &Path, out: &Path) -> Result<(), String> {
        let account = membership(dir, &self.id, &self.url, &self.user)?;
        if account.public_key != self.device {
            return Err("The saved membership changed.".into());
        }
        match self.contents {
            Contents::Data(bytes) => save_bytes(out, &bytes),
            Contents::Key(public) => write_key(&account, &public, out),
        }
    }
}

fn write_key(account: &Account, public: &str, out: &Path) -> Result<(), String> {
    let mut key =
        recovery_key_of(account).map_err(|_| "This device no longer holds the account key.")?;
    if key.public_key != public {
        return Err("The account key changed.".into());
    }
    key.checked_against_account = true;
    let text = Zeroizing::new(format_recovery_key_file(
        account,
        &key,
        time::UtcDateTime::now(),
    ));
    save_bytes(out, text.as_bytes())
}

fn save_bytes(out: &Path, bytes: &[u8]) -> Result<(), String> {
    write_private_file(out, bytes, true)
        .map_err(|_| "Could not save the file. Check the destination and available space.".into())
}

async fn download(
    http: &dyn HttpTransport,
    url: &str,
    token: &str,
) -> Result<Option<Zeroizing<Vec<u8>>>, String> {
    let response = http
        .send(kax_archive::HttpRequest {
            method: "GET",
            url: format!("{}/auth/account/export", url.trim_end_matches('/')),
            headers: vec![("authorization".into(), format!("Bearer {token}"))],
            body: None,
        })
        .await
        .map_err(|_| "Could not reach the account server.")?;
    if response.status == 401 {
        return Ok(None);
    }
    if !response.ok() {
        return Err(format!("Account export failed ({}).", response.status));
    }
    Ok(Some(Zeroizing::new(response.body)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use kax_archive::{HttpRequest, HttpResponse};

    #[test]
    fn changed_root_does_not_replace_a_prior_export() {
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("recovery.txt");
        std::fs::write(&out, "previous").unwrap();
        let root = kax_crypto::generate_signing_key_pair();
        let account = Account {
            usk: Some(root.secret_key.clone()),
            ..Account::default()
        };
        assert!(write_key(&account, "stale", &out).is_err());
        assert_eq!(std::fs::read_to_string(&out).unwrap(), "previous");
        write_key(&account, &root.public_key, &out).unwrap();
        let text = std::fs::read_to_string(out).unwrap();
        assert!(text.contains(&root.secret_key));
        assert!(!text.contains("no record of the account"));
    }

    #[tokio::test]
    async fn download_preserves_the_original_bytes_and_distinguishes_expiry() {
        struct Response(u16);
        const BYTES: &[u8] = b"{\n \"n\": 9007199254740993 }\n";
        #[async_trait::async_trait]
        impl HttpTransport for Response {
            async fn send(&self, req: HttpRequest) -> kax_archive::Result<HttpResponse> {
                assert_eq!(req.method, "GET");
                assert_eq!(req.url, "https://test.invalid/auth/account/export");
                assert_eq!(req.headers[0].1, "Bearer own");
                Ok(HttpResponse {
                    status: self.0,
                    body: BYTES.to_vec(),
                })
            }
        }
        let url = "https://test.invalid/";
        assert!(download(&Response(401), url, "own")
            .await
            .unwrap()
            .is_none());
        assert!(download(&Response(500), url, "own").await.is_err());
        assert_eq!(
            download(&Response(200), url, "own")
                .await
                .unwrap()
                .unwrap()
                .as_slice(),
            BYTES
        );
    }
}
