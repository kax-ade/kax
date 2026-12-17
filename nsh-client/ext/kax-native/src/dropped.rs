//! Desktop drops provide local file URLs, not the bytes the picker provides.
use std::{fs, io::Read};
use url::Url;

const LIMIT: u64 = 32 * 1024 * 1024;
const TOO_LARGE: &str = "Attachments are limited to 32 MB.";
const INVALID: &str = "Drop a local file to attach it.";
const UNREADABLE: &str = "Could not read dropped file.";

pub(super) fn read(uri: &str) -> Result<String, String> {
    let url = Url::parse(uri).map_err(|_| INVALID)?;
    if url.scheme() != "file" || url.host().is_some() || url.path().starts_with("//") {
        return Err(INVALID.into());
    }
    let path = url.to_file_path().map_err(|_| INVALID)?;
    let name = path.file_name().and_then(|s| s.to_str()).ok_or(INVALID)?;
    let meta = fs::symlink_metadata(&path).map_err(|_| UNREADABLE)?;
    if !meta.is_file() {
        return Err(INVALID.into());
    }
    if meta.len() > LIMIT {
        return Err(TOO_LARGE.into());
    }
    let mut bytes = Vec::new();
    fs::File::open(&path)
        .and_then(|file| file.take(LIMIT + 1).read_to_end(&mut bytes))
        .map_err(|_| UNREADABLE)?;
    if bytes.len() as u64 > LIMIT {
        return Err(TOO_LARGE.into());
    }
    Ok(serde_json::json!({
        "name": name,
        "bytes": bytes.len(),
        "payload": kax_transport::base64_encode(&bytes),
    })
    .to_string())
}

#[test]
fn local_regular_files_only() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("a #1.png");
    let uri = Url::from_file_path(&path).unwrap();
    fs::write(&path, [0, 255, 128]).unwrap();
    let result: serde_json::Value = serde_json::from_str(&read(uri.as_str()).unwrap()).unwrap();
    assert_eq!(result["name"], "a #1.png");
    assert_eq!(result["payload"], "AP+A");
    fs::File::create(&path).unwrap().set_len(LIMIT + 1).unwrap();
    assert_eq!(read(uri.as_str()).unwrap_err(), TOO_LARGE);
    assert!(read(Url::from_file_path(dir.path()).unwrap().as_str()).is_err());
    for bad in [
        "https://example.org/image",
        "file://server/share/file",
        "file:////server/share/file",
    ] {
        assert_eq!(read(bad).unwrap_err(), INVALID);
    }
}
