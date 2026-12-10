//! A hybrid box on X-Wing (MLKEM768-X25519).
//!
//! The box: `ss = X-Wing.Encaps(pk)`, then HKDF-SHA256 over `ss` with an `info` built by
//! [`encode_fields`] from the caller's label, the caller's fields and `fp`, then XChaCha20-Poly1305
//! with a random 24-byte nonce. On the wire:
//! `ciphertext (1,120) ‖ fp (8) ‖ nonce (24) ‖ AEAD output (plaintext + 16)`, where
//! `fp = SHA-256(pk)[..8]` is an addressing aid: the opener derives the box key from its own key's
//! `fp`, never from the one it reads, and refuses a box whose `fp` names another key.
//!
//! The box does not commit to its key: XChaCha20-Poly1305 lets a dishonest sealer make one box that
//! opens under two different sets of fields. A caller therefore never tries one box under more than
//! one candidate label or set of fields, and commits separately to what must not change (as the
//! classical box's adapter does with the body commit).
//!
//! The crate names no product: whoever uses the box passes its own label, so the bytes do not change
//! if the crate later moves to another repository.
//!
//! Three rules live here and nowhere else:
//! - every derivation input is length-prefixed by one encoder ([`encode_fields`]), which callers
//!   also use for anything else they bind, and the label is never empty;
//! - a recipient key is accepted only if its ML-KEM half passes the FIPS 203 §7.2 check and its
//!   X25519 half is not a small-order point ([`check_recipient_key`]);
//! - decapsulation uses x-wing's refusing key type, so a ciphertext whose X25519 half is a
//!   small-order point fails instead of yielding a shared key ([`DecapsulationKey`]).
#![no_std]
#![forbid(unsafe_code)]

extern crate alloc;

use alloc::vec::Vec;

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{Key, XChaCha20Poly1305, XNonce};
use hkdf::Hkdf;
use ml_kem::kem::KeyExport;
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey, StaticSecret};
use x_wing::{Ciphertext, EncapsulationKey, TryDecapsulate, ENCAPSULATION_KEY_SIZE};
use zeroize::Zeroizing;

pub use x_wing::{CIPHERTEXT_SIZE, DECAPSULATION_KEY_SIZE};

#[cfg(feature = "kat")]
pub mod kat;
#[cfg(feature = "getrandom")]
mod os_rng;
#[cfg(feature = "getrandom")]
pub use os_rng::OsRng;

/// Size of a recipient's public key: ML-KEM-768 (1,184) then X25519 (32).
pub const RECIPIENT_KEY_SIZE: usize = ENCAPSULATION_KEY_SIZE;

/// The one decapsulation key this crate uses. x-wing's plain `DecapsulationKey` accepts a
/// ciphertext whose X25519 half is a small-order point; this one refuses it.
pub type DecapsulationKey = x_wing::DecapsulationKeyRejectNonContrib;

/// Why a recipient key was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyError {
    /// Not 1,216 bytes.
    Length,
    /// The ML-KEM half fails the FIPS 203 §7.2 encapsulation-key check.
    MlKem,
    /// The X25519 half is a small-order point, so the classical half would contribute nothing.
    SmallOrderX25519,
}

/// Checks a recipient's public key and returns it ready to encapsulate to.
///
/// # Errors
/// [`KeyError`] when the key has the wrong length, its ML-KEM half fails FIPS 203 §7.2, or its
/// X25519 half is a small-order point.
pub fn check_recipient_key(bytes: &[u8]) -> Result<EncapsulationKey, KeyError> {
    if bytes.len() != RECIPIENT_KEY_SIZE {
        return Err(KeyError::Length);
    }
    let (_, x_half) = bytes.split_at(RECIPIENT_KEY_SIZE - 32);
    let mut x = [0u8; 32];
    x.copy_from_slice(x_half);
    // A clamped scalar is a multiple of the cofactor, so its product with a point is the identity
    // (all zero, "not contributory") exactly when the point has small order. The scalar is a public
    // constant: nothing secret is involved in this check.
    let probe = StaticSecret::from([1u8; 32]).diffie_hellman(&PublicKey::from(x));
    if !probe.was_contributory() {
        return Err(KeyError::SmallOrderX25519);
    }
    EncapsulationKey::try_from(bytes).map_err(|_| KeyError::MlKem)
}

