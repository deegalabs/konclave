//! The adapter of the hybrid box (ADR-0013 Amendments 2 and 3): the Konclave fields, the envelope
//! and the body commitment, over the neutral box of `crates/xwing-box`.
//!
//! Behind the `hybrid` feature, which no product crate turns on. This module is the only code
//! outside `xwing-box` that calls `xwing_box::seal` or `xwing_box::open` (a scan in
//! `tests/one_home_for_the_hybrid_box.rs` holds that), and every envelope is opened by
//! [`xwing_open_hybrid`], the one function that checks the commit before the body is touched. The
//! encoders below each have one home: the box fields, the commit, the body's associated data. The
//! `kat` module calls those same encoders with fixed randomness, for the vectors.
//!
//! No product code calls any of this before the family writers of slices 8 to 11.
#![allow(dead_code)] // the `pub(crate)` entry points have no caller until those slices

use std::collections::BTreeMap;

use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use xwing_box::{BoxError, KeyError, FP_SIZE};
use zeroize::Zeroizing;

use crate::domains::{BODY_COMMIT_V1, XWING_BOX_V1};
use crate::formats::{Family, CREATION_FAMILY_WORD};
use crate::{open_body_aad, random_key, seal_body_with_nonce, NONCE_LEN};

/// The payload a creation box carries (`r2` or `vsec` on the wire).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CreationKind {
    Round2,
    VaultSecret,
}

impl CreationKind {
    fn word(self) -> &'static [u8] {
        match self {
            CreationKind::Round2 => b"r2",
            CreationKind::VaultSecret => b"vsec",
        }
    }
}

/// What a box is for: every value the classical sealing binds through its associated data, as the
/// fields of the box's derivation (Amendment 3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BoxContext {
    /// A box to a device: the family, its version (never 0), and the device's comms key.
    Device {
        family: Family,
        version: u32,
        recipient: [u8; 32],
    },
    /// A box of a creation ceremony. Its recipient id is `SHA-256(xwing_pk)`, computed here.
    Creation {
        version: u32,
        kind: CreationKind,
        from: u16,
        to: u16,
    },
}

/// Why a box or an envelope was not sealed or not opened.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HybridError {
    /// A context the call does not take: version 0, a creation context for a key box, an empty
    /// recipient list, a kind that is empty or not ASCII, a repeated recipient id.
    Context,
    /// A recipient key the box refuses.
    Key(KeyError),
    /// The envelope carries no box for this device.
    NotARecipient,
    /// A tag, the carried commitment or a field does not verify, or a key is not 32 bytes.
    Tampered,
}

fn from_box(e: BoxError) -> HybridError {
    match e {
        BoxError::EmptyLabel | BoxError::FieldTooLong => HybridError::Context,
        BoxError::Key(k) => HybridError::Key(k),
        BoxError::Length | BoxError::SmallOrder | BoxError::Tampered => HybridError::Tampered,
    }
}

/// The one encoder of a box's fields (Amendment 3, in order). `pk` is the X-Wing key sealed to,
/// which a creation box hashes into its recipient id.
fn box_fields(ctx: &BoxContext, pk: &[u8]) -> Result<Vec<Vec<u8>>, HybridError> {
    Ok(match *ctx {
        BoxContext::Device {
            family,
            version,
            recipient,
        } => {
            if version == 0 {
                return Err(HybridError::Context);
            }
            vec![
                family.name().as_bytes().to_vec(),
                version.to_be_bytes().to_vec(),
                recipient.to_vec(),
            ]
        }
        BoxContext::Creation {
            version,
            kind,
            from,
            to,
        } => {
            if version == 0 {
                return Err(HybridError::Context);
            }
            vec![
                CREATION_FAMILY_WORD.as_bytes().to_vec(),
                version.to_be_bytes().to_vec(),
                Sha256::digest(pk).to_vec(),
                kind.word().to_vec(),
                from.to_be_bytes().to_vec(),
                to.to_be_bytes().to_vec(),
            ]
        }
    })
}

/// The one rule for an envelope's kind, read by the sealer and the opener: not empty, ASCII.
fn kind_ok(kind: &str) -> bool {
    !kind.is_empty() && kind.is_ascii()
}

