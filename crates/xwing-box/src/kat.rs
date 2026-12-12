//! Deterministic entry points for the known-answer tests, and nothing else.
//!
//! The upstream vectors fix the randomness (the X-Wing `eseed`, the ML-KEM `m`), so running them
//! needs calls that take it as an argument. They live here, behind the `kat` feature, so the wasm32
//! run of the vectors goes through the same pinned crates as the native one. No product code may
//! enable this feature: a sealer that takes its randomness from the caller is the defect this module
//! would be if it were used for anything but vectors.

use core::convert::Infallible;

use ml_kem::kem::{Decapsulate, KeyExport};
use ml_kem::{ml_kem_768, Seed, B32};
use rand_core::{utils, CryptoRng, TryCryptoRng, TryRng};
use x_wing::{Ciphertext, Encapsulate, TryDecapsulate};

use crate::{check_recipient_key, DecapsulationKey, KeyError, CIPHERTEXT_SIZE, RECIPIENT_KEY_SIZE};

/// ML-KEM-768 sizes, as FIPS 203 gives them.
pub const ML_KEM_768_EK_SIZE: usize = 1184;
/// The expanded decapsulation key (`dk` in FIPS 203 and in the ACVP files).
pub const ML_KEM_768_DK_SIZE: usize = 2400;
/// An ML-KEM-768 ciphertext.
pub const ML_KEM_768_CT_SIZE: usize = 1088;

/// Hands out the bytes it was built with, in order, and panics if asked for more.
struct Fixed<'a>(&'a [u8]);

impl TryRng for Fixed<'_> {
    type Error = Infallible;
    fn try_next_u32(&mut self) -> Result<u32, Infallible> {
        utils::next_word_via_fill(self)
    }
    fn try_next_u64(&mut self) -> Result<u64, Infallible> {
        utils::next_word_via_fill(self)
    }
    fn try_fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), Infallible> {
        assert!(self.0.len() >= dest.len(), "vector randomness exhausted");
        let (now, rest) = self.0.split_at(dest.len());
        dest.copy_from_slice(now);
        self.0 = rest;
        Ok(())
    }
}
impl TryCryptoRng for Fixed<'_> {}

/// The X-Wing public key of a 32-byte seed.
pub fn xwing_public_key(seed: [u8; 32]) -> [u8; RECIPIENT_KEY_SIZE] {
    crate::public_key(&seed)
}

/// Seals a box with the 64-byte `eseed` and the 24-byte `nonce` as its only randomness, in that
/// order, and checks that the sealer asked for exactly those 88 bytes. `forged_fp`, when given,
/// replaces the recipient key's fingerprint on the wire and in the derivation, to build the box a
/// forger would send; an honest box passes `None`.
///
/// # Errors
/// What [`crate::seal`] returns.
pub fn seal_with(
    recipient_key: &[u8],
    label: &[u8],
    fields: &[&[u8]],
    plaintext: &[u8],
    eseed: &[u8; 64],
    nonce: &[u8; crate::NONCE_SIZE],
    forged_fp: Option<[u8; crate::FP_SIZE]>,
) -> Result<alloc::vec::Vec<u8>, crate::BoxError> {
    let mut bytes = [0u8; 64 + crate::NONCE_SIZE];
    bytes[..64].copy_from_slice(eseed);
    bytes[64..].copy_from_slice(nonce);
    let mut rng = Fixed(&bytes);
    let sealed =
        crate::seal_with_rng(&mut rng, recipient_key, label, fields, plaintext, forged_fp)?;
    assert!(
        rng.0.is_empty(),
        "the sealer used less randomness than a box takes"
    );
    Ok(sealed)
}

/// Encapsulates to a checked recipient key with the given randomness source.
///
/// # Errors
/// [`KeyError`] from [`check_recipient_key`].
pub fn xwing_encapsulate_with<R: CryptoRng + ?Sized>(
    pk: &[u8],
    rng: &mut R,
) -> Result<([u8; CIPHERTEXT_SIZE], [u8; 32]), KeyError> {
    let ek = check_recipient_key(pk)?;
    let (ct, ss) = ek.encapsulate_with_rng(rng);
    let (mut c, mut k) = ([0u8; CIPHERTEXT_SIZE], [0u8; 32]);
    c.copy_from_slice(&ct);
    k.copy_from_slice(&ss);
    Ok((c, k))
}

