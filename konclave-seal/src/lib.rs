//! Konclave's confidential-channel primitive (ECIES over X25519), shared by the browser signer
//! (`konclave-wasm`) and the hosted helper (`orchestrator`) so ONE implementation seals both the
//! DKG round-2 packages and the SignRequest (#63 / ADR-0007 I3). A blind or hostile relay carries
//! only ciphertext: an ephemeral X25519 key -> HKDF-SHA256 -> an XChaCha20-Poly1305 box.
//! Confidentiality comes from here; plaintext authenticity is guaranteed independently (the DKG
//! checks each round-2 share; the transport signs every relay message).

pub mod approval;
pub mod domains;
pub mod envelope;
pub mod epochs;
pub mod formats;
pub mod hex;
pub mod proposal;
pub mod sign_request;
pub mod ufvk;

#[cfg(feature = "hybrid")]
pub mod hybrid;

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{Key, XChaCha20Poly1305, XNonce};
use hkdf::Hkdf;
use rand::rngs::OsRng;
use rand::RngCore;
use sha2::Sha256;
use x25519_dalek::{EphemeralSecret, PublicKey, StaticSecret};

const INFO: &[u8] = b"konclave-dkg-seal-v1";
const EPH_LEN: usize = 32;
const NONCE_LEN: usize = 24;

/// A device's long-term encryption keypair - separate from its FROST share. The public
/// half rides in the invite/contacts; the secret half never leaves the device.
pub struct DeviceKey {
    secret: StaticSecret,
}

impl DeviceKey {
    /// A fresh keypair from the OS CSPRNG.
    pub fn generate() -> DeviceKey {
        let mut b = [0u8; 32];
        OsRng.fill_bytes(&mut b);
        DeviceKey {
            secret: StaticSecret::from(b),
        }
    }
    /// Restore from the 32 secret bytes persisted on the device.
    pub fn from_secret_bytes(b: &[u8; 32]) -> DeviceKey {
        DeviceKey {
            secret: StaticSecret::from(*b),
        }
    }
    pub fn secret_bytes(&self) -> [u8; 32] {
        self.secret.to_bytes()
    }
    pub fn public_bytes(&self) -> [u8; 32] {
        PublicKey::from(&self.secret).to_bytes()
    }
}

/// A device's PERSISTENT comms identity for a vault, derived deterministically from its FROST
/// share (the serialized KeyPackage). Unlike `generate()` (a fresh ephemeral key), this is the
/// device's long-term identity: reproduced on every unlock from the already-sealed share, so
/// NOTHING NEW IS STORED and no key-distribution migration touches the sealed-share blob. HKDF
/// over the share with a distinct info label yields a key independent of the DKG-seal key; the
/// share cannot be recovered from the public half (HKDF is one-way). This public half is what a
/// device registers with the helper so the helper can seal the SignRequest to it (#63 / I3).
pub fn device_key_from_share(key_package: &[u8]) -> DeviceKey {
    // HKDF-SHA256 over the share with an info label distinct from the DKG-seal one, so the
    // comms key is cryptographically independent of the sealing key derived elsewhere.
    // StaticSecret::from clamps the 32 bytes, so any HKDF output is a valid X25519 secret.
    let hk = Hkdf::<Sha256>::new(None, key_package);
    let mut okm = [0u8; 32];
    hk.expand(b"konclave-device-comms-v1", &mut okm)
        .expect("hkdf expand 32 bytes never fails");
    DeviceKey::from_secret_bytes(&okm)
}

/// What a governance write is (#288 / ADR-0011). Part of the signed message, so a signature for
/// one action can never be replayed as another.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriteAction {
    Approve,
    Refuse,
    Rename,
    /// Creating a proposal or a payroll. Until #288's second half these were open: a vault id was
    /// enough to fill a vault's desk with proposals the members then had to read and refuse.
    Propose,
    /// Triggering the broadcast of a proposal that already reached quorum. The money goes where the
    /// members decided either way - what was open is the deliberate human confirm the money gate is
    /// built on, which an outsider could fire from outside the room.
    Send,
}