fn refs(v: &[Vec<u8>]) -> Vec<&[u8]> {
    v.iter().map(Vec::as_slice).collect()
}

/// The one commitment: `SHA-256(BODY_COMMIT_V1 || K)`.
fn body_commit(k: &[u8; 32]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(BODY_COMMIT_V1);
    h.update(k);
    h.finalize().into()
}

/// The one body associated data: `enc(kind) || enc(id_1) || ... || enc(id_n) || enc(commit)`, by
/// the box's own encoder. `ids` must already be ascending.
fn body_aad<'a>(
    kind: &str,
    ids: impl Iterator<Item = &'a [u8; 32]>,
    commit: &[u8; 32],
) -> Result<Vec<u8>, HybridError> {
    let mut fields: Vec<&[u8]> = ids.map(|i| i.as_slice()).collect();
    fields.push(commit);
    xwing_box::encode_fields(kind.as_bytes(), &fields).map_err(from_box)
}

/// A box's whole HKDF `info`: the label, the fields, then the key's fingerprint. `xwing_box` builds
/// the same inside; this copy serves the vectors (`kat::info`) and stays apart so the box does not
/// export its layout. The Konclave vector and the second reader bind the two.
fn box_info(ctx: &BoxContext, pk: &[u8]) -> Result<Vec<u8>, HybridError> {
    let mut f = box_fields(ctx, pk)?;
    f.push(xwing_box::fingerprint(pk).to_vec());
    debug_assert_eq!(f.last().map(Vec::len), Some(FP_SIZE));
    xwing_box::encode_fields(XWING_BOX_V1, &refs(&f)).map_err(from_box)
}

type SealFnDyn = dyn Fn(&[u8], &[u8], &[&[u8]], &[u8]) -> Result<Vec<u8>, BoxError>;
type SealFn<'a> = &'a SealFnDyn;

/// One box sealed to `pk` under `ctx`, by whichever sealer the caller passes (the real one, or the
/// vectors' fixed-randomness one).
fn seal_box_with(
    sealer: SealFn<'_>,
    pk: &[u8],
    ctx: &BoxContext,
    plaintext: &[u8],
) -> Result<Vec<u8>, HybridError> {
    let f = box_fields(ctx, pk)?;
    sealer(pk, XWING_BOX_V1, &refs(&f), plaintext).map_err(from_box)
}

fn real_sealer(pk: &[u8], label: &[u8], f: &[&[u8]], pt: &[u8]) -> Result<Vec<u8>, BoxError> {
    xwing_box::seal(pk, label, f, pt)
}

fn open_box(
    seed: &[u8; 32],
    ctx: &BoxContext,
    sealed: &[u8],
) -> Result<Zeroizing<Vec<u8>>, HybridError> {
    let pk = xwing_box::public_key(seed);
    let f = box_fields(ctx, &pk)?;
    // Every refusal of the box (length, small order, tag) is one answer to the caller.
    xwing_box::open(seed, XWING_BOX_V1, &refs(&f), sealed).map_err(|_| HybridError::Tampered)
}

fn device_only(ctx: &BoxContext) -> Result<(), HybridError> {
    match ctx {
        BoxContext::Device { .. } => Ok(()),
        BoxContext::Creation { .. } => Err(HybridError::Context),
    }
}

/// Seals the 32-byte body key to one device. The context must be a device's.
pub(crate) fn xwing_seal_key_box(
    pk: &[u8],
    ctx: &BoxContext,
    k: &[u8; 32],
) -> Result<Vec<u8>, HybridError> {
    device_only(ctx)?;
    seal_box_with(&real_sealer, pk, ctx, k)
}

/// Opens this device's box for the body key (32 bytes, else `Tampered`).
pub(crate) fn xwing_open_key_box(
    seed: &[u8; 32],
    ctx: &BoxContext,
    sealed: &[u8],
) -> Result<Zeroizing<[u8; 32]>, HybridError> {
    device_only(ctx)?;
    let opened = open_box(seed, ctx, sealed)?;
    let mut k = Zeroizing::new([0u8; 32]);
    if opened.len() != 32 {
        return Err(HybridError::Tampered);
    }
    k.copy_from_slice(&opened);
    Ok(k)
}

fn creation(version: u32, kind: CreationKind, from: u16, to: u16) -> BoxContext {
    BoxContext::Creation {
        version,
        kind,
        from,
        to,
    }
}