/// Size of the recipient fingerprint carried in each box.
pub const FP_SIZE: usize = 8;
/// Size of the XChaCha20-Poly1305 nonce.
pub const NONCE_SIZE: usize = 24;
/// Size of the Poly1305 tag.
pub const TAG_SIZE: usize = 16;
/// What a box adds to its plaintext: 1,168 bytes, so a 32-byte body key seals to 1,200.
pub const OVERHEAD: usize = CIPHERTEXT_SIZE + FP_SIZE + NONCE_SIZE + TAG_SIZE;

/// Why a box was not sealed or not opened.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BoxError {
    /// The label is empty: two callers with no label would share one derivation.
    EmptyLabel,
    /// The label or a field is longer than its 4-byte length prefix can say.
    FieldTooLong,
    /// The recipient key was refused ([`check_recipient_key`]).
    Key(KeyError),
    /// Shorter than [`OVERHEAD`].
    Length,
    /// The ciphertext's X25519 half is a small-order point.
    SmallOrder,
    /// The tag does not verify: another recipient, another label or fields, or a changed byte.
    Tampered,
}

/// The one encoding of derivation inputs: the label, then each field, each as a 4-byte big-endian
/// length followed by its bytes. No two different lists encode to the same bytes.
///
/// # Errors
/// [`BoxError::EmptyLabel`], or [`BoxError::FieldTooLong`] past `u32::MAX` bytes.
pub fn encode_fields(label: &[u8], fields: &[&[u8]]) -> Result<Vec<u8>, BoxError> {
    if label.is_empty() {
        return Err(BoxError::EmptyLabel);
    }
    let mut out = Vec::with_capacity(4 * (fields.len() + 1) + label.len());
    for f in core::iter::once(&label).chain(fields) {
        let n = u32::try_from(f.len()).map_err(|_| BoxError::FieldTooLong)?;
        out.extend_from_slice(&n.to_be_bytes());
        out.extend_from_slice(f);
    }
    Ok(out)
}

/// The X-Wing public key of a 32-byte decapsulation seed.
pub fn public_key(seed: &[u8; 32]) -> [u8; RECIPIENT_KEY_SIZE] {
    let dk = DecapsulationKey::from(*seed);
    let mut out = [0u8; RECIPIENT_KEY_SIZE];
    out.copy_from_slice(&x_wing::Decapsulator::encapsulation_key(&dk).to_bytes());
    out
}

/// `SHA-256(pk)[..8]`, the fingerprint a box carries for the key it was sealed to.
pub fn fingerprint(pk: &[u8]) -> [u8; FP_SIZE] {
    let mut fp = [0u8; FP_SIZE];
    fp.copy_from_slice(&Sha256::digest(pk)[..FP_SIZE]);
    fp
}

/// The box key: HKDF-SHA256 over the shared key, `info` = the label, the fields, then `fp`.
fn box_key(
    ss: &[u8],
    label: &[u8],
    fields: &[&[u8]],
    fp: &[u8],
) -> Result<Zeroizing<[u8; 32]>, BoxError> {
    let mut all: Vec<&[u8]> = fields.to_vec();
    all.push(fp);
    let info = encode_fields(label, &all)?;
    let mut key = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(None, ss)
        .expand(&info, key.as_mut())
        .expect("hkdf expand 32 bytes never fails");
    Ok(key)
}

