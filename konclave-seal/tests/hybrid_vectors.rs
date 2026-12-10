//! The Konclave vector of the hybrid box (ADR-0013 Amendment 3): a device box, a creation box and
//! a two-recipient envelope, sealed with fixed randomness, and the refusals around them.
//!
//! `crates/xwing-box/tests/vectors/box-konclave.json` is written, like `box-neutral.json`, by an
//! ignored test run on purpose (`XWING_BOX_WRITE_VECTORS=1 cargo test -p konclave-seal --features
//! kat --test hybrid_vectors -- --ignored`), its hash is recorded by hand in `SHA256SUMS`, and the
//! other tests hold the file to the code. The `info` literals below are written by hand from the
//! Amendment, not built by the encoder, so a layout written wrong the same way twice shows up here.
#![cfg(feature = "kat")]

use konclave_seal::formats::Family;
use konclave_seal::hex::{decode, encode_lower};
use konclave_seal::hybrid::kat::{self, Recipient};
use konclave_seal::hybrid::{BoxContext, CreationKind, HybridEnvelope, HybridError};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const NEUTRAL: &[u8] = include_bytes!("../../crates/xwing-box/tests/vectors/box-neutral.json");
const KONCLAVE: &[u8] = include_bytes!("../../crates/xwing-box/tests/vectors/box-konclave.json");
const SUMS: &str = include_str!("../../crates/xwing-box/tests/vectors/SHA256SUMS");

fn h(s: &str) -> Vec<u8> {
    decode(s).unwrap()
}
fn range(a: u8, b: u8) -> Vec<u8> {
    (a..b).collect()
}
fn arr<const N: usize>(v: &[u8]) -> [u8; N] {
    v.try_into().unwrap()
}
fn pk_of(seed: &[u8]) -> Vec<u8> {
    xwing_box::public_key(&arr(seed)).to_vec()
}
fn sha(b: &[u8]) -> Vec<u8> {
    Sha256::digest(b).to_vec()
}

#[derive(Deserialize)]
struct NeutralFile {
    vectors: Vec<Neutral>,
}
#[derive(Deserialize)]
struct Neutral {
    seed: String,
    eseed: String,
}

/// The seed and eseed of the three neutral vectors.
fn base(i: usize) -> (Vec<u8>, Vec<u8>) {
    let f: NeutralFile = serde_json::from_slice(NEUTRAL).unwrap();
    (h(&f.vectors[i].seed), h(&f.vectors[i].eseed))
}

// ---- the file ----

#[derive(Serialize, Deserialize)]
struct File {
    comment: String,
    label: String,
    device: Device,
    creation: Creation,
    envelope: Envelope,
}
#[derive(Serialize, Deserialize)]
struct Device {
    seed: String,
    eseed: String,
    nonce: String,
    family: String,
    version: u32,
    recipient_id: String,
    plaintext: String,
    info: String,
    #[serde(rename = "box")]
    sealed: String,
}
#[derive(Serialize, Deserialize)]
struct Creation {
    seed: String,
    eseed: String,
    nonce: String,
    version: u32,
    kind: String,
    from: u16,
    to: u16,
    recipient_id: String,
    plaintext: String,
    info: String,
    #[serde(rename = "box")]
    sealed: String,
}
#[derive(Serialize, Deserialize)]
struct Envelope {
    kind: String,
    family: String,
    version: u32,
    body_key: String,
    body_nonce: String,
    commit: String,
    body_aad: String,
    plaintext: String,
    body: String,
    recipients: Vec<Rcpt>,
}
#[derive(Serialize, Deserialize)]
struct Rcpt {
    seed: String,
    eseed: String,
    nonce: String,
    recipient_id: String,
    #[serde(rename = "box")]
    sealed: String,
}

const E: fn(&[u8]) -> String = encode_lower;