/// Seals a creation payload directly: no body and no commit (Amendment 3 (c)).
pub(crate) fn xwing_seal_direct(
    pk: &[u8],
    version: u32,
    kind: CreationKind,
    from: u16,
    to: u16,
    payload: &[u8],
) -> Result<Vec<u8>, HybridError> {
    seal_box_with(
        &real_sealer,
        pk,
        &creation(version, kind, from, to),
        payload,
    )
}

/// Opens a creation box.
pub(crate) fn xwing_open_direct(
    seed: &[u8; 32],
    version: u32,
    kind: CreationKind,
    from: u16,
    to: u16,
    sealed: &[u8],
) -> Result<Zeroizing<Vec<u8>>, HybridError> {
    open_box(seed, &creation(version, kind, from, to), sealed)
}

/// One body for several devices: the kind string, the body (`nonce || ciphertext`), the commitment
/// and one box per recipient id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HybridEnvelope {
    pub kind: String,
    pub body: Vec<u8>,
    pub commit: [u8; 32],
    pub boxes: BTreeMap<[u8; 32], Vec<u8>>,
}

/// Seals the body key to recipient `i`, given its key and context.
type KeyBoxSealer<'a> =
    dyn Fn(usize, &[u8], &BoxContext, &[u8; 32]) -> Result<Vec<u8>, HybridError> + 'a;

#[allow(clippy::too_many_arguments)]
/// The sealing of an envelope with every random value given, so the vectors and the real sealer
/// are one function. `seal_for(i, pk, ctx)` seals `K` to recipient `i`.
fn seal_hybrid_core(
    family: Family,
    version: u32,
    kind: &str,
    plaintext: &[u8],
    k: &[u8; 32],
    body_nonce: &[u8; NONCE_LEN],
    recipients: &[(&[u8], [u8; 32])],
    seal_for: &KeyBoxSealer<'_>,
) -> Result<HybridEnvelope, HybridError> {
    if recipients.is_empty() || !kind_ok(kind) {
        return Err(HybridError::Context);
    }
    let mut boxes = BTreeMap::new();
    for (i, (pk, id)) in recipients.iter().enumerate() {
        let ctx = BoxContext::Device {
            family,
            version,
            recipient: *id,
        };
        let sealed = seal_for(i, pk, &ctx, k)?;
        if boxes.insert(*id, sealed).is_some() {
            return Err(HybridError::Context);
        }
    }
    let commit = body_commit(k);
    let aad = body_aad(kind, boxes.keys(), &commit)?;
    let body = seal_body_with_nonce(k, body_nonce, plaintext, &aad);
    Ok(HybridEnvelope {
        kind: kind.to_string(),
        body,
        commit,
        boxes,
    })
}

/// Seals `plaintext` once under a fresh body key and the key to each recipient
/// `(xwing_pk, recipient_id)` of `family` at `version`.
pub(crate) fn xwing_seal_hybrid(
    family: Family,
    version: u32,
    kind: &str,
    plaintext: &[u8],
    recipients: &[(&[u8], [u8; 32])],
) -> Result<HybridEnvelope, HybridError> {
    use rand::RngCore;
    let k = Zeroizing::new(random_key());
    let mut nonce = [0u8; NONCE_LEN];
    rand::rngs::OsRng.fill_bytes(&mut nonce);
    seal_hybrid_core(
        family,
        version,
        kind,
        plaintext,
        &k,
        &nonce,
        recipients,
        &|_, pk, ctx, k| xwing_seal_key_box(pk, ctx, k),
    )
}

