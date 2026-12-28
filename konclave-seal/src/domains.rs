//! The closed list of domain separators Konclave signs or hashes under (ADR-0012 D2).
//!
//! Every message the Rust crates sign, every canonical form they hash for a signature, and the
//! plaintext of the sealed v2 signing request (where the domain binds what kind of message it is;
//! the v1 request and the viewing-key envelope carry none) starts with one of these. Two things that
//! are not signed or hashed for a signature are on the list too: the hybrid box's key-derivation
//! label ([`XWING_BOX_V1`]) and the domain of its body commitment ([`BODY_COMMIT_V1`]), so each has
//! one spelling. The other key-derivation labels, AEAD associated data like the DKG sealing's, and
//! the browser's fingerprint strings are not on the list. They live here only, so two messages
//! cannot share a prefix by accident and a new one is added where the others can be seen. A scan
//! (tests/one_home_for_domains.rs) refuses a domain literal anywhere else in the Rust crates.

/// Room messages (signing and creation rooms).
pub const ROOM: &[u8] = b"konclave-room-v1\0";
/// A seat certificate.
pub const SEAT: &[u8] = b"konclave-seat-v1\0";
/// The public key package digest.
pub const PKP: &[u8] = b"konclave-pkp-v1\0";
/// The read-key hash.
pub const READKEY: &[u8] = b"konclave-readkey-v1\0";
/// A governance write signed with the device write key (ADR-0011 D2).
pub const WRITE_V1: &[u8] = b"konclave-write-v1\0";
/// A vote over a proposal's content hash.
pub const VOTE_V2: &[u8] = b"konclave-vote-v2\0";
/// A device's statement that it signed a sighash for a content.
pub const SIGNED_V1: &[u8] = b"konclave-signed-v1\0";
/// A proposal's canonical content bytes.
pub const PROPOSAL_V1: &[u8] = b"konclave-proposal-v1\0";
/// The hash over a proposal's canonical content.
pub const PROPOSAL_HASH_V1: &[u8] = b"konclave-proposal-hash-v1\0";
/// A signing request's plaintext, as the coordinator seals it to the devices (SignRequest v2, #821).
pub const SIGN_REQUEST_V2: &[u8] = b"konclave-sign-request-v2\0";
/// The label of the hybrid box's key derivation (ADR-0013 Amendment 3), passed to the box as it
/// stands, terminator included.
pub const XWING_BOX_V1: &[u8] = b"konclave-xwing-box-v1\0";
/// The domain of a hybrid envelope's body commitment, `SHA-256(BODY_COMMIT_V1 || K)`.
pub const BODY_COMMIT_V1: &[u8] = b"konclave-body-commit-v1\0";
/// Reserved for the demo signer, which may sign only messages under this prefix.
pub const DEMO_V1: &[u8] = b"konclave-demo-v1\0";

/// Every domain above.
pub const ALL: [&[u8]; 13] = [
    ROOM,
    SEAT,
    PKP,
    READKEY,
    WRITE_V1,
    VOTE_V2,
    SIGNED_V1,
    PROPOSAL_V1,
    PROPOSAL_HASH_V1,
    SIGN_REQUEST_V2,
    XWING_BOX_V1,
    BODY_COMMIT_V1,
    DEMO_V1,
];