/// The fixed inputs of vector-spec 3b-1, and the file the code makes from them.
fn build() -> File {
    let ctx_dev = |recipient: Vec<u8>| BoxContext::Device {
        family: Family::SignRequest,
        version: 3,
        recipient: arr(&recipient),
    };
    // device box
    let (s0, e0) = base(0);
    let (n, rid, pt) = (range(0, 0x18), range(0x20, 0x40), range(0x40, 0x60));
    let ctx = ctx_dev(rid.clone());
    let pk0 = pk_of(&s0);
    let dbox = kat::seal_key_box_with(&pk0, &ctx, &arr(&pt), &arr(&e0), &arr(&n)).unwrap();
    let device = Device {
        seed: E(&s0),
        eseed: E(&e0),
        nonce: E(&n),
        family: "sign-request".into(),
        version: 3,
        recipient_id: E(&rid),
        plaintext: E(&pt),
        info: E(&kat::info(&ctx, &pk0).unwrap()),
        sealed: E(&dbox),
    };
    // creation box
    let (s1, e1) = base(1);
    let (n1, pt1) = (range(0x18, 0x30), b"round-2 package".to_vec());
    let pk1 = pk_of(&s1);
    let cctx = BoxContext::Creation {
        version: 5,
        kind: CreationKind::Round2,
        from: 1,
        to: 2,
    };
    let cbox = kat::seal_direct_with(
        &pk1,
        5,
        CreationKind::Round2,
        1,
        2,
        &pt1,
        &arr(&e1),
        &arr(&n1),
    )
    .unwrap();
    let creation = Creation {
        seed: E(&s1),
        eseed: E(&e1),
        nonce: E(&n1),
        version: 5,
        kind: "r2".into(),
        from: 1,
        to: 2,
        recipient_id: E(&sha(&pk1)),
        plaintext: E(&pt1),
        info: E(&kat::info(&cctx, &pk1).unwrap()),
        sealed: E(&cbox),
    };
    // envelope
    let (s2, e2) = base(2);
    let (k, bn, bpt) = (
        range(0x60, 0x80),
        range(0x80, 0x98),
        b"a signing request body".to_vec(),
    );
    let ra = (s0.clone(), e0.clone(), range(0x98, 0xb0), range(0x20, 0x40));
    let rb = (s2, e2, range(0xb0, 0xc8), range(0x00, 0x20));
    let list: Vec<Recipient> = [&ra, &rb]
        .iter()
        .map(|(s, e, n, id)| Recipient {
            pk: pk_of(s),
            id: arr(id),
            eseed: arr(e),
            nonce: arr(n),
        })
        .collect();
    let kind = "net-sign-request-v3";
    let env = kat::seal_hybrid_with(
        Family::SignRequest,
        3,
        kind,
        &bpt,
        &arr(&k),
        &arr(&bn),
        &list,
    )
    .unwrap();
    let ids: Vec<[u8; 32]> = env.boxes.keys().copied().collect();
    let envelope = Envelope {
        kind: kind.into(),
        family: "sign-request".into(),
        version: 3,
        body_key: E(&k),
        body_nonce: E(&bn),
        commit: E(&env.commit),
        body_aad: E(&kat::aad(kind, &ids, &env.commit).unwrap()),
        plaintext: E(&bpt),
        body: E(&env.body),
        recipients: [&ra, &rb]
            .iter()
            .map(|(s, e, n, id)| Rcpt {
                seed: E(s),
                eseed: E(e),
                nonce: E(n),
                recipient_id: E(id),
                sealed: E(&env.boxes[&arr::<32>(id)]),
            })
            .collect(),
    };
    File {
        comment: "Konclave boxes sealed by konclave-seal (feature kat) with fixed randomness, from \
                  the seeds and eseeds of box-neutral.json (v0, v1, v2) and the inputs of ADR-0013 \
                  Amendment 3. label is the 22 bytes of konclave_seal::domains::XWING_BOX_V1. info is \
                  the whole HKDF info (label, fields, fp). body is nonce (24) || ciphertext; body_aad \
                  lists the recipient ids ascending. Each box is the Amendment 2 wire."
            .into(),
        label: E(konclave_seal::domains::XWING_BOX_V1),
        device,
        creation,
        envelope,
    }
}

