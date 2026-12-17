use super::{Contents, Encoding, Instance, RelayFleetClient, Wrap, segment};
use kax_adapter::{
    claude_tail::{ClaudeThread, ThreadItem, normalize_claude_transcript_record},
    codex_tail::normalize_codex_rollout,
    mirror::transcript::TranscriptNormalizeOptions,
};
use kax_archive::{HttpRequest, HttpTransport};
use kax_crypto::{Sealed, b64_encode, secretbox_open_bytes, sha256_hex};
use kax_protocol::generated::ArchiveVendorSchema as Vendor;
use serde_json::{Value, json};
use std::collections::BTreeMap;

const MAX: usize = 32 * 1024 * 1024;
const STEP: usize = 8 * 1024 * 1024;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Selection {
    #[serde(default)]
    shares: Vec<String>,
    id: String,
    session_id: String,
    workspace_id: String,
    machine_id: Option<String>,
    step: usize,
    portable: bool,
}

// A workspace's current org public key may postdate the transcript.
// Only an authenticated opening of an org wrap for this archive is proof.
fn recover(shares: &[String], wraps: &[Wrap]) -> Result<BTreeMap<u64, String>, String> {
    let refused = "These shares do not open this archive. Check each share and the key generation.";
    if !(3..=255).contains(&shares.len()) || shares.iter().any(|s| s.len() > 128) {
        return Err(refused.into());
    }
    let secret = kax_crypto::combine_shares(shares).map_err(|_| refused)?;
    let recipient = kax_crypto::convert_secret_key(&secret).map_err(|_| refused)?;
    let mut keys = BTreeMap::new();
    for wrap in wraps {
        let Wrap::ArchiveUnwrapOrg(w) = wrap else {
            continue;
        };
        if !(0.0..=9_007_199_254_740_991.0).contains(&w.key_id) || w.key_id.fract() != 0. {
            continue;
        }
        let Some(sender) = kax_crypto::convert_public_key(&w.sender_public_key) else {
            continue;
        };
        let sealed = Sealed {
            nonce: w.nonce.clone(),
            ciphertext: w.boxed.clone(),
        };
        if let Some(opened) = kax_crypto::box_open(&sealed, &sender, &recipient)
            && kax_crypto::b64_decode(&opened).is_ok_and(|key| key.len() == 32)
        {
            keys.insert(w.key_id as u64, opened);
        }
    }
    if keys.is_empty() {
        return Err(refused.into());
    }
    Ok(keys)
}

struct Object<'a> {
    raw: bool,
    url: &'a str,
    digest: Option<&'a str>,
    epoch: f64,
    nonce: &'a str,
}