/// Opens an envelope, in this order: this device's box (one set of fields, the family's), the
/// commitment recomputed from the key and compared in constant time with the carried one, and only
/// then the body, under associated data rebuilt from the kind, the box ids and the commitment.
pub(crate) fn xwing_open_hybrid(
    envelope: &HybridEnvelope,
    my_seed: &[u8; 32],
    my_recipient_id: &[u8; 32],
    family: Family,
    version: u32,
) -> Result<Zeroizing<Vec<u8>>, HybridError> {
    let sealed = envelope
        .boxes
        .get(my_recipient_id)
        .ok_or(HybridError::NotARecipient)?;
    if !kind_ok(&envelope.kind) {
        return Err(HybridError::Tampered);
    }
    let ctx = BoxContext::Device {
        family,
        version,
        recipient: *my_recipient_id,
    };
    let k = xwing_open_key_box(my_seed, &ctx, sealed)?;
    if !bool::from(body_commit(&k).ct_eq(&envelope.commit)) {
        return Err(HybridError::Tampered);
    }
    let aad = body_aad(&envelope.kind, envelope.boxes.keys(), &envelope.commit)
        .map_err(|_| HybridError::Tampered)?;
    open_body_aad(&k, &envelope.body, &aad)
        .map(Zeroizing::new)
        .map_err(|_| HybridError::Tampered)
}

/// Deterministic entry points for the vectors, calling the same private encoders. For the vectors
/// only (this feature is never on in a product build).
#[cfg(feature = "kat")]
pub mod kat {
    use super::*;

    /// One recipient of a vector envelope: its key and id, and the randomness of its box.
    pub struct Recipient {
        pub pk: Vec<u8>,
        pub id: [u8; 32],
        pub eseed: [u8; 64],
        pub nonce: [u8; xwing_box::NONCE_SIZE],
    }

    fn fixed_sealer(eseed: &[u8; 64], nonce: &[u8; xwing_box::NONCE_SIZE]) -> Box<SealFnDyn> {
        let (eseed, nonce) = (*eseed, *nonce);
        Box::new(move |pk, label, f, pt| {
            xwing_box::kat::seal_with(pk, label, f, pt, &eseed, &nonce, None)
        })
    }

    /// The whole HKDF `info` of a box to `pk` under `ctx`.
    pub fn info(ctx: &BoxContext, pk: &[u8]) -> Result<Vec<u8>, HybridError> {
        box_info(ctx, pk)
    }

    /// The body commitment of `k`.
    pub fn commit(k: &[u8; 32]) -> [u8; 32] {
        body_commit(k)
    }

    /// The body's associated data; `ids` as given, so a test can pass an unsorted list.
    pub fn aad(kind: &str, ids: &[[u8; 32]], commit: &[u8; 32]) -> Result<Vec<u8>, HybridError> {
        body_aad(kind, ids.iter(), commit)
    }

    /// The body encryption, with its nonce given.
    pub fn seal_body_with(k: &[u8; 32], nonce: &[u8; NONCE_LEN], pt: &[u8], aad: &[u8]) -> Vec<u8> {
        seal_body_with_nonce(k, nonce, pt, aad)
    }

    /// The body opening, with its associated data given.
    pub fn open_body_with(k: &[u8; 32], body: &[u8], aad: &[u8]) -> Result<Vec<u8>, String> {
        open_body_aad(k, body, aad)
    }

