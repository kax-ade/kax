//! Port of `packages/daemon/src/archive/client.test.ts`.
//!
//! The TypeScript injects a mock `fetch` keyed by `"<METHOD> <url>"` and asserts on the
//! `authorization` header; this does the same through [`HttpTransport`]. The one place the Rust
//! assertion is stronger is the request *body*, which the TypeScript never inspects here —
//! serialising a lease field as `null` instead of omitting it would pass every vitest assertion
//! in that file and be rejected by the relay's zod schema.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use cadre_archive::archiver::{ArchiveClientLike, ContentsQuery};
use cadre_archive::client::{ArchiveClient, ArchiveClientOptions, TokenSource};
use cadre_archive::error::Result;
use cadre_archive::http::{HttpRequest, HttpResponse, HttpTransport};
use cadre_protocol::generated::{
    ArchiveCreateRequest, ArchiveVendorSchema, ChunkRegisterRequest, WriterLease,
};
use serde_json::json;

/// `mockFetchFor`: a map from `"<METHOD> <url>"` to a scripted response.
struct MapFetch {
    routes: HashMap<String, (u16, serde_json::Value)>,
    seen: Mutex<Vec<HttpRequest>>,
}

impl MapFetch {
    fn new(routes: &[(&str, u16, serde_json::Value)]) -> Arc<Self> {
        Arc::new(Self {
            routes: routes
                .iter()
                .map(|(key, status, body)| ((*key).to_owned(), (*status, body.clone())))
                .collect(),
            seen: Mutex::new(Vec::new()),
        })
    }

    fn seen(&self) -> Vec<HttpRequest> {
        self.seen.lock().expect("seen poisoned").clone()
    }
}

#[async_trait]
impl HttpTransport for MapFetch {
    async fn send(&self, request: HttpRequest) -> Result<HttpResponse> {
        let key = format!("{} {}", request.method, request.url);
        self.seen.lock().expect("seen poisoned").push(request);
        let (status, body) = self
            .routes
            .get(&key)
            .unwrap_or_else(|| panic!("no mock for {key}"))
            .clone();
        Ok(HttpResponse {
            status,
            body: serde_json::to_vec(&body).unwrap(),
        })
    }
}

