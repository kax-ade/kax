//! The composer and editor both use the target daemon's file transport.
use crate::{PendingRequests, FS_WRITE_CHUNK, REQUEST_TIMEOUT_SECS, WRITE_CHUNK_BYTES};
use kax_protocol::generated::{
    BinaryFrameHeader, ClientCommand, FsMkdirCmd, FsWriteFileCmd, FsWriteFileResult, RequestCancel,
};
use kax_transport::{base64_decode, session_transport::SessionTransport};
use std::{sync::Mutex, time::Duration};
use tokio::sync::oneshot;

pub async fn write(
    client: &dyn SessionTransport,
    pending: &Mutex<PendingRequests>,
    machine: &str,
    path: &str,
    bytes: &[u8],
    overwrite: bool,
) -> Result<FsWriteFileResult, String> {
    let id = format!("wr-{}", uuid::Uuid::new_v4());
    let (tx, rx) = oneshot::channel();
    pending
        .lock()
        .expect("pending lock")
        .write_file
        .insert(id.clone(), tx);
    client.send(&ClientCommand::FsWriteFileCmd(FsWriteFileCmd {
        bytes: Some(bytes.len() as f64),
        create: Some(true),
        overwrite: Some(overwrite),
        machine_id: machine.into(),
        path: path.into(),
        request_id: id.clone(),
        r#type: FsWriteFileCmd::TYPE.into(),
    }));
    let cancel = || {
        pending.lock().expect("pending lock").write_file.remove(&id);
        client.send(&ClientCommand::RequestCancel(RequestCancel {
            machine_id: Some(machine.into()),
            request_id: id.clone(),
            reason: None,
            r#type: RequestCancel::TYPE.into(),
        }));
    };
    let count = bytes.len().max(1).div_ceil(WRITE_CHUNK_BYTES);
    for i in 0..count {
        let chunk = &bytes[i * WRITE_CHUNK_BYTES..bytes.len().min((i + 1) * WRITE_CHUNK_BYTES)];
        let sent = client.send_binary(
            &BinaryFrameHeader {
                cols: None,
                rows: None,
                content_type: Some("application/octet-stream".into()),
                error: None,
                r#final: Some(i + 1 == count),
                machine_id: Some(machine.into()),
                request_id: id.clone(),
                seq: Some(i as i64),
                session_id: None,
                truncated: None,
                r#type: FS_WRITE_CHUNK.into(),
            },
            chunk,
        );
        if !sent {
            cancel();
            return Err("Could not send file to the selected machine.".into());
        }
        if i % 4 == 3 {
            tokio::task::yield_now().await;
        }
    }
    let result = tokio::time::timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS + count as u64), rx)
        .await
        .map_err(|_| {
            cancel();
            "fs.writeFile timed out"
        })?
        .map_err(|_| "fs.writeFile cancelled")?;
    if result.machine_id != machine {
        return Err("Unexpected machine answered fs.writeFile".into());
    }
    Ok(result)
}

pub async fn attachment(
    client: &dyn SessionTransport,
    pending: &Mutex<PendingRequests>,
    machine: &str,
    cwd: &str,
    name: &str,
    encoded: &str,
) -> Result<String, String> {
    if cwd.trim().is_empty() || cwd.contains(['\r', '\n']) {
        return Err("Choose a working folder first.".into());
    }
    const MAX_BYTES: usize = 32 * 1024 * 1024;
    if encoded.len() > MAX_BYTES.div_ceil(3) * 4 {
        return Err("Attachments are limited to 32 MB.".into());
    }
    let bytes = base64_decode(encoded).ok_or("Invalid attachment bytes")?;
    if bytes.len() > MAX_BYTES {
        return Err("Attachments are limited to 32 MB.".into());
    }
    let dir = format!("{}/.kax/attachments", cwd.trim_end_matches(['/', '\\']));
    let id = format!("mkdir-{}", uuid::Uuid::new_v4());
    let (tx, rx) = oneshot::channel();
    pending
        .lock()
        .expect("pending lock")
        .mkdir
        .insert(id.clone(), tx);
    client.send(&ClientCommand::FsMkdirCmd(FsMkdirCmd {
        machine_id: machine.into(),
        path: dir.clone(),
        recursive: Some(true),
        request_id: id.clone(),
        r#type: FsMkdirCmd::TYPE.into(),
    }));
    let created = tokio::time::timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS), rx)
        .await
        .map_err(|_| {
            pending.lock().expect("pending lock").mkdir.remove(&id);
            "fs.mkdir timed out"
        })?
        .map_err(|_| "fs.mkdir cancelled")?;
    if created.machine_id != machine {
        return Err("Unexpected machine answered fs.mkdir".into());
    }
    if let Some(error) = created.error {
        return Err(error);
    }
    let path = format!(
        "{}/{}-{}",
        dir,
        uuid::Uuid::new_v4(),
        crate::sanitize_attachment_name(name)
    );
    let result = write(client, pending, machine, &path, &bytes, false).await?;
    if let Some(error) = result.error {
        return Err(error);
    }
    Ok(path)
}
