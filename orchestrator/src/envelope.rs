//! The hybrid seal-to-many envelope (#481). The writer and the reader both live in
//! `konclave-seal::envelope` now (#642): one crate makes the v1 hex JSON shape and one opens it,
//! so the two ends cannot drift. This module keeps the path the callers use.
//! `orchestrator/tests/sign_request_read_roundtrip.rs` holds the coordinator's use of it and the
//! device's reader together.

pub use konclave_seal::envelope::{seal_to_devices, SealedEnvelope};