impl WriteAction {
    /// The tag that goes into the signed bytes. Changing one of these invalidates every signature
    /// made with the old spelling, on both sides at once.
    pub fn tag(self) -> &'static str {
        match self {
            WriteAction::Approve => "approve",
            WriteAction::Refuse => "refuse",
            WriteAction::Rename => "rename",
            WriteAction::Propose => "propose",
            WriteAction::Send => "send",
        }
    }
}

/// The canonical bytes a governance write signs.
///
/// It lives HERE, in the crate both sides already share, and not in either of them: the device
/// signs these bytes (via konclave-wasm) and the helper recomputes them to verify (via
/// orchestrator). Two implementations of this, however well tested, is a format that can drift -
/// and the failure it produces in the field is "your vote was refused", with nothing pointing at
/// the cause. One implementation makes the drift impossible instead of detectable.
///
/// `target` is the proposal id for a vote, or `old\0new` for a rename. Binding the vault, the
/// action, the target, the seat, the timestamp and the nonce means a captured signature cannot be
/// replayed as a different action, on a different proposal, or in a different vault. Variable-length
/// fields are LENGTH-PREFIXED rather than joined: `target` can itself contain a separator, so
/// ordering alone would let two distinct writes encode to the same bytes.
pub fn write_message(
    vault_id: &str,
    action: WriteAction,
    target: &str,
    seat: u16,
    ts: i64,
    nonce: &str,
) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(domains::WRITE_V1);
    for field in [vault_id, action.tag(), target, nonce] {
        out.extend_from_slice(&(field.len() as u32).to_be_bytes());
        out.extend_from_slice(field.as_bytes());
    }
    out.extend_from_slice(&seat.to_be_bytes());
    out.extend_from_slice(&ts.to_be_bytes());
    out
}

/// A device's Ed25519 key for signing governance writes, derived from the same FROST share under
/// its OWN HKDF label (#288 / ADR-0011 D1).
///
/// One device identity, two sub-keys: X25519 for sealing (above), Ed25519 for signing. The FROST
/// share itself signs only the threshold signature, the room messages and the typed statements of
/// `share_sig`; governance writes never touch it.
///
/// The label differs from the comms one, so the two keys are cryptographically independent: an
/// attacker who somehow obtained one learns nothing about the other, and neither reveals the share
/// (HKDF is one-way). Nothing new is stored - like the comms key, this is reproduced on every
/// unlock from the already-sealed share.
///
/// Returns the 32-byte seed. The caller builds the signing key from it; only the PUBLIC half is
/// ever registered or transmitted.
pub fn write_key_seed_from_share(key_package: &[u8]) -> [u8; 32] {
    let hk = Hkdf::<Sha256>::new(None, key_package);
    let mut okm = [0u8; 32];
    hk.expand(b"konclave-device-write-v1", &mut okm)
        .expect("hkdf expand 32 bytes never fails");
    okm
}

fn derive_key(shared: &[u8; 32]) -> [u8; 32] {
    let hk = Hkdf::<Sha256>::new(None, shared);
    let mut okm = [0u8; 32];
    hk.expand(INFO, &mut okm)
        .expect("hkdf expand 32 bytes never fails");
    okm
}

/// Seal `plaintext` to `recipient_pub` (32-byte X25519 public key). `aad` binds context
/// (e.g. the sender and recipient identifiers) into the tag. Wire layout:
/// `ephemeral_pub(32) ‖ nonce(24) ‖ ciphertext`.
pub fn seal(recipient_pub: &[u8; 32], plaintext: &[u8], aad: &[u8]) -> Result<Vec<u8>, String> {
    let eph = EphemeralSecret::random_from_rng(OsRng);
    let eph_pub = PublicKey::from(&eph);
    let shared = eph.diffie_hellman(&PublicKey::from(*recipient_pub));
    // #421. `x25519-dalek` deliberately does NOT reject small-order peer keys; it exposes this
    // check and leaves it to the caller. Skipping it is not a theoretical lapse: against such a
    // key the shared secret is all zeros, so `derive_key` yields a CONSTANT anyone can compute,
    // and under hybrid sealing that one box carries the body key shared with every other
    // recipient. One bad registered key would unseal the request for the whole vault.
    //
    // The ecosystem does not agree here, which is why it is easy to miss: Noise discourages the
    // check, libsodium performs it and fails, HPKE (RFC 9180 s7.1.4) requires it. For a key that
    // arrives over an unauthenticated registration endpoint, refusing is the only defensible
    // choice.
    if !shared.was_contributory() {
        return Err("seal: recipient public key has small order".to_string());
    }
    let key = derive_key(shared.as_bytes());
    let cipher = XChaCha20Poly1305::new(Key::from_slice(&key));
    let mut nonce = [0u8; NONCE_LEN];
    OsRng.fill_bytes(&mut nonce);
    let ct = cipher
        .encrypt(
            XNonce::from_slice(&nonce),
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| "seal: encrypt failed".to_string())?;
    let mut out = Vec::with_capacity(EPH_LEN + NONCE_LEN + ct.len());
    out.extend_from_slice(eph_pub.as_bytes());
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&ct);
    Ok(out)
}

