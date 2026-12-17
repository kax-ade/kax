//! ATIF export, matching packages/client/src/crypto/atif-bundle.ts.
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::io::{Cursor, Write};
use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

fn asset_path(hash: &str, mime: &str) -> String {
    let (dir, ext) = match mime {
        "image/png" => ("images", "png"),
        "image/jpeg" => ("images", "jpg"),
        "image/gif" => ("images", "gif"),
        "image/webp" => ("images", "webp"),
        "image/avif" => ("files", "avif"),
        "image/bmp" => ("files", "bmp"),
        "image/svg+xml" => ("files", "svg"),
        "application/pdf" => ("files", "pdf"),
        "application/json" => ("files", "json"),
        "text/plain" => ("files", "txt"),
        "text/markdown" => ("files", "md"),
        _ => ("files", "bin"),
    };
    format!("{dir}/{hash}.{ext}")
}

fn extract(doc: &mut Value, files: &mut BTreeMap<String, Vec<u8>>) -> Result<(), String> {
    if let Some(root) = doc.pointer_mut("/extra/kax").and_then(Value::as_object_mut)
        && let Some(Value::Object(assets)) = root.remove("assets")
    {
        let mut paths = Map::new();
        for (hash, asset) in assets {
            if hash.len() != 64
                || !hash
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            {
                continue;
            }
            let (Some(mime), Some(data)) = (asset["mediaType"].as_str(), asset["data"].as_str())
            else {
                continue;
            };
            let path = asset_path(&hash, mime);
            let bytes = kax_crypto::b64_decode(data).map_err(|_| "Invalid attachment.")?;
            if kax_crypto::sha256_hex(&bytes) != hash {
                return Err("Invalid attachment digest.".into());
            }
            files.entry(path.clone()).or_insert(bytes);
            paths.insert(hash, Value::String(path));
        }
        if !paths.is_empty() {
            root.insert("assetFiles".into(), Value::Object(paths));
        }
    }
    if let Some(children) = doc
        .get_mut("subagent_trajectories")
        .and_then(Value::as_array_mut)
    {
        for child in children {
            extract(child, files)?;
        }
    }
    Ok(())
}

pub(in crate::relay) fn pack(text: &str) -> Result<Vec<u8>, String> {
    let mut doc: Value = serde_json::from_str(text).map_err(|_| "Invalid trajectory.")?;
    let mut files = BTreeMap::new();
    extract(&mut doc, &mut files)?;
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    let err = "Could not write bundle.";
    zip.start_file("trajectory.json", opts).map_err(|_| err)?;
    serde_json::to_writer_pretty(&mut zip, &doc).map_err(|_| err)?;
    zip.write_all(b"\n").map_err(|_| err)?;
    for (path, bytes) in files {
        zip.start_file(path, opts).map_err(|_| err)?;
        zip.write_all(&bytes).map_err(|_| err)?;
    }
    Ok(zip.finish().map_err(|_| err)?.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn embedded_assets_keep_their_own_paths() {
        let hash = kax_crypto::sha256_hex(b"shared");
        let asset =
            |mime: &str| serde_json::json!({(hash.clone()):{"mediaType":mime,"data":"c2hhcmVk"}});
        let raw = serde_json::json!({
            "extra":{"kax":{"assets":asset("text/plain")}},
            "subagent_trajectories":[{"extra":{"kax":{"assets":asset("image/png")}}}]
        });
        let bytes = pack(&raw.to_string()).unwrap();
        let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();
        let doc: Value = serde_json::from_reader(zip.by_name("trajectory.json").unwrap()).unwrap();
        let child = &doc["subagent_trajectories"][0]["extra"]["kax"];
        assert!(child.get("assets").is_none());
        assert_eq!(child["assetFiles"][&hash], format!("images/{hash}.png"));
        assert_eq!(zip.len(), 3);
        assert!(zip.by_name(&format!("files/{hash}.txt")).is_ok());
        let mut corrupt = raw;
        corrupt["extra"]["kax"]["assets"][&hash]["data"] = Value::String("AA==".into());
        assert!(pack(&corrupt.to_string()).is_err());
    }
    #[test]
    fn exports_the_producers_trajectory_and_referenced_images() {
        let raw = include_str!(
            "../../../../../../crates/kax-adapter/tests/fixtures/atif/media-trajectory.json"
        );
        let bytes = pack(raw).unwrap();
        let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();
        let doc: Value = serde_json::from_reader(zip.by_name("trajectory.json").unwrap()).unwrap();
        assert!(doc.pointer("/extra/kax/assets").is_none());
        let files = doc
            .pointer("/extra/kax/assetFiles")
            .unwrap()
            .as_object()
            .unwrap();
        assert_eq!(files.len(), 2);
        for (id, path) in files {
            assert_eq!(path, &format!("images/{id}.png"));
            assert!(zip.by_name(path.as_str().unwrap()).unwrap().size() > 0);
        }
    }
}