    pub fn seal_key_box_with(
        pk: &[u8],
        ctx: &BoxContext,
        k: &[u8; 32],
        eseed: &[u8; 64],
        nonce: &[u8; xwing_box::NONCE_SIZE],
    ) -> Result<Vec<u8>, HybridError> {
        device_only(ctx)?;
        seal_box_with(&*fixed_sealer(eseed, nonce), pk, ctx, k)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn seal_direct_with(
        pk: &[u8],
        version: u32,
        kind: CreationKind,
        from: u16,
        to: u16,
        payload: &[u8],
        eseed: &[u8; 64],
        nonce: &[u8; xwing_box::NONCE_SIZE],
    ) -> Result<Vec<u8>, HybridError> {
        seal_box_with(
            &*fixed_sealer(eseed, nonce),
            pk,
            &creation(version, kind, from, to),
            payload,
        )
    }

    /// An envelope with every random value given: the body key, the body nonce, and each
    /// recipient's box randomness, in the order listed.
    #[allow(clippy::too_many_arguments)]
    pub fn seal_hybrid_with(
        family: Family,
        version: u32,
        kind: &str,
        plaintext: &[u8],
        k: &[u8; 32],
        body_nonce: &[u8; NONCE_LEN],
        recipients: &[Recipient],
    ) -> Result<HybridEnvelope, HybridError> {
        let list: Vec<(&[u8], [u8; 32])> =
            recipients.iter().map(|r| (r.pk.as_slice(), r.id)).collect();
        seal_hybrid_core(
            family,
            version,
            kind,
            plaintext,
            k,
            body_nonce,
            &list,
            &|i, pk, ctx, k| {
                let r = &recipients[i];
                seal_box_with(&*fixed_sealer(&r.eseed, &r.nonce), pk, ctx, k)
            },
        )
    }

    pub fn open_key_box(
        seed: &[u8; 32],
        ctx: &BoxContext,
        sealed: &[u8],
    ) -> Result<Zeroizing<[u8; 32]>, HybridError> {
        xwing_open_key_box(seed, ctx, sealed)
    }

    pub fn open_direct(
        seed: &[u8; 32],
        version: u32,
        kind: CreationKind,
        from: u16,
        to: u16,
        sealed: &[u8],
    ) -> Result<Zeroizing<Vec<u8>>, HybridError> {
        xwing_open_direct(seed, version, kind, from, to, sealed)
    }

    pub fn open_hybrid(
        envelope: &HybridEnvelope,
        my_seed: &[u8; 32],
        my_recipient_id: &[u8; 32],
        family: Family,
        version: u32,
    ) -> Result<Zeroizing<Vec<u8>>, HybridError> {
        xwing_open_hybrid(envelope, my_seed, my_recipient_id, family, version)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(n: u8) -> ([u8; 32], Vec<u8>) {
        let seed = [n; 32];
        (seed, xwing_box::public_key(&seed).to_vec())
    }

    fn dev(id: u8) -> BoxContext {
        BoxContext::Device {
            family: Family::SignRequest,
            version: 3,
            recipient: [id; 32],
        }
    }

    #[test]
    fn every_refusal_of_a_box_is_tampered_to_the_caller() {
        let (seed, pk) = key(1);
        let ctx = dev(7);
        let good = xwing_seal_key_box(&pk, &ctx, &[9u8; 32]).unwrap();
        let short = &good[..good.len() - 1];
        assert_eq!(
            xwing_open_key_box(&seed, &ctx, short).map(|p| p.to_vec()),
            Err(HybridError::Tampered)
        );
        assert_eq!(
            xwing_open_key_box(&seed, &ctx, &[]).map(|p| p.to_vec()),
            Err(HybridError::Tampered)
        );
        // A small-order X25519 half: zero it in the ciphertext's tail point.
        let mut low = good.clone();
        let n = xwing_box::CIPHERTEXT_SIZE;
        low[n - 32..n].fill(0);
        assert_eq!(
            xwing_open_key_box(&seed, &ctx, &low).map(|p| p.to_vec()),
            Err(HybridError::Tampered)
        );
        let d = xwing_seal_direct(&pk, 5, CreationKind::Round2, 1, 2, b"pkg").unwrap();
        assert_eq!(
            xwing_open_direct(&seed, 5, CreationKind::Round2, 1, 2, &d[..d.len() - 1])
                .map(|p| p.to_vec()),
            Err(HybridError::Tampered)
        );
    }

    #[test]
    fn an_envelope_seals_with_real_randomness_and_opens_for_each_recipient() {
        let ((s1, p1), (s2, p2)) = (key(1), key(2));
        let list: [(&[u8], [u8; 32]); 2] = [(&p1, [0xa1; 32]), (&p2, [0xb2; 32])];
        let a = xwing_seal_hybrid(Family::SignRequest, 3, "k", b"body", &list).unwrap();
        let b = xwing_seal_hybrid(Family::SignRequest, 3, "k", b"body", &list).unwrap();
        assert_ne!(a.body, b.body);
        assert_ne!(a.commit, b.commit);
        for (seed, id) in [(&s1, [0xa1; 32]), (&s2, [0xb2; 32])] {
            let got = xwing_open_hybrid(&a, seed, &id, Family::SignRequest, 3).unwrap();
            assert_eq!(got.as_slice(), b"body");
        }
        // Another device's seed does not open this device's box.
        assert_eq!(
            xwing_open_hybrid(&a, &s2, &[0xa1; 32], Family::SignRequest, 3).map(|p| p.to_vec()),
            Err(HybridError::Tampered)
        );
    }

    #[test]
    fn a_call_the_envelope_does_not_take_is_refused() {
        let (_, p1) = key(1);
        let seal = |kind: &str, v: u32, list: &[(&[u8], [u8; 32])]| {
            xwing_seal_hybrid(Family::SignRequest, v, kind, b"m", list).map(|_| ())
        };
        assert_eq!(seal("k", 3, &[]), Err(HybridError::Context));
        assert_eq!(seal("", 3, &[(&p1, [1; 32])]), Err(HybridError::Context));
        assert_eq!(seal("k", 0, &[(&p1, [1; 32])]), Err(HybridError::Context));
        assert_eq!(
            seal("k\u{e9}", 3, &[(&p1, [1; 32])]),
            Err(HybridError::Context)
        );
        assert_eq!(
            seal("k", 3, &[(&p1, [1; 32]), (&p1, [1; 32])]),
            Err(HybridError::Context)
        );
        assert_eq!(
            seal("k", 3, &[(&p1[..10], [1; 32])]),
            Err(HybridError::Key(KeyError::Length))
        );
    }

    #[test]
    fn a_creation_box_round_trips_and_a_key_box_is_for_devices_only() {
        let (s, p) = key(4);
        let sealed = xwing_seal_direct(&p, 5, CreationKind::VaultSecret, 2, 3, b"S").unwrap();
        let open =
            |kind, from| xwing_open_direct(&s, 5, kind, from, 3, &sealed).map(|x| x.to_vec());
        assert_eq!(open(CreationKind::VaultSecret, 2).unwrap(), b"S");
        assert_eq!(open(CreationKind::Round2, 2), Err(HybridError::Tampered));
        let c = BoxContext::Creation {
            version: 5,
            kind: CreationKind::Round2,
            from: 1,
            to: 2,
        };
        assert_eq!(
            xwing_seal_key_box(&p, &c, &[0; 32]),
            Err(HybridError::Context)
        );
        assert_eq!(
            xwing_open_key_box(&s, &c, &sealed).map(|k| *k),
            Err(HybridError::Context)
        );
    }

    #[test]
    fn an_envelope_kind_is_one_rule_for_sealer_and_opener() {
        let (s1, p1) = key(1);
        let list: [(&[u8], [u8; 32]); 1] = [(&p1, [0xa1; 32])];
        let good = xwing_seal_hybrid(Family::SignRequest, 3, "k", b"body", &list).unwrap();
        // The opener refuses a kind the sealer refuses, and says so as it says every refusal. The
        // envelope is built by hand, as anyone holding the public keys can. For the non-ASCII kind
        // the body opens under the kind it carries, so only the kind rule refuses it; the empty kind
        // is also refused by the encoder, so that half is not decisive alone.
        for bad in ["", "k\u{e9}"] {
            let k = [7u8; 32];
            let commit = body_commit(&k);
            let ctx = dev(0xa1);
            let mut e = good.clone();
            e.boxes
                .insert([0xa1; 32], xwing_seal_key_box(&p1, &ctx, &k).unwrap());
            e.commit = commit;
            let fields = [&[0xa1u8; 32][..], &commit[..]];
            let aad = xwing_box::encode_fields(bad.as_bytes(), &fields).unwrap_or_default();
            e.body = seal_body_with_nonce(&k, &[3u8; NONCE_LEN], b"body", &aad);
            e.kind = bad.to_string();
            assert_eq!(
                xwing_open_hybrid(&e, &s1, &[0xa1; 32], Family::SignRequest, 3).map(|p| p.to_vec()),
                Err(HybridError::Tampered),
                "kind {bad:?}"
            );
        }
    }

    #[test]
    fn a_creation_box_refuses_version_0() {
        let (_, p) = key(4);
        assert_eq!(
            xwing_seal_direct(&p, 0, CreationKind::VaultSecret, 2, 3, b"S"),
            Err(HybridError::Context)
        );
    }

    #[test]
    fn a_box_for_a_key_that_is_not_32_bytes_is_tampered() {
        let (s, p) = key(5);
        let ctx = dev(7);
        let f = box_fields(&ctx, &p).unwrap();
        let sealed = xwing_box::seal(&p, XWING_BOX_V1, &refs(&f), &[1u8; 31]).unwrap();
        assert_eq!(
            xwing_open_key_box(&s, &ctx, &sealed).map(|k| *k),
            Err(HybridError::Tampered)
        );
    }
}