impl Object<'_> {
    fn decode(&self, bytes: Vec<u8>, keys: &BTreeMap<u64, String>) -> Result<Vec<u8>, String> {
        let digest = self.digest.filter(|d| !d.is_empty());
        if (self.raw && digest.is_none()) || digest.is_some_and(|d| d != sha256_hex(&bytes)) {
            return Err("Archive SHA-256 integrity check failed.".into());
        }
        if self.raw {
            return Ok(bytes);
        }
        if !(0.0..=9_007_199_254_740_991.0).contains(&self.epoch) || self.epoch.fract() != 0.0 {
            return Err("Invalid archive key ID.".into());
        }
        let key = keys
            .get(&(self.epoch as u64))
            .ok_or("No verified archive key for this account.")?;
        secretbox_open_bytes(
            &Sealed {
                nonce: self.nonce.into(),
                ciphertext: b64_encode(&bytes),
            },
            key,
        )
        .ok_or_else(|| "Archive decryption failed.".into())
    }

    async fn fetch(
        &self,
        http: &dyn HttpTransport,
        keys: &BTreeMap<u64, String>,
        limit: usize,
        relay: &str,
    ) -> Result<Vec<u8>, String> {
        // Object URLs are presigned. Never send the relay bearer, follow
        // redirects, or expose the URL through a transport error.
        if !self.raw && !keys.contains_key(&(self.epoch as u64)) {
            return Err("No verified archive key for this account.".into());
        }
        let url = url::Url::parse(self.url).map_err(|_| "Invalid archive object URL.")?;
        let same = url::Url::parse(relay).is_ok_and(|base| base.origin() == url.origin());
        if !(url.scheme() == "https" || (url.scheme() == "http" && same))
            || !url.username().is_empty()
            || url.password().is_some()
            || url.fragment().is_some()
        {
            return Err("Unsupported archive storage URL.".into());
        }
        let res = http
            .send_bounded(
                HttpRequest {
                    method: "GET",
                    url: url.to_string(),
                    headers: vec![],
                    body: None,
                },
                limit + if self.raw { 0 } else { 16 },
            )
            .await
            .map_err(|_| "Archive download failed.")?;
        if !res.ok() {
            return Err(format!("Archive download failed (HTTP {}).", res.status));
        }
        self.decode(res.body, keys)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn quorum_must_authenticate_against_an_archive_epoch() {
        let org = kax_crypto::generate_signing_key_pair();
        let sender = kax_crypto::generate_signing_key_pair();
        let key = kax_crypto::generate_symmetric_key();
        let sealed = kax_crypto::box_seal(
            &key,
            &kax_crypto::convert_public_key(&org.public_key).unwrap(),
            &kax_crypto::convert_secret_key(&sender.secret_key).unwrap(),
        )
        .unwrap();
        let wraps: Vec<Wrap> =
            serde_json::from_value(json!([{"kind":"org","keyId":7,"nonce":sealed.nonce,
            "boxed":sealed.ciphertext,"senderPublicKey":sender.public_key}]))
            .unwrap();
        let shares = kax_crypto::split_shares(&org.secret_key, 3, 5).unwrap();
        assert_eq!(recover(&shares[..3], &wraps).unwrap()[&7], key);
        assert!(recover(&shares[..2], &wraps).is_err());
        let other = kax_crypto::split_shares(&sender.secret_key, 3, 5).unwrap();
        assert!(recover(&other, &wraps).is_err());
        assert!(recover(&shares, &[]).is_err());
    }
    #[test]
    fn digest_and_epoch_are_required_before_rendering_a_record() {
        let line = r#"{"type":"event_msg","payload":{"type":"user_message","message":"Archive question"}}"#;
        let digest = sha256_hex(line.as_bytes());
        let raw = Object {
            raw: true,
            digest: Some(&digest),
            url: "",
            nonce: "",
            epoch: 0.,
        };
        assert!(raw.decode(b"corrupt".to_vec(), &BTreeMap::new()).is_err());
        assert!(
            Object {
                digest: None,
                ..raw
            }
            .decode(line.as_bytes().to_vec(), &BTreeMap::new())
            .is_err()
        );
        let key = kax_crypto::generate_symmetric_key();
        let encrypted = kax_crypto::secretbox_seal(line, &key).unwrap();
        let sealed = Object {
            raw: false,
            digest: None,
            url: "",
            nonce: &encrypted.nonce,
            epoch: 3.,
        };
        let wire = kax_crypto::b64_decode(&encrypted.ciphertext).unwrap();
        assert!(
            sealed
                .decode(wire.clone(), &BTreeMap::from([(1, key.clone())]))
                .is_err()
        );
        let plain = sealed.decode(wire, &BTreeMap::from([(3, key)])).unwrap();
        let rows = normalize(Vendor::Codex, &plain, false).unwrap();
        assert_eq!(rows[0]["kind"], "user_message");
        assert!(rows[0]["data"].to_string().contains("Archive question"));
    }
}

fn normalize(vendor: Vendor, bytes: &[u8], cut: bool) -> Result<Vec<Value>, String> {
    let text = String::from_utf8_lossy(bytes);
    let mut lines = text.lines().filter(|s| !s.is_empty()).peekable();
    if cut
        && lines
            .peek()
            .is_some_and(|s| serde_json::from_str::<Value>(s).is_err())
    {
        lines.next();
    }
    let opts = TranscriptNormalizeOptions::default();
    let mut events = Vec::new();
    match vendor {
        Vendor::Codex => {
            for line in lines {
                events.extend(normalize_codex_rollout(line, &opts));
            }
        }
        Vendor::Claude => {
            let mut thread = ClaudeThread::default();
            for line in lines {
                thread.push(line.into());
            }
            for item in thread.flush() {
                if let ThreadItem::Record {
                    record: Some(record),
                    line,
                } = item
                {
                    events.extend(normalize_claude_transcript_record(&record, &line, &opts));
                }
            }
        }
        Vendor::Gemini => return Err("This archive needs a portable transcript.".into()),
    }
    Ok(events
        .into_iter()
        .map(|event| json!({"kind":event.kind,"data":event.data,"occurredAt":event.occurred_at}))
        .collect())
}