/// Written only when asked, by the code the other tests then hold the file to.
#[test]
#[ignore = "writes the committed vector; run on purpose only"]
fn write_vector_when_asked() {
    if std::env::var("XWING_BOX_WRITE_VECTORS").as_deref() != Ok("1") {
        return;
    }
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../crates/xwing-box/tests/vectors/box-konclave.json"
    );
    let text = serde_json::to_string_pretty(&build()).unwrap() + "\n";
    std::fs::write(path, text).unwrap();
}

fn committed() -> File {
    serde_json::from_slice(KONCLAVE).unwrap()
}

#[test]
fn the_committed_file_is_the_pinned_one() {
    let want = SUMS
        .lines()
        .find_map(|l| {
            l.split_once("  ")
                .filter(|(_, n)| *n == "box-konclave.json")
        })
        .map(|(x, _)| x)
        .expect("box-konclave.json is in SHA256SUMS");
    assert_eq!(encode_lower(&sha(KONCLAVE)), want);
}

#[test]
fn the_vector_reseals_byte_for_byte() {
    let (got, want) = (build(), committed());
    assert_eq!(
        serde_json::to_value(&got).unwrap(),
        serde_json::to_value(&want).unwrap()
    );
}

fn device_ctx(d: &Device) -> BoxContext {
    BoxContext::Device {
        family: Family::from_name(&d.family).unwrap(),
        version: d.version,
        recipient: arr(&h(&d.recipient_id)),
    }
}

fn kind_of(w: &str) -> CreationKind {
    match w {
        "r2" => CreationKind::Round2,
        "vsec" => CreationKind::VaultSecret,
        other => panic!("{other}"),
    }
}

#[test]
fn the_vector_opens() {
    let f = committed();
    let d = &f.device;
    let k = kat::open_key_box(&arr(&h(&d.seed)), &device_ctx(d), &h(&d.sealed)).unwrap();
    assert_eq!(k.as_slice(), h(&d.plaintext));
    let c = &f.creation;
    let p = kat::open_direct(
        &arr(&h(&c.seed)),
        c.version,
        kind_of(&c.kind),
        c.from,
        c.to,
        &h(&c.sealed),
    )
    .unwrap();
    assert_eq!(p.as_slice(), h(&c.plaintext));
    let (env, _) = envelope_of(&f);
    for r in &f.envelope.recipients {
        let got = kat::open_hybrid(
            &env,
            &arr(&h(&r.seed)),
            &arr(&h(&r.recipient_id)),
            Family::SignRequest,
            3,
        )
        .unwrap();
        assert_eq!(got.as_slice(), h(&f.envelope.plaintext));
    }
}

fn envelope_of(f: &File) -> (HybridEnvelope, Vec<u8>) {
    let e = &f.envelope;
    let env = HybridEnvelope {
        kind: e.kind.clone(),
        body: h(&e.body),
        commit: arr(&h(&e.commit)),
        boxes: e
            .recipients
            .iter()
            .map(|r| (arr(&h(&r.recipient_id)), h(&r.sealed)))
            .collect(),
    };
    (env, h(&e.body_key))
}

#[test]
fn the_envelope_lists_ids_ascending_and_the_aad_is_the_encoding_of_the_amendment() {
    let f = committed();
    let e = &f.envelope;
    // The list order is A then B; the sorted order is B (0x00..) then A (0x20..).
    assert_eq!(e.recipients[0].recipient_id, E(&range(0x20, 0x40)));
    assert_eq!(e.recipients[1].recipient_id, E(&range(0x00, 0x20)));
    let mut want = Vec::new();
    let mut part = |b: &[u8]| {
        want.extend_from_slice(&(b.len() as u32).to_be_bytes());
        want.extend_from_slice(b);
    };
    part(b"net-sign-request-v3");
    part(&range(0x00, 0x20));
    part(&range(0x20, 0x40));
    let commit_in = [b"konclave-body-commit-v1\0".as_slice(), &h(&e.body_key)].concat();
    assert_eq!(e.commit, E(&sha(&commit_in)));
    part(&h(&e.commit));
    assert_eq!(e.body_aad, E(&want));
}

