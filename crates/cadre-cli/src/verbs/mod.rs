//! The client verbs — everything that talks to a daemon or a relay rather than starting one.
//!
//! PR 2 of the port carries the **read-only** half: `cadre ps`'s roster, the two relay REST calls
//! it and `cadre attach` are built on, and the session-event formatter the attach-shaped verbs
//! render with. `spawn`, `attach` and `run` are PR 3.
//!
//! # Why `cadre ps` is not dispatched yet, stated where it will be looked for
//!
//! Everything below `printPsRoster` is here and tested. What is missing is one crate:
//! `packages/transport/src/relay-client.ts`'s **client-side** `RelayTransportClient`, which has no
//! Rust port anywhere in this workspace. `cadre_forwarder::multi_machine`'s own module docs say so
//! outright — its `client_factory` is a *required* option precisely because "that file is not
//! ported anywhere in this workspace" — and `cadre-relay-client` is the raw-WebSocket ingress
//! client for the daemon's side, with `KeyGrant`/secretbox unwrapping listed under "deliberately
//! absent".
//!
//! `cadre ps` reads its sessions from `session.list.result` frames that arrive over exactly that
//! transport (`cli.ts:1187-1203`), so a `ps` wired to the roster alone would print `  (no sessions)`
//! under every online machine — including machines running other people's work. That is not a
//! degraded answer, it is a confident wrong one, and it is invisible to the reader. So the verb
//! stays unregistered and this module says why, in the same spirit as [`crate::lib`]'s
//! "named rather than stubbed".

pub mod ps;
pub mod ps_verb;
pub mod relay_rest;
pub mod run_wrapper;
pub mod session_client;
pub mod session_format;