pub(in crate::relay) async fn view(
    this: Instance<RelayFleetClient>,
    raw: &str,
    url: &str,
    user: &str,
) -> Result<String, String> {
    let selected: Selection =
        serde_json::from_str(raw).map_err(|_| "Invalid archive selection.")?;
    let (identity, http) = this
        .with(|c| {
            c.active
                .as_ref()
                .filter(|f| f.relay_url == url && f.user_id == user)
                .map(|f| (f.archive.clone(), f.http.clone()))
        })
        .ok_or("Relay disconnected.")?;
    let current = || {
        this.with(|c| {
            c.active
                .as_ref()
                .is_some_and(|f| std::sync::Arc::ptr_eq(&identity, &f.archive))
        })
    };
    let expected = Some((url, user));
    let route = format!("/archives/{}/contents", segment(&selected.session_id)?);
    let body =
        RelayFleetClient::account_request(this.clone(), "GET", route, None, expected).await?;
    let mut contents: Contents =
        serde_json::from_str(&body).map_err(|_| "Invalid archive contents.")?;
    let a = &contents.archive;
    if !current()
        || a.workspace_id != selected.workspace_id
        || a.session_id != selected.session_id
        || a.id != selected.id
        || selected.machine_id.is_some() && a.machine_id != selected.machine_id
    {
        return Err("Archive changed. Refresh the list.".into());
    }
    let mut relay = None;
    if !super::pure_raw(&contents)
        && let Some(id) = a.machine_id.as_deref()
    {
        let route = format!("/machines/{}/relay-key", segment(id)?);
        if let Ok(raw) =
            RelayFleetClient::account_request(this.clone(), "GET", route, None, expected).await
        {
            let reply: Value = serde_json::from_str(&raw).unwrap_or_default();
            if reply["held"] == true {
                relay = reply["publicKey"].as_str().map(str::to_owned);
            }
        }
    }
    let mut keys = identity.keys(&contents, relay.as_deref());
    if !selected.shares.is_empty() {
        keys.extend(recover(&selected.shares, &contents.unwraps)?);
    } else if keys.is_empty()
        && !super::pure_raw(&contents)
        && contents
            .unwraps
            .iter()
            .any(|wrap| matches!(wrap, Wrap::ArchiveUnwrapOrg(_)))
    {
        return Ok(json!({"orgRecovery":true}).to_string());
    }
    if !current() {
        return Err("Relay disconnected.".into());
    }
    let mode = if super::pure_raw(&contents) {
        "raw"
    } else if contents
        .projection
        .as_ref()
        .is_some_and(|p| p.encoding == Some(Encoding::Raw))
        || contents
            .chunks
            .iter()
            .any(|c| c.encoding == Some(Encoding::Raw))
    {
        "mixed"
    } else {
        "encrypted"
    };
    let declared = contents.chunks.iter().map(|c| c.size).sum::<f64>();
    if selected.portable
        && let Some(p) = contents.projection.as_ref()
        && p.size <= MAX as f64
        && p.covers_bytes
            .is_none_or(|n| n <= 0 || n as f64 >= declared)
    {
        let obj = Object {
            url: &p.get_url,
            raw: p.encoding == Some(Encoding::Raw),
            nonce: &p.nonce,
            digest: p.sha256.as_deref(),
            epoch: p.key_id,
        };
        match obj
            .fetch(http.as_ref(), &keys, MAX, url)
            .await
            .and_then(|b| {
                String::from_utf8(b).map_err(|_| "Unreadable portable transcript.".to_owned())
            }) {
            Ok(text) if current() => return Ok(json!({"mode":mode,"portable":text}).to_string()),
            Err(error) if contents.chunks.is_empty() || a.vendor == Vendor::Gemini => {
                return Err(error);
            }
            _ => {}
        }
    }
    if a.vendor == Vendor::Gemini || (contents.chunks.is_empty() && contents.projection.is_some()) {
        return Err("This archive needs a readable portable transcript.".into());
    }
    contents.chunks.sort_by(|a, b| {
        a.key_id
            .total_cmp(&b.key_id)
            .then(a.index.total_cmp(&b.index))
    });
    let mut windows = selected.step.clamp(1, contents.chunks.len().max(1));
    let mut in_window = 0usize;
    let mut parts = Vec::new();
    let mut size = 0;
    for chunk in contents.chunks.iter().rev() {
        if chunk.size < 0. || chunk.size.fract() != 0. {
            return Err("Invalid archive chunk size.".into());
        }
        if size >= MAX || chunk.size > (MAX - size) as f64 {
            if parts.is_empty() {
                return Err("Archive chunk exceeds the 32 MiB viewing limit.".into());
            }
            break;
        }
        if in_window > 0 && (in_window >= STEP || chunk.size > (STEP - in_window) as f64) {
            if windows == 1 {
                break;
            }
            windows -= 1;
            in_window = 0;
        }
        if !current() {
            return Err("Relay disconnected.".into());
        }
        let obj = Object {
            url: &chunk.get_url,
            raw: chunk.encoding == Some(Encoding::Raw),
            nonce: &chunk.nonce,
            digest: chunk.sha256.as_deref(),
            epoch: chunk.key_id,
        };
        let limit = (MAX - size).min((STEP - in_window).max(chunk.size as usize));
        let bytes = obj.fetch(http.as_ref(), &keys, limit, url).await?;
        in_window += bytes.len();
        size += bytes.len();
        parts.push(bytes);
    }
    if !current() {
        return Err("Relay disconnected.".into());
    }
    let cut = parts.len() < contents.chunks.len();
    let more = cut
        && size < MAX
        && contents.chunks[contents.chunks.len() - parts.len() - 1].size <= (MAX - size) as f64;
    parts.reverse();
    let vendor = a.vendor;
    tokio::task::spawn_blocking(move || {
        let events = normalize(vendor, &parts.concat(), cut)?;
        Ok(json!({"mode":mode,"events":events,"more":more,"cut":cut}).to_string())
    })
    .await
    .map_err(|_| "Archive reader stopped.")?
}