/// The device box's `info`, written by hand from Amendment 3: the label with its terminator, the
/// family name, the version as four bytes, the 32-byte recipient id, then the key's fingerprint.
#[test]
fn the_device_info_is_the_hand_written_literal() {
    let want = [
        "00000016",
        "6b6f6e636c6176652d7877696e672d626f782d763100", // konclave-xwing-box-v1 NUL
        "0000000c",
        "7369676e2d72657175657374", // sign-request
        "00000004",
        "00000003", // version 3
        "00000020",
        "202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f", // recipient id
        "00000008",
        "2e816deebcd76c5c", // fp of the first neutral key
    ]
    .concat();
    assert_eq!(committed().device.info, want);
    assert_eq!(want.len() / 2, 4 + 22 + 4 + 12 + 4 + 4 + 4 + 32 + 4 + 8);
}

/// The creation box's `info`: the word `creation`, the protocol as four bytes, the SHA-256 of the
/// key sealed to, the payload kind, then the from and to seats as two bytes each.
#[test]
fn the_creation_info_is_the_hand_written_literal() {
    let c = committed().creation;
    // sha256 of the second neutral key's public key and its fingerprint (its first 8 bytes) are
    // taken from sha256sum over the key's bytes, not from this crate or the vector file.
    let key_hash = "c42ba5f8430d7d2c83739338203819f090e8303ce9c8b02107c272bfa5376916";
    let want = [
        "00000016",
        "6b6f6e636c6176652d7877696e672d626f782d763100", // konclave-xwing-box-v1 NUL
        "00000008",
        "6372656174696f6e", // creation
        "00000004",
        "00000005", // protocol 5
        "00000020",
        key_hash, // SHA-256(xwing_pk)
        "00000002",
        "7232", // r2
        "00000002",
        "0001", // from seat 1
        "00000002",
        "0002", // to seat 2
        "00000008",
        &key_hash[..16], // fp = SHA-256(xwing_pk)[..8]
    ]
    .concat();
    assert_eq!(c.info, want);
    assert_eq!(c.recipient_id, E(&sha(&pk_of(&h(&c.seed)))));
}

// ---- refusals ----

#[test]
fn a_changed_device_field_is_refused() {
    let f = committed();
    let d = &f.device;
    let (seed, sealed) = (arr(&h(&d.seed)), h(&d.sealed));
    let ok = device_ctx(d);
    assert!(kat::open_key_box(&seed, &ok, &sealed).is_ok());
    let BoxContext::Device { recipient, .. } = ok else {
        unreachable!()
    };
    let mut other_recipient = recipient;
    other_recipient[0] ^= 1;
    for ctx in [
        BoxContext::Device {
            family: Family::UfvkAnswer,
            version: 3,
            recipient,
        },
        BoxContext::Device {
            family: Family::SignRequest,
            version: 4,
            recipient,
        },
        BoxContext::Device {
            family: Family::SignRequest,
            version: 3,
            recipient: other_recipient,
        },
    ] {
        assert_eq!(
            kat::open_key_box(&seed, &ctx, &sealed).map(|k| *k),
            Err(HybridError::Tampered)
        );
    }
    // Version 0 is not a version, and a creation context is not a key box's.
    let zero = BoxContext::Device {
        family: Family::SignRequest,
        version: 0,
        recipient,
    };
    assert_eq!(
        kat::open_key_box(&seed, &zero, &sealed).map(|k| *k),
        Err(HybridError::Context)
    );
}

#[test]
fn a_changed_creation_field_is_refused() {
    let f = committed();
    let c = &f.creation;
    let (seed, sealed) = (arr(&h(&c.seed)), h(&c.sealed));
    let open =
        |v, k, from, to| kat::open_direct(&seed, v, k, from, to, &sealed).map(|p| p.to_vec());
    assert!(open(5, CreationKind::Round2, 1, 2).is_ok());
    for (v, k, from, to) in [
        (4, CreationKind::Round2, 1, 2),
        (5, CreationKind::VaultSecret, 1, 2),
        (5, CreationKind::Round2, 2, 2),
        (5, CreationKind::Round2, 1, 1),
    ] {
        assert_eq!(open(v, k, from, to), Err(HybridError::Tampered));
    }
    // Another key's box: the recipient id is the hash of the key sealed to.
    let other = arr(&h(&f.device.seed));
    assert_eq!(
        kat::open_direct(&other, 5, CreationKind::Round2, 1, 2, &sealed).map(|p| p.to_vec()),
        Err(HybridError::Tampered)
    );
}