/// Seals with the randomness `rng` gives: 64 bytes for the encapsulation, then the nonce.
/// `forged_fp` exists only so the known-answer module can build a box that names another key; every
/// other caller passes `None`.
#[cfg(any(feature = "getrandom", feature = "kat"))]
pub(crate) fn seal_with_rng<R: rand_core::CryptoRng + ?Sized>(
    rng: &mut R,
    recipient_key: &[u8],
    label: &[u8],
    fields: &[&[u8]],
    plaintext: &[u8],
    forged_fp: Option<[u8; FP_SIZE]>,
) -> Result<Vec<u8>, BoxError> {
    use x_wing::Encapsulate;
    encode_fields(label, fields)?;
    let ek = check_recipient_key(recipient_key).map_err(BoxError::Key)?;
    let (ct, ss) = ek.encapsulate_with_rng(rng);
    let ss = Zeroizing::new(<[u8; 32]>::from(ss));
    let mut nonce = [0u8; NONCE_SIZE];
    rng.fill_bytes(&mut nonce);
    let fp = forged_fp.unwrap_or_else(|| fingerprint(recipient_key));
    let key = box_key(ss.as_ref(), label, fields, &fp)?;
    let sealed = XChaCha20Poly1305::new(Key::from_slice(key.as_ref()))
        .encrypt(
            XNonce::from_slice(&nonce),
            Payload {
                msg: plaintext,
                aad: b"",
            },
        )
        .expect("XChaCha20-Poly1305 encrypts any length a Vec can hold");
    let mut out = Vec::with_capacity(OVERHEAD + plaintext.len());
    out.extend_from_slice(&ct);
    out.extend_from_slice(&fp);
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&sealed);
    Ok(out)
}

/// Seals `plaintext` to `recipient_key` under `label` and `fields`, with the operating system's
/// randomness. The opener must pass the same label and fields.
///
/// # Errors
/// [`BoxError::EmptyLabel`], [`BoxError::FieldTooLong`] or [`BoxError::Key`].
#[cfg(feature = "getrandom")]
pub fn seal(
    recipient_key: &[u8],
    label: &[u8],
    fields: &[&[u8]],
    plaintext: &[u8],
) -> Result<Vec<u8>, BoxError> {
    seal_with_rng(&mut OsRng, recipient_key, label, fields, plaintext, None)
}

/// Opens a box with the recipient's 32-byte seed, under the label and fields it was sealed with.
///
/// # Errors
/// [`BoxError::EmptyLabel`], [`BoxError::FieldTooLong`], [`BoxError::Length`],
/// [`BoxError::SmallOrder`] or [`BoxError::Tampered`].
pub fn open(
    seed: &[u8; 32],
    label: &[u8],
    fields: &[&[u8]],
    sealed: &[u8],
) -> Result<Zeroizing<Vec<u8>>, BoxError> {
    encode_fields(label, fields)?;
    if sealed.len() < OVERHEAD {
        return Err(BoxError::Length);
    }
    let (ct, rest) = sealed.split_at(CIPHERTEXT_SIZE);
    let (fp, rest) = rest.split_at(FP_SIZE);
    let (nonce, body) = rest.split_at(NONCE_SIZE);
    let ct = Ciphertext::try_from(ct).map_err(|_| BoxError::Length)?;
    let ss = DecapsulationKey::from(*seed)
        .try_decapsulate(&ct)
        .map_err(|_| BoxError::SmallOrder)?;
    let ss = Zeroizing::new(<[u8; 32]>::from(ss));
    // The key is derived from this seed's own fingerprint, never from the one on the wire, so a box
    // sealed under a fingerprint of another key does not open even when its tag matches that
    // fingerprint; a box naming another key is refused like any other changed byte.
    let own_fp = fingerprint(&public_key(seed));
    if fp != own_fp {
        return Err(BoxError::Tampered);
    }
    let key = box_key(ss.as_ref(), label, fields, &own_fp)?;
    XChaCha20Poly1305::new(Key::from_slice(key.as_ref()))
        .decrypt(
            XNonce::from_slice(nonce),
            Payload {
                msg: body,
                aad: b"",
            },
        )
        .map(Zeroizing::new)
        .map_err(|_| BoxError::Tampered)
}