/// Encapsulates with the 64-byte `eseed` of an upstream vector as the only randomness.
///
/// # Errors
/// [`KeyError`] from [`check_recipient_key`].
pub fn xwing_encapsulate(
    pk: &[u8],
    eseed: &[u8; 64],
) -> Result<([u8; CIPHERTEXT_SIZE], [u8; 32]), KeyError> {
    xwing_encapsulate_with(pk, &mut Fixed(eseed))
}

/// Decapsulates with the refusing key type; `None` for a wrong length or a refused ciphertext.
pub fn xwing_decapsulate(seed: [u8; 32], ct: &[u8]) -> Option<[u8; 32]> {
    let ct = Ciphertext::try_from(ct).ok()?;
    let ss = DecapsulationKey::from(seed).try_decapsulate(&ct).ok()?;
    let mut k = [0u8; 32];
    k.copy_from_slice(&ss);
    Some(k)
}

/// ML-KEM-768 key generation from `d` and `z` (FIPS 203 Algorithm 16): the encapsulation key and the
/// expanded decapsulation key.
#[allow(deprecated)]
pub fn ml_kem_768_keygen(
    d: [u8; 32],
    z: [u8; 32],
) -> ([u8; ML_KEM_768_EK_SIZE], [u8; ML_KEM_768_DK_SIZE]) {
    use ml_kem::ExpandedKeyEncoding;
    let mut seed = Seed::default();
    seed[..32].copy_from_slice(&d);
    seed[32..].copy_from_slice(&z);
    let dk = ml_kem_768::DecapsulationKey::from_seed(seed);
    let (mut e, mut x) = ([0u8; ML_KEM_768_EK_SIZE], [0u8; ML_KEM_768_DK_SIZE]);
    e.copy_from_slice(&dk.encapsulation_key().to_bytes());
    x.copy_from_slice(&dk.to_expanded_bytes());
    (e, x)
}

/// ML-KEM-768 encapsulation with the message `m` fixed (FIPS 203 Algorithm 17); `None` when `ek`
/// fails the §7.2 check or has the wrong length.
pub fn ml_kem_768_encapsulate(
    ek: &[u8],
    m: [u8; 32],
) -> Option<([u8; ML_KEM_768_CT_SIZE], [u8; 32])> {
    let ek = ml_kem_768::EncapsulationKey::new(ek.try_into().ok()?).ok()?;
    let m: B32 = m.into();
    let (ct, ss) = ek.encapsulate_deterministic(&m);
    let (mut c, mut k) = ([0u8; ML_KEM_768_CT_SIZE], [0u8; 32]);
    c.copy_from_slice(&ct);
    k.copy_from_slice(&ss);
    Some((c, k))
}

/// ML-KEM-768 decapsulation with an expanded key (FIPS 203 Algorithm 18, implicit rejection
/// included); `None` when the key fails its check or a length is wrong.
#[allow(deprecated)]
pub fn ml_kem_768_decapsulate(dk: &[u8], ct: &[u8]) -> Option<[u8; 32]> {
    use ml_kem::ExpandedKeyEncoding;
    let dk = ml_kem_768::DecapsulationKey::from_expanded_bytes(&dk.try_into().ok()?).ok()?;
    let ct = ml_kem_768::Ciphertext::try_from(ct).ok()?;
    let mut k = [0u8; 32];
    k.copy_from_slice(&dk.decapsulate(&ct));
    Some(k)
}

/// Two fresh keys, each encapsulated to with [`crate::OsRng`] and opened. True when each pair
/// agrees AND the two runs differ in seed, ciphertext and shared key, so a source that returns
/// constant bytes fails here; the fixed-randomness vectors never touch this path.
#[cfg(feature = "getrandom")]
pub fn os_rng_round_trip() -> bool {
    use rand_core::TryRng;
    let run = || {
        let mut seed = [0u8; 32];
        crate::OsRng.try_fill_bytes(&mut seed).unwrap();
        let pk = xwing_public_key(seed);
        let (ct, ss) = xwing_encapsulate_with(&pk, &mut crate::OsRng).ok()?;
        (xwing_decapsulate(seed, &ct) == Some(ss)).then_some((seed, ct, ss))
    };
    match (run(), run()) {
        (Some(a), Some(b)) => a.0 != b.0 && a.1 != b.1 && a.2 != b.2,
        _ => false,
    }
}