fn open_as(env: &HybridEnvelope, f: &File, who: usize) -> Result<Vec<u8>, HybridError> {
    let r = &f.envelope.recipients[who];
    kat::open_hybrid(
        env,
        &arr(&h(&r.seed)),
        &arr(&h(&r.recipient_id)),
        Family::SignRequest,
        3,
    )
    .map(|p| p.to_vec())
}

#[test]
fn a_changed_commit_is_refused_before_a_body_that_would_open() {
    let f = committed();
    let (env, k) = envelope_of(&f);
    let k: [u8; 32] = arr(&k);
    let mut forged = env.clone();
    forged.commit[0] ^= 1;
    // A body that opens under the forged commit: sealed under the same key with the associated
    // data rebuilt from that commit. Only the commitment check stands between it and the opener.
    let ids: Vec<[u8; 32]> = forged.boxes.keys().copied().collect();
    let aad = kat::aad(&forged.kind, &ids, &forged.commit).unwrap();
    forged.body = kat::seal_body_with(&k, &arr(&range(0x80, 0x98)), b"another body", &aad);
    assert_eq!(
        kat::open_body_with(&k, &forged.body, &aad).unwrap(),
        b"another body"
    );
    assert_eq!(open_as(&forged, &f, 0), Err(HybridError::Tampered));
    assert_eq!(open_as(&forged, &f, 1), Err(HybridError::Tampered));
    // The untouched envelope still opens for both.
    assert!(open_as(&env, &f, 0).is_ok() && open_as(&env, &f, 1).is_ok());
}

#[test]
fn a_changed_kind_box_set_or_body_is_refused() {
    let f = committed();
    let (env, _) = envelope_of(&f);
    let mut kind = env.clone();
    kind.kind = "net-sign-request-v4".into();
    assert_eq!(open_as(&kind, &f, 0), Err(HybridError::Tampered));
    // A box id dropped: the other device's box leaves the associated data different.
    let mut dropped = env.clone();
    dropped.boxes.remove(&arr::<32>(&range(0x00, 0x20)));
    assert_eq!(open_as(&dropped, &f, 0), Err(HybridError::Tampered));
    // The device's own box dropped: nothing to open.
    assert_eq!(open_as(&dropped, &f, 1), Err(HybridError::NotARecipient));
    // A body flipped, and a body moved under another envelope's commit.
    let mut body = env.clone();
    *body.body.last_mut().unwrap() ^= 1;
    assert_eq!(open_as(&body, &f, 0), Err(HybridError::Tampered));
    let mut other = env.clone();
    other.commit = [9u8; 32];
    assert_eq!(open_as(&other, &f, 0), Err(HybridError::Tampered));
    // The box of one device placed under the other's id.
    let mut swapped = env.clone();
    let (a, b) = (arr::<32>(&range(0x20, 0x40)), arr::<32>(&range(0x00, 0x20)));
    let (ba, bb) = (swapped.boxes[&a].clone(), swapped.boxes[&b].clone());
    swapped.boxes.insert(a, bb);
    swapped.boxes.insert(b, ba);
    assert_eq!(open_as(&swapped, &f, 0), Err(HybridError::Tampered));
    assert_eq!(open_as(&swapped, &f, 1), Err(HybridError::Tampered));
    // Opened under another family or version.
    let r = &f.envelope.recipients[0];
    for (fam, ver) in [(Family::UfvkAnswer, 3), (Family::SignRequest, 2)] {
        assert_eq!(
            kat::open_hybrid(&env, &arr(&h(&r.seed)), &arr(&h(&r.recipient_id)), fam, ver)
                .map(|p| p.to_vec()),
            Err(HybridError::Tampered)
        );
    }
}