struct FixedToken(&'static str, Mutex<usize>);

#[async_trait]
impl TokenSource for FixedToken {
    async fn token(&self) -> Result<String> {
        *self.1.lock().expect("token counter poisoned") += 1;
        Ok(self.0.to_owned())
    }
}

fn archive_json() -> serde_json::Value {
    json!({
        "id": "A1", "sessionId": "S", "workspaceId": "W", "ownerUserId": "U",
        "vendor": "claude", "status": "active", "currentKeyId": 0, "chunkCount": 0,
        "totalBytes": 0, "createdAt": 0, "updatedAt": 0,
        "ownerRecoveryPublicKey": "UPK", "orgRecoveryPublicKey": null
    })
}

fn client(transport: Arc<dyn HttpTransport>, token: &str, source: Arc<FixedToken>) -> ArchiveClient {
    ArchiveClient::new(ArchiveClientOptions {
        // The trailing slash is stripped, so this must produce `http://relay/archives`.
        base_url: "http://relay/".to_owned(),
        token: token.to_owned(),
        get_token: source,
        transport,
    })
}

fn create_body() -> ArchiveCreateRequest {
    ArchiveCreateRequest {
        session_id: "S".to_owned(),
        machine_id: None,
        workspace_id: "W".to_owned(),
        owner_user_id: "U".to_owned(),
        vendor: ArchiveVendorSchema::Claude,
        parent_session_id: None,
    }
}

#[tokio::test]
async fn creates_an_archive() {
    let fetch = MapFetch::new(&[("POST http://relay/archives", 200, archive_json())]);
    let c = client(
        fetch.clone(),
        "T",
        Arc::new(FixedToken("T", Mutex::new(0))),
    );

    let info = c.create_archive(create_body()).await.expect("create");

    assert_eq!(info.id, "A1");
    let sent = &fetch.seen()[0];
    assert!(sent
        .headers
        .contains(&("authorization".to_owned(), "Bearer T".to_owned())));
    assert!(sent
        .headers
        .contains(&("content-type".to_owned(), "application/json".to_owned())));
}

#[tokio::test]
async fn returns_none_for_find_archive_404() {
    let fetch = MapFetch::new(&[(
        "GET http://relay/archives/S",
        404,
        json!({ "error": "not found" }),
    )]);
    let c = client(fetch, "T", Arc::new(FixedToken("T", Mutex::new(0))));
    assert!(c.find_archive("S").await.expect("find").is_none());
}

#[tokio::test]
async fn gets_archive_contents_with_and_without_fork_grant_selectors() {
    let contents = json!({
        "archive": archive_json(),
        "chunks": [{ "index": 0, "keyId": 0, "nonce": "n", "size": 10, "getUrl": "https://archive.test/chunk" }],
        "unwraps": [{ "kind": "grant", "boxed": "bk", "nonce": "wn", "senderPublicKey": "spk", "keyId": 0 }],
        "urlTtlSeconds": 60
    });
    let fetch = MapFetch::new(&[
        ("GET http://relay/archives/S/contents", 200, contents.clone()),
        (
            "GET http://relay/archives/S/contents?grantMachineId=m-1&grantSessionId=s-new",
            200,
            contents,
        ),
    ]);
    let c = client(fetch, "T", Arc::new(FixedToken("T", Mutex::new(0))));

    let plain = c
        .get_archive_contents("S", ContentsQuery::default())
        .await
        .expect("contents");
    assert_eq!(plain.chunks.len(), 1);

    let scoped = c
        .get_archive_contents(
            "S",
            ContentsQuery {
                grant_machine_id: Some("m-1".to_owned()),
                grant_session_id: Some("s-new".to_owned()),
            },
        )
        .await
        .expect("contents");
    assert_eq!(scoped.unwraps.len(), 1);
}

#[tokio::test]
async fn throws_an_http_error_for_a_412() {
    let fetch = MapFetch::new(&[(
        "POST http://relay/archives",
        412,
        json!({ "error": "session owner has no recovery key" }),
    )]);
    let c = client(fetch, "T", Arc::new(FixedToken("T", Mutex::new(0))));

    let err = c.create_archive(create_body()).await.expect_err("412");

    assert_eq!(err.http_status(), Some(412));
    // The body survives verbatim; the archiver's 409 dispatch depends on it.
    assert!(err.to_string().contains("no recovery key"), "{err}");
}

/// One refresh, one replay, and the replay must carry the *new* header — a replay with the
/// expired token would loop forever.
#[tokio::test]
async fn refreshes_the_token_once_on_a_401_and_retries() {
    struct Refreshing {
        calls: Mutex<usize>,
        seen: Mutex<Vec<Option<String>>>,
    }

    #[async_trait]
    impl HttpTransport for Refreshing {
        async fn send(&self, request: HttpRequest) -> Result<HttpResponse> {
            let mut calls = self.calls.lock().expect("calls poisoned");
            *calls += 1;
            let nth = *calls;
            drop(calls);
            self.seen.lock().expect("seen poisoned").push(
                request
                    .headers
                    .iter()
                    .find(|(name, _)| name == "authorization")
                    .map(|(_, value)| value.clone()),
            );
            if nth == 1 {
                return Ok(HttpResponse {
                    status: 401,
                    body: b"expired".to_vec(),
                });
            }
            Ok(HttpResponse {
                status: 200,
                body: serde_json::to_vec(&archive_json()).unwrap(),
            })
        }
    }

    let transport = Arc::new(Refreshing {
        calls: Mutex::new(0),
        seen: Mutex::new(Vec::new()),
    });
    let source = Arc::new(FixedToken("NEW", Mutex::new(0)));
    let c = client(transport.clone(), "OLD", source.clone());

    let info = c.find_archive("S").await.expect("find").expect("some");

    assert_eq!(info.id, "A1");
    assert_eq!(*source.1.lock().unwrap(), 1, "token refreshed exactly once");
    assert_eq!(
        transport.seen.lock().unwrap().clone(),
        vec![
            Some("Bearer OLD".to_owned()),
            Some("Bearer NEW".to_owned())
        ]
    );
}

#[tokio::test]
async fn put_uploads_object_bytes_verbatim_without_the_relay_token() {
    struct Capture(Mutex<Option<HttpRequest>>);

    #[async_trait]
    impl HttpTransport for Capture {
        async fn send(&self, request: HttpRequest) -> Result<HttpResponse> {
            *self.0.lock().expect("capture poisoned") = Some(request);
            Ok(HttpResponse {
                status: 200,
                body: Vec::new(),
            })
        }
    }

    let transport = Arc::new(Capture(Mutex::new(None)));
    let c = client(
        transport.clone(),
        "T",
        Arc::new(FixedToken("T", Mutex::new(0))),
    );

    c.put_object("http://minio/presigned", &[1, 2, 3])
        .await
        .expect("put");

    let sent = transport.0.lock().unwrap().clone().expect("a request");
    assert_eq!(sent.method, "PUT");
    assert_eq!(sent.body.as_deref(), Some(&[1u8, 2, 3][..]));
    // A presigned URL carries its own credentials; sending the relay bearer token would leak it
    // to the object store.
    assert!(
        !sent.headers.iter().any(|(name, _)| name == "authorization"),
        "{:?}",
        sent.headers
    );
}

/// The lease fields must be **absent** when there is no lease, not `null`.
#[tokio::test]
async fn omits_lease_fields_entirely_when_there_is_no_lease() {
    let fetch = MapFetch::new(&[(
        "POST http://relay/archives/S/chunks",
        200,
        json!({ "index": 0, "keyId": 0, "objectKey": "k", "putUrl": "u", "ttlSeconds": 60 }),
    )]);
    let c = client(
        fetch.clone(),
        "T",
        Arc::new(FixedToken("T", Mutex::new(0))),
    );

    c.register_chunk(
        "S",
        ChunkRegisterRequest {
            index: 0,
            expected_key_id: Some(0),
            fence_epoch: None,
            writer_id: None,
        },
    )
    .await
    .expect("register");

    let body: serde_json::Value =
        serde_json::from_slice(fetch.seen()[0].body.as_ref().unwrap()).unwrap();
    assert_eq!(body, json!({ "index": 0, "expectedKeyId": 0 }));
}

#[tokio::test]
async fn carries_the_lease_on_rotate_key() {
    let fetch = MapFetch::new(&[(
        "POST http://relay/archives/S/rotate-key",
        200,
        json!({ "newKeyId": 3 }),
    )]);
    let c = client(
        fetch.clone(),
        "T",
        Arc::new(FixedToken("T", Mutex::new(0))),
    );

    c.rotate_key_epoch(
        "S",
        Some("op-1"),
        Some(&WriterLease {
            fence_epoch: 4,
            writer_id: "w".to_owned(),
        }),
    )
    .await
    .expect("rotate");

    let body: serde_json::Value =
        serde_json::from_slice(fetch.seen()[0].body.as_ref().unwrap()).unwrap();
    assert_eq!(
        body,
        json!({ "reason": "resume", "operationId": "op-1", "fenceEpoch": 4, "writerId": "w" })
    );
}

/// A session id is not guaranteed to be a UUID forever, and a `/` in one would silently address
/// a different route.
#[tokio::test]
async fn percent_encodes_the_session_id() {
    let fetch = MapFetch::new(&[(
        "GET http://relay/archives/a%2Fb%20c",
        404,
        json!({ "error": "not found" }),
    )]);
    let c = client(fetch, "T", Arc::new(FixedToken("T", Mutex::new(0))));
    assert!(c.find_archive("a/b c").await.expect("find").is_none());
}