/// The fixed texts of the two AEAD refusals. A reader that classifies a refusal compares against
/// these in full, never by searching the message: a message can carry text from the wire.
pub(crate) const ERR_OPEN_TAMPERED: &str = "open: wrong recipient or tampered message";
pub(crate) const ERR_OPEN_BODY_TAMPERED: &str = "open_body: wrong key or tampered message";

/// Open a sealed message with this device's secret. `aad` must equal what was sealed, or
/// the tag check fails. A wrong key or any tampering is an error, never a silent bad open.
pub fn open(device: &DeviceKey, sealed: &[u8], aad: &[u8]) -> Result<Vec<u8>, String> {
    if sealed.len() < EPH_LEN + NONCE_LEN {
        return Err("open: message too short".into());
    }
    let mut eph = [0u8; EPH_LEN];
    eph.copy_from_slice(&sealed[..EPH_LEN]);
    let mut nonce = [0u8; NONCE_LEN];
    nonce.copy_from_slice(&sealed[EPH_LEN..EPH_LEN + NONCE_LEN]);
    let ct = &sealed[EPH_LEN + NONCE_LEN..];
    let shared = device.secret.diffie_hellman(&PublicKey::from(eph));
    // The mirror of the check in `seal`, and it is not redundant. An attacker who cannot choose
    // OUR key can still choose the EPHEMERAL one on a message it sends us, reaching the same
    // constant key. The AEAD tag does not save us there: the attacker derives that key too, so
    // its tag is correct and the message opens. Refuse before the tag, not after.
    if !shared.was_contributory() {
        return Err("open: the message's ephemeral key has small order".to_string());
    }
    let key = derive_key(shared.as_bytes());
    let cipher = XChaCha20Poly1305::new(Key::from_slice(&key));
    cipher
        .decrypt(XNonce::from_slice(&nonce), Payload { msg: ct, aad })
        .map_err(|_| ERR_OPEN_TAMPERED.to_string())
}

// ---------- Hybrid sealing: encrypt a large body ONCE, seal only the small key to each recipient ----
//
// Sealing a whole SignRequest to EACH device (via `seal`) multiplies the ~PCZT-sized body by the
// signer count and blew the relay's 128 KiB message cap for a real send (#63). Hybrid fixes that: the
// helper encrypts the body once under a random symmetric key (`seal_body`) and `seal`s only that
// 32-byte key to each device, so the wire is ~one body plus a tiny box per device - flat in the
// signer count. Each device opens its box for the key, then `open_body`s the shared body.

/// A fresh 32-byte symmetric key for hybrid sealing, from the OS CSPRNG.
pub fn random_key() -> [u8; 32] {
    let mut k = [0u8; 32];
    OsRng.fill_bytes(&mut k);
    k
}

/// Encrypt `plaintext` under a raw 32-byte key (XChaCha20-Poly1305). Wire: `nonce(24) ‖ ciphertext`.
pub fn seal_body(key: &[u8; 32], plaintext: &[u8]) -> Vec<u8> {
    seal_body_aad(key, plaintext, b"")
}

/// Decrypt what `seal_body` produced. A wrong key or any tampering is an error, never a bad open.
pub fn open_body(key: &[u8; 32], sealed: &[u8]) -> Result<Vec<u8>, String> {
    open_body_aad(key, sealed, b"")
}

