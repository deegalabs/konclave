//! A hybrid box on X-Wing (MLKEM768-X25519).
//!
//! This first cut holds only the key checks; sealing and opening come in the next slice. The crate
//! names no product: whoever uses the box passes its own label, so the bytes do not change if the
//! crate later moves to another repository.
//!
//! Two rules live here and nowhere else:
//! - a recipient key is accepted only if its ML-KEM half passes the FIPS 203 §7.2 check and its
//!   X25519 half is not a small-order point ([`check_recipient_key`]);
//! - decapsulation uses x-wing's refusing key type, so a ciphertext whose X25519 half is a
//!   small-order point fails instead of yielding a shared key ([`DecapsulationKey`]).
#![no_std]
#![forbid(unsafe_code)]

use x25519_dalek::{PublicKey, StaticSecret};
use x_wing::{EncapsulationKey, ENCAPSULATION_KEY_SIZE};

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
