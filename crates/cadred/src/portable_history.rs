//! The portable CADRE transcript an archive seals beside the vendor's raw one.
//!
//! The glue between `cadre-archive` (which seals and uploads, and links no adapter) and
//! `cadre_adapter::portable` (which builds the document from the same history readers
//! `session.history` uses). Lives here because this crate is the composition root that already
//! holds both; see `packages/protocol/src/portable-history.ts` for the format.

use std::path::Path;

use cadre_adapter::history::HistoryError;
use cadre_adapter::portable::{build_portable_transcript, PortableRequest};
use cadre_archive::{ArchiveError, BuiltProjection, ProjectionSource};
use cadre_protocol::generated::{ArchiveVendorSchema, Vendor};

/// Builds a session's projection on a blocking thread: it reads and resolves the whole transcript.
#[derive(Debug, Clone, Copy, Default)]
pub struct PortableHistory;

#[async_trait::async_trait]
impl ProjectionSource for PortableHistory {
    async fn build(
        &self,
        transcript_path: &Path,
        vendor: ArchiveVendorSchema,
        session_id: &str,
        revision: i64,
    ) -> cadre_archive::Result<Option<BuiltProjection>> {
        let path = transcript_path.to_path_buf();
        let session_id = session_id.to_owned();
        let produced_at = crate::timestamps::now_utc_millis();
        tokio::task::spawn_blocking(move || {
            build_document(&path, vendor, &session_id, revision, produced_at)
        })
        .await
        .map_err(|err| ArchiveError::message(format!("projection task failed: {err}")))?
    }
}

fn build_document(
    path: &Path,
    vendor: ArchiveVendorSchema,
    session_id: &str,
    revision: i64,
    produced_at: String,
) -> cadre_archive::Result<Option<BuiltProjection>> {
    let vendor = match vendor {
        ArchiveVendorSchema::Claude => Vendor::Claude,
        ArchiveVendorSchema::Codex => Vendor::Codex,
        ArchiveVendorSchema::Gemini => Vendor::Gemini,
    };
    let producer = format!("cadred {}", crate::CADRE_VERSION);
    let req = PortableRequest {
        session_id,
        revision,
        produced_at,
        producer: &producer,
        max_bytes: None,
        asset_budget: None,
    };
    match build_portable_transcript(path, vendor, &req) {
        Ok(document) => {
            // The coverage the builder measured, not one taken here: `read_full` reads the file to
            // the byte, so this is exactly the history the events were reconstructed from, and it is
            // what lets a reader see that a later resume appended turns this revision lacks.
            let covers_bytes = document.extra.cadre.coverage.source_bytes;
            serde_json::to_vec(&document)
                .map(|bytes| {
                    Some(BuiltProjection {
                        document: bytes,
                        covers_bytes,
                    })
                })
                .map_err(|err| ArchiveError::Decode(err.to_string()))
        }
        // No reader for this vendor: the archive keeps its raw transcript only, rather than a
        // projection guessed through somebody else's parser.
        Err(HistoryError::UnsupportedVendor(_)) => Ok(None),
        Err(err) => Err(ArchiveError::message(format!(
            "the portable transcript could not be built: {err}"
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cadre_protocol::generated::{AtifStepSource, AtifTrajectory, PortableTranscript};
    use std::io::Write as _;

    /// What the daemon seals parses as the protocol's `AtifTrajectory` — the version-2 portable
    /// transcript — end to end through the trait the archiver calls.
    #[tokio::test]
    async fn the_sealed_document_is_an_atif_portable_transcript() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("s.jsonl");
        let mut file = std::fs::File::create(&path).expect("fixture");
        writeln!(
            file,
            "{}",
            serde_json::json!({ "type": "user", "uuid": "u-0", "parentUuid": null,
                "timestamp": "2026-10-01T00:00:00.000Z",
                "message": { "role": "user", "content": "hello" } })
        )
        .expect("fixture");
        drop(file);

        let built = PortableHistory
            .build(&path, ArchiveVendorSchema::Claude, "s-1", 1)
            .await
            .expect("built")
            .expect("claude has a reader");
        // Coverage is the file it read, so a later resume's projection is distinguishable from this
        // one by a reader comparing it against the archive's own chunk sizes.
        assert_eq!(
            built.covers_bytes,
            i64::try_from(std::fs::metadata(&path).expect("meta").len()).expect("len")
        );
        let document: AtifTrajectory = serde_json::from_slice(&built.document).expect("schema");
        let root = &document.extra.cadre;
        assert_eq!(root.coverage.source_bytes, built.covers_bytes);
        assert_eq!(root.format, PortableTranscript::FORMAT);
        assert_eq!(root.version, 2);
        assert_eq!(root.provider, "claude");
        assert_eq!(document.schema_version, "ATIF-v1.7");
        assert_eq!(document.session_id.as_deref(), Some("s-1"));
        assert!(root.producer.name.starts_with("cadred "));
        assert_eq!(document.steps.len(), 1);
        assert_eq!(document.steps[0].source, AtifStepSource::User);
        assert_eq!(document.steps[0].message, Some(serde_json::json!("hello")));
    }

    #[tokio::test]
    async fn an_antigravity_transcript_seals_a_gemini_projection() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("transcript.jsonl");
        std::fs::write(
            &path,
            concat!(
                r#"{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-04T17:29:46Z","content":"<USER_REQUEST>\nhello\n</USER_REQUEST>"}"#,
                "\n",
            ),
        )
        .expect("fixture");
        let built = PortableHistory
            .build(&path, ArchiveVendorSchema::Gemini, "s-1", 1)
            .await
            .expect("not an error")
            .expect("gemini projection");
        let document: AtifTrajectory = serde_json::from_slice(&built.document).expect("schema");
        let root = &document.extra.cadre;
        assert_eq!(root.provider, "gemini");
        assert_eq!(document.schema_version, "ATIF-v1.7");
        assert_eq!(document.steps.len(), 1);
        assert_eq!(document.steps[0].source, AtifStepSource::User);
        assert_eq!(document.steps[0].message, Some(serde_json::json!("hello")));
    }
}