/// The one body AEAD: [`seal_body`] with associated data. The hybrid envelope binds its kind, its
/// recipient ids and its commit here; `seal_body` is the empty case.
pub(crate) fn seal_body_aad(key: &[u8; 32], plaintext: &[u8], aad: &[u8]) -> Vec<u8> {
    let mut nonce = [0u8; NONCE_LEN];
    OsRng.fill_bytes(&mut nonce);
    seal_body_with_nonce(key, &nonce, plaintext, aad)
}

/// [`seal_body_aad`] with the nonce given. The random entry point above and the known-answer
/// vectors both go through this, so there is one encryption of a body.
pub(crate) fn seal_body_with_nonce(
    key: &[u8; 32],
    nonce: &[u8; NONCE_LEN],
    plaintext: &[u8],
    aad: &[u8],
) -> Vec<u8> {
    let cipher = XChaCha20Poly1305::new(Key::from_slice(key));
    let ct = cipher
        .encrypt(
            XNonce::from_slice(nonce),
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .expect("xchacha20-poly1305 encryption never fails");
    let mut out = Vec::with_capacity(NONCE_LEN + ct.len());
    out.extend_from_slice(nonce);
    out.extend_from_slice(&ct);
    out
}

/// The one body opening: [`open_body`] with associated data, which must equal what was sealed.
pub(crate) fn open_body_aad(key: &[u8; 32], sealed: &[u8], aad: &[u8]) -> Result<Vec<u8>, String> {
    if sealed.len() < NONCE_LEN {
        return Err("open_body: message too short".into());
    }
    let mut nonce = [0u8; NONCE_LEN];
    nonce.copy_from_slice(&sealed[..NONCE_LEN]);
    let ct = &sealed[NONCE_LEN..];
    let cipher = XChaCha20Poly1305::new(Key::from_slice(key));
    cipher
        .decrypt(XNonce::from_slice(&nonce), Payload { msg: ct, aad })
        .map_err(|_| ERR_OPEN_BODY_TAMPERED.to_string())
}

/// Seal a hybrid body key to one device. The AAD is the recipient's own public key, so a box cannot
/// be lifted out of one device's slot and replayed into another's. The coordinator's envelope and the
/// v2 signing request both box through this, so the rule is written once in Rust. The browser
/// opens a box only behind the WASM bindings, through `open_envelope` and `sign_request::open_v2`.
pub fn seal_key_box(recipient_pub: &[u8; 32], body_key: &[u8; 32]) -> Result<Vec<u8>, String> {
    seal(recipient_pub, body_key, recipient_pub)
}

/// Open this device's box for the hybrid body key (the mirror of `seal_key_box`).
pub fn open_key_box(device: &DeviceKey, sealed: &[u8]) -> Result<[u8; 32], String> {
    open(device, sealed, &device.public_bytes())?
        .try_into()
        .map_err(|_| "open: body key is not 32 bytes".to_string())
}

/// Every action, so a caller cannot iterate a list that is missing one.
///
/// The tags are the signed bytes: a verifier that does not know a tag rejects every signature made
/// with it, and a signer that does not know one cannot make it. Two lists in two crates is how that
/// pair drifts, so the list lives here and the tests below walk it.
pub const ALL_WRITE_ACTIONS: [WriteAction; 5] = [
    WriteAction::Approve,
    WriteAction::Refuse,
    WriteAction::Rename,
    WriteAction::Propose,
    WriteAction::Send,
];

/// Whether two names are one member's. The one comparison every name check makes: whitespace at the
/// edges is ignored and nothing else is. Votes, rosters and the creation read this.
pub fn same_member(a: &str, b: &str) -> bool {
    a.trim() == b.trim()
}

pub mod build_status;

#[cfg(feature = "pczt")]
pub mod spends;

#[cfg(feature = "receivers")]
pub mod receivers;

#[cfg(feature = "receivers")]
pub mod destination;

#[cfg(feature = "share-sig")]
pub mod share_sig;

#[cfg(test)]
mod tests {
    #[test]
    fn write_message_v1_matches_the_hand_written_bytes() {
        // The governance write the released apps sign today: any byte change refuses their votes.
        let mut want = b"konclave-write-v1\0".to_vec();
        for f in [&b"ab"[..], b"approve", b"p1", b"n"] {
            want.extend((f.len() as u32).to_be_bytes());
            want.extend(f);
        }
        want.extend([0, 2]);
        want.extend(7i64.to_be_bytes());
        assert_eq!(
            super::write_message("ab", super::WriteAction::Approve, "p1", 2, 7, "n"),
            want
        );
    }

    /// #288 / ADR-0011 D1. Nothing is stored, so the key MUST be reproducible from the share alone -
    /// and it must be independent of the comms key, or one identity's compromise is both.
    #[test]
    fn the_write_seed_is_deterministic_and_independent_of_the_comms_key() {
        let share = b"a serialized key package, for the test";
        let other = b"a different device's share";

        assert_eq!(
            write_key_seed_from_share(share),
            write_key_seed_from_share(share),
            "same share, same seed - it is reproduced on every unlock, never stored"
        );
        assert_ne!(
            write_key_seed_from_share(share),
            write_key_seed_from_share(other),
            "a different device gets a different key"
        );
        assert_ne!(
            write_key_seed_from_share(share).to_vec(),
            device_key_from_share(share).secret_bytes().to_vec(),
            "the write key and the comms key are different keys from the same share"
        );
        assert_ne!(
            write_key_seed_from_share(share).to_vec(),
            share.to_vec(),
            "and neither is the share itself"
        );
    }
    use super::*;

    /// Known answers for the two device identities derived from a share. A device registration is
    /// WRITE-ONCE on the coordinator, so a change to either derivation - the HKDF label, the input,
    /// the curve step - would no longer heal on the next unlock: every member already registered would
    /// present a different key and be answered with a conflict, for good. The values below were
    /// produced by this code on 2026-10-06 and are copied here, not derived: if this test has to be
    /// changed, the registrations on the coordinator need a rotation signed by the registered key first.
    #[test]
    fn the_device_identities_derived_from_a_share_are_pinned() {
        let kp = b"konclave known-answer key package";
        let hex = |b: &[u8]| b.iter().map(|x| format!("{x:02x}")).collect::<String>();
        assert_eq!(
            hex(&device_key_from_share(kp).public_bytes()),
            "2204495a3f1c0f6d9875ac6bb965a11ae4bebde4bac2db1bf3809f025f8f5632"
        );
        assert_eq!(
            hex(&write_key_seed_from_share(kp)),
            "d50aee2ce81a8b30b374fc2d46c6fe6d9c65e67e4560ad63ebef6c1b9f1e2f48"
        );
    }

    #[test]
    fn a_body_sealed_under_a_symmetric_key_opens_only_with_that_key() {
        // Hybrid sealing (#63): the body is encrypted once; only the key is sealed per device.
        let k = random_key();
        let plaintext = b"a large SignRequest body carrying the PCZT hex".as_slice();
        let sealed = seal_body(&k, plaintext);
        assert_eq!(
            open_body(&k, &sealed).unwrap(),
            plaintext,
            "round-trips with its key"
        );
        assert!(
            open_body(&random_key(), &sealed).is_err(),
            "a different key cannot open it"
        );
        assert!(
            !sealed.windows(plaintext.len()).any(|w| w == plaintext),
            "the plaintext never appears in the sealed body",
        );
    }

    #[test]
    fn the_body_aad_is_bound_and_the_empty_one_is_the_plain_body() {
        let k = random_key();
        let sealed = seal_body_aad(&k, b"body", b"context");
        assert_eq!(open_body_aad(&k, &sealed, b"context").unwrap(), b"body");
        assert!(open_body_aad(&k, &sealed, b"other").is_err());
        assert!(open_body_aad(&k, &sealed, b"").is_err());
        // seal_body is the empty aad of the same function, in both directions.
        let plain = seal_body(&k, b"body");
        assert_eq!(open_body_aad(&k, &plain, b"").unwrap(), b"body");
        let aad_empty = seal_body_aad(&k, b"body", b"");
        assert_eq!(open_body(&k, &aad_empty).unwrap(), b"body");
        // The fixed nonce core writes `nonce || ciphertext`.
        let fixed = seal_body_with_nonce(&k, &[7u8; NONCE_LEN], b"body", b"c");
        assert_eq!(&fixed[..NONCE_LEN], &[7u8; NONCE_LEN]);
        assert_eq!(open_body_aad(&k, &fixed, b"c").unwrap(), b"body");
    }

    #[test]
    fn a_device_key_derived_from_a_share_is_deterministic_and_distinct() {
        // The persistent device identity (#63): derived from the FROST share, so it survives a
        // reload with nothing stored, and every device gets its OWN identity.
        let share_a = b"device A's serialized FROST KeyPackage bytes".as_slice();
        let share_b = b"device B's serialized FROST KeyPackage bytes".as_slice();

        // Deterministic: the same share always yields the same identity (reproduced on unlock).
        assert_eq!(
            device_key_from_share(share_a).public_bytes(),
            device_key_from_share(share_a).public_bytes(),
            "the same share must derive the same device identity every time",
        );
        // Distinct: different devices (different shares) get different identities.
        assert_ne!(
            device_key_from_share(share_a).public_bytes(),
            device_key_from_share(share_b).public_bytes(),
            "different shares must derive different device identities",
        );
        // Usable: a message sealed to the derived public opens with the derived key.
        let dev = device_key_from_share(share_a);
        let aad = b"helper->device:sign-request";
        let sealed = seal(&dev.public_bytes(), b"sighash+alpha+pczt", aad).unwrap();
        assert_eq!(
            open(&device_key_from_share(share_a), &sealed, aad).unwrap(),
            b"sighash+alpha+pczt",
            "the derived key must open what was sealed to its public half",
        );
    }

    #[test]
    fn a_sealed_package_opens_only_for_its_recipient() {
        let bob = DeviceKey::generate();
        let aad = b"alice->bob:round2";
        let secret_share = b"this stands in for a DKG round-2 secret package";
        let sealed = seal(&bob.public_bytes(), secret_share, aad).unwrap();

        // Bob opens it.
        assert_eq!(open(&bob, &sealed, aad).unwrap(), secret_share);

        // A different device cannot.
        let mallory = DeviceKey::generate();
        assert!(open(&mallory, &sealed, aad).is_err());
    }

    #[test]
    fn tampering_or_wrong_context_is_rejected() {
        let bob = DeviceKey::generate();
        let aad = b"alice->bob:round2";
        let mut sealed = seal(&bob.public_bytes(), b"payload", aad).unwrap();

        // Flip a ciphertext byte → tag fails.
        let last = sealed.len() - 1;
        sealed[last] ^= 0x01;
        assert!(open(&bob, &sealed, aad).is_err());

        // Right ciphertext, wrong AAD (different sender/recipient binding) → tag fails.
        let good = seal(&bob.public_bytes(), b"payload", aad).unwrap();
        assert!(open(&bob, &good, b"eve->bob:round2").is_err());
    }

    #[test]
    fn the_relay_only_ever_sees_ciphertext() {
        // The sealed bytes must not contain the plaintext anywhere (a blind relay holding
        // these learns nothing about the share).
        let bob = DeviceKey::generate();
        let plaintext = b"SECRET-SHARE-MATERIAL-0xdeadbeef";
        let sealed = seal(&bob.public_bytes(), plaintext, b"ctx").unwrap();
        assert!(
            !sealed.windows(plaintext.len()).any(|w| w == plaintext),
            "plaintext must never appear in the sealed bytes"
        );
    }

    #[test]
    fn a_persisted_device_key_round_trips() {
        let k = DeviceKey::generate();
        let restored = DeviceKey::from_secret_bytes(&k.secret_bytes());
        assert_eq!(k.public_bytes(), restored.public_bytes());
    }
}

#[cfg(test)]
mod low_order_tests {
    use super::*;

    /// The canonical small-order X25519 points. Any of these as a peer key drives the shared
    /// secret to all zeros, so the derived key becomes a constant anyone can compute. They are
    /// published (RFC 7748 s6.1 discusses the cofactor; these are the standard test vectors used
    /// by libsodium and the "May the Fourth Be With You" analysis), which is the point: an
    /// attacker does not have to find one.
    const LOW_ORDER: [[u8; 32]; 6] = [
        [0u8; 32],
        {
            let mut b = [0u8; 32];
            b[0] = 1;
            b
        },
        [
            0xe0, 0xeb, 0x7a, 0x7c, 0x3b, 0x41, 0xb8, 0xae, 0x16, 0x56, 0xe3, 0xfa, 0xf1, 0x9f,
            0xc4, 0x6a, 0xda, 0x09, 0x8d, 0xeb, 0x9c, 0x32, 0xb1, 0xfd, 0x86, 0x62, 0x05, 0x16,
            0x5f, 0x49, 0xb8, 0x00,
        ],
        [
            0x5f, 0x9c, 0x95, 0xbc, 0xa3, 0x50, 0x8c, 0x24, 0xb1, 0xd0, 0xb1, 0x55, 0x9c, 0x83,
            0xef, 0x5b, 0x04, 0x44, 0x5c, 0xc4, 0x58, 0x1c, 0x8e, 0x86, 0xd8, 0x22, 0x4e, 0xdd,
            0xd0, 0x9f, 0x11, 0xd7,
        ],
        // p-1 (order 2). NOT [0xff; 32]: X25519 clears the high bit, so that decodes to u = 18,
        // an ordinary high-order point. Getting this wrong is easy and the test caught it.
        [
            0xec, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
            0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
            0xff, 0xff, 0xff, 0x7f,
        ],
        // p (decodes to zero)
        [
            0xed, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
            0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
            0xff, 0xff, 0xff, 0x7f,
        ],
    ];

    #[test]
    fn sealing_to_a_low_order_key_is_refused() {
        // #421. x25519-dalek deliberately does NOT reject these; it exposes `was_contributory()`
        // and leaves the check to the caller. Without it, the box addressed to such a key is
        // encrypted under a CONSTANT, and in hybrid sealing that box carries the body key shared
        // with every other recipient - so one bad registered key unseals the request for everyone.
        for (i, bad) in LOW_ORDER.iter().enumerate() {
            let out = seal(bad, b"the SignRequest body key", b"aad");
            assert!(
                out.is_err(),
                "low-order point {i} was accepted; the box would use a key anyone can compute",
            );
        }
    }

    #[test]
    fn sealing_to_an_honest_key_still_works() {
        // The other half: the check must not break the path it guards. A device key derived from a
        // real share has to keep round-tripping.
        let device = device_key_from_share(b"a serialized KeyPackage stands in here");
        let pubkey = device.public_bytes();
        let sealed = seal(&pubkey, b"hello", b"aad").expect("an honest key seals");
        assert_eq!(open(&device, &sealed, b"aad").unwrap(), b"hello");
    }

    #[test]
    fn opening_a_message_forged_under_the_constant_key_is_refused() {
        // The mirror image, and it has to be tested with a message that a NAIVE implementation
        // would ACCEPT. Feeding `open` random bytes proves nothing: the AEAD tag rejects those on
        // its own, so the test would pass without any contributory check at all.
        //
        // So this forges properly. With a low-order ephemeral the shared secret is all zeros for
        // EVERY recipient, so the attacker derives the same key the device will derive, encrypts
        // real content under it, and hands it over. No knowledge of the device's key is needed.
        let device = DeviceKey::generate();

        let key = derive_key(&[0u8; 32]); // what the device computes from a zero shared secret
        let cipher = XChaCha20Poly1305::new(Key::from_slice(&key));
        let nonce = [7u8; NONCE_LEN];
        let ct = cipher
            .encrypt(
                XNonce::from_slice(&nonce),
                Payload {
                    msg: b"a forged SignRequest",
                    aad: b"aad",
                },
            )
            .expect("encrypting under the constant key never fails");

        let mut forged = Vec::with_capacity(EPH_LEN + NONCE_LEN + ct.len());
        forged.extend_from_slice(&[0u8; EPH_LEN]); // the low-order ephemeral
        forged.extend_from_slice(&nonce);
        forged.extend_from_slice(&ct);

        assert!(
            open(&device, &forged, b"aad").is_err(),
            "a message forged under the all-zero shared secret must be refused, and the AEAD tag \
             cannot refuse it because the tag is correct for that key",
        );
    }
}

#[cfg(feature = "zip2005")]
pub mod zip2005;
