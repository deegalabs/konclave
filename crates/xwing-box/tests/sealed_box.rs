//! The box: what it seals, what it refuses, and the committed vectors the second reader also opens.
//!
//! `vectors/box-neutral.json` holds boxes sealed with fixed randomness (the upstream X-Wing `seed`
//! and `eseed`, then a fixed nonce) under a neutral label; `vectors/box-refusal.json` holds boxes
//! each changed in one way, with the refusal it must get. Both are pinned in SHA256SUMS. They were
//! written once by `XWING_BOX_WRITE_VECTORS=1 cargo test --test sealed_box`, and are checked here
//! and, from the draft and RFC texts, by `scripts/xwing-second-reader.py`.

use serde::{Deserialize, Serialize};
use xwing_box::kat::{seal_with, xwing_public_key};
use xwing_box::{
    encode_fields, fingerprint, open, public_key, seal, BoxError, KeyError, CIPHERTEXT_SIZE,
    FP_SIZE, NONCE_SIZE, OVERHEAD,
};

mod pinned;

const LABEL: &[u8] = b"xwing-box-neutral-test-v1";

fn seed(n: u8) -> [u8; 32] {
    [n; 32]
}

#[test]
fn an_empty_label_is_refused_everywhere() {
    let pk = public_key(&seed(1));
    assert_eq!(encode_fields(b"", &[b"x"]), Err(BoxError::EmptyLabel));
    assert_eq!(seal(&pk, b"", &[], b"m"), Err(BoxError::EmptyLabel));
    // The label is checked before the key, so no encapsulation runs for a box that cannot be opened.
    assert_eq!(seal(&[0u8; 3], b"", &[], b"m"), Err(BoxError::EmptyLabel));
    let sealed = seal(&pk, LABEL, &[], b"m").unwrap();
    assert_eq!(open(&seed(1), b"", &[], &sealed), Err(BoxError::EmptyLabel));
    // The label is checked before anything is read from the box.
    assert_eq!(
        open(&seed(1), b"", &[], b"short"),
        Err(BoxError::EmptyLabel)
    );
}

#[test]
fn the_encoder_prefixes_every_input_with_its_length() {
    let got = encode_fields(b"L", &[b"ab", b""]).unwrap();
    assert_eq!(got, b"\0\0\0\x01L\0\0\0\x02ab\0\0\0\0");
    // Moving a byte across a boundary changes the encoding.
    assert_ne!(
        encode_fields(b"L", &[b"ab", b"c"]),
        encode_fields(b"L", &[b"a", b"bc"])
    );
    assert_ne!(encode_fields(b"L", &[]), encode_fields(b"L", &[b""]));
}

/// The worked example: the `info` of neutral vector 0, written by hand from the layout (label,
/// then each field, then the recipient's fingerprint, each after its length as a big-endian u32).
#[test]
fn the_first_neutral_vector_derives_from_the_hand_written_info() {
    let v: File<BoxVector> = serde_json::from_slice(NEUTRAL).unwrap();
    let v = &v.vectors[0];
    let fp = fingerprint(&xwing_public_key(v.seed.clone().try_into().unwrap()));
    let mut all = fields(&v.fields);
    all.push(fp.to_vec());
    let expected = hex::decode(concat!(
        "00000019",
        "7877696e672d626f782d6e65757472616c2d746573742d7631", // xwing-box-neutral-test-v1
        "00000006",
        "66616d696c79", // family
        "00000004",
        "00000001",
        "0000000b",
        "726563697069656e742d30", // recipient-0
        "00000008",
        "2e816deebcd76c5c", // fp
    ))
    .unwrap();
    assert_eq!(expected.len(), 74);
    assert_eq!(encode_fields(&v.label, &refs(&all)).unwrap(), expected);
}

#[test]
fn a_box_opens_with_its_seed_label_and_fields_only() {
    let pk = public_key(&seed(1));
    let fields: &[&[u8]] = &[b"family", b"7", b"recipient"];
    let sealed = seal(&pk, LABEL, fields, b"the body key").unwrap();
    assert_eq!(sealed.len(), OVERHEAD + 12);
    assert_eq!(&sealed[CIPHERTEXT_SIZE..][..FP_SIZE], fingerprint(&pk));
    assert_eq!(
        open(&seed(1), LABEL, fields, &sealed).unwrap().as_slice(),
        b"the body key"
    );

    let t = Err(BoxError::Tampered);
    assert_eq!(
        open(&seed(2), LABEL, fields, &sealed),
        t,
        "another recipient"
    );
    assert_eq!(
        open(&seed(1), b"other-label", fields, &sealed),
        t,
        "another label"
    );
    assert_eq!(
        open(&seed(1), LABEL, &fields[..2], &sealed),
        t,
        "a field fewer"
    );
    let moved: &[&[u8]] = &[b"famil", b"y7", b"recipient"];
    assert_eq!(
        open(&seed(1), LABEL, moved, &sealed),
        t,
        "a byte across fields"
    );
}

#[test]
fn a_32_byte_key_seals_to_1200_bytes() {
    assert_eq!(OVERHEAD + 32, 1200);
    let sealed = seal(&public_key(&seed(3)), LABEL, &[], &[0u8; 32]).unwrap();
    assert_eq!(sealed.len(), 1200);
}

#[test]
fn a_changed_byte_anywhere_is_refused() {
    let pk = public_key(&seed(1));
    let sealed = seal(&pk, LABEL, &[b"f"], b"plaintext").unwrap();
    // The ML-KEM half, the X25519 half, the fingerprint, the nonce, the body and the tag.
    for at in [
        0,
        1100,
        CIPHERTEXT_SIZE,
        CIPHERTEXT_SIZE + FP_SIZE,
        OVERHEAD - 16,
        sealed.len() - 1,
    ] {
        let mut b = sealed.clone();
        b[at] ^= 1;
        assert_eq!(
            open(&seed(1), LABEL, &[b"f"], &b),
            Err(BoxError::Tampered),
            "byte {at}"
        );
    }
}

#[test]
fn a_box_one_byte_short_is_refused_as_short() {
    let sealed = seal(&public_key(&seed(1)), LABEL, &[], b"").unwrap();
    assert_eq!(sealed.len(), OVERHEAD);
    assert_eq!(open(&seed(1), LABEL, &[], &sealed).unwrap().as_slice(), b"");
    assert_eq!(
        open(&seed(1), LABEL, &[], &sealed[..OVERHEAD - 1]),
        Err(BoxError::Length)
    );
}

#[test]
fn a_small_order_point_is_refused_on_both_sides() {
    let mut pk = public_key(&seed(1));
    pk[1184..].copy_from_slice(&[0u8; 32]);
    assert_eq!(
        seal(&pk, LABEL, &[], b"m"),
        Err(BoxError::Key(KeyError::SmallOrderX25519))
    );
    let mut sealed = seal(&public_key(&seed(1)), LABEL, &[], b"m").unwrap();
    sealed[1088..CIPHERTEXT_SIZE].copy_from_slice(&[0u8; 32]);
    assert_eq!(
        open(&seed(1), LABEL, &[], &sealed),
        Err(BoxError::SmallOrder)
    );
}

#[test]
fn two_seals_of_one_message_differ() {
    let pk = public_key(&seed(1));
    let (a, b) = (
        seal(&pk, LABEL, &[], b"m").unwrap(),
        seal(&pk, LABEL, &[], b"m").unwrap(),
    );
    assert_ne!(a[..CIPHERTEXT_SIZE], b[..CIPHERTEXT_SIZE]);
    assert_ne!(
        a[CIPHERTEXT_SIZE + FP_SIZE..][..NONCE_SIZE],
        b[CIPHERTEXT_SIZE + FP_SIZE..][..NONCE_SIZE]
    );
}

// ---- committed vectors ----

#[derive(Deserialize)]
struct Upstream {
    #[serde(with = "hex")]
    seed: Vec<u8>,
    #[serde(with = "hex")]
    eseed: Vec<u8>,
}

#[derive(Serialize, Deserialize, Clone)]
struct BoxVector {
    #[serde(with = "hex")]
    seed: Vec<u8>,
    #[serde(with = "hex")]
    eseed: Vec<u8>,
    #[serde(with = "hex")]
    nonce: Vec<u8>,
    #[serde(with = "hex")]
    label: Vec<u8>,
    fields: Vec<String>,
    #[serde(with = "hex")]
    plaintext: Vec<u8>,
    #[serde(rename = "box", with = "hex")]
    sealed: Vec<u8>,
}

#[derive(Serialize, Deserialize)]
struct Refusal {
    name: String,
    #[serde(with = "hex")]
    seed: Vec<u8>,
    #[serde(with = "hex")]
    label: Vec<u8>,
    fields: Vec<String>,
    #[serde(rename = "box", with = "hex")]
    sealed: Vec<u8>,
    refusal: String,
}

#[derive(Serialize, Deserialize)]
struct File<T> {
    comment: String,
    vectors: Vec<T>,
}

fn fields(v: &[String]) -> Vec<Vec<u8>> {
    v.iter().map(|f| hex::decode(f).unwrap()).collect()
}

fn refs(v: &[Vec<u8>]) -> Vec<&[u8]> {
    v.iter().map(Vec::as_slice).collect()
}

/// The inputs: the three upstream X-Wing vectors' randomness, a fixed nonce each, and fields and
/// plaintexts that cover an empty field first and in the middle, no field at all, an empty
/// plaintext and a 32-byte key.
fn neutral_inputs() -> Vec<BoxVector> {
    let bytes = include_bytes!("vectors/xwing-draft06.json");
    pinned::check("xwing-draft06.json", bytes);
    let up: Vec<Upstream> = serde_json::from_slice(bytes).unwrap();
    let cases: [(&[&[u8]], &[u8]); 3] = [
        (
            &[b"family", b"\x00\x00\x00\x01", b"recipient-0"],
            &[0x42; 32],
        ),
        (&[b"", b"x", b"", b"y"], b""),
        (
            &[],
            b"a plaintext longer than one ChaCha20 block, so the counter moves past one.",
        ),
    ];
    up.iter()
        .zip(cases)
        .enumerate()
        .map(|(i, (u, (f, pt)))| BoxVector {
            seed: u.seed.clone(),
            eseed: u.eseed.clone(),
            nonce: (0..NONCE_SIZE as u8).map(|b| b + 0x10 * i as u8).collect(),
            label: LABEL.to_vec(),
            fields: f.iter().map(hex::encode).collect(),
            plaintext: pt.to_vec(),
            sealed: Vec::new(),
        })
        .collect()
}

fn seal_vector(v: &BoxVector) -> Vec<u8> {
    let pk = xwing_public_key(v.seed.clone().try_into().unwrap());
    let f = fields(&v.fields);
    seal_with(
        &pk,
        &v.label,
        &refs(&f),
        &v.plaintext,
        &v.eseed.clone().try_into().unwrap(),
        &v.nonce.clone().try_into().unwrap(),
        None,
    )
    .unwrap()
}

/// The first neutral box sealed again with the same randomness but naming another key's
/// fingerprint, with the box key derived from that forged fingerprint, so its tag is valid for it.
fn forged_fp(v: &BoxVector) -> Vec<u8> {
    let pk = xwing_public_key(v.seed.clone().try_into().unwrap());
    let other = fingerprint(&public_key(&seed(2)));
    let f = fields(&v.fields);
    seal_with(
        &pk,
        &v.label,
        &refs(&f),
        &v.plaintext,
        &v.eseed.clone().try_into().unwrap(),
        &v.nonce.clone().try_into().unwrap(),
        Some(other),
    )
    .unwrap()
}

fn refusals(v: &BoxVector) -> Vec<Refusal> {
    let r = |name: &str, label: &[u8], f: &[String], sealed: Vec<u8>, refusal: &str| Refusal {
        name: name.into(),
        seed: v.seed.clone(),
        label: label.to_vec(),
        fields: f.to_vec(),
        sealed,
        refusal: refusal.into(),
    };
    let flip = |at: usize| {
        let mut b = v.sealed.clone();
        b[at] ^= 1;
        b
    };
    let mut small = v.sealed.clone();
    small[1088..CIPHERTEXT_SIZE].copy_from_slice(&[0u8; 32]);
    let mut moved = v.fields.clone();
    moved[1] = format!("{}{}", &moved[0][10..], moved[1]);
    moved[0].truncate(10);
    vec![
        r(
            "fingerprint changed",
            &v.label,
            &v.fields,
            flip(CIPHERTEXT_SIZE),
            "tampered",
        ),
        r(
            "fingerprint of another key, tag made for it",
            &v.label,
            &v.fields,
            forged_fp(v),
            "tampered",
        ),
        r(
            "nonce changed",
            &v.label,
            &v.fields,
            flip(CIPHERTEXT_SIZE + FP_SIZE),
            "tampered",
        ),
        r(
            "tag changed",
            &v.label,
            &v.fields,
            flip(v.sealed.len() - 1),
            "tampered",
        ),
        r(
            "ML-KEM ciphertext changed",
            &v.label,
            &v.fields,
            flip(0),
            "tampered",
        ),
        r(
            "another label",
            b"xwing-box-neutral-test-v2",
            &v.fields,
            v.sealed.clone(),
            "tampered",
        ),
        r(
            "a byte moved across fields",
            &v.label,
            &moved,
            v.sealed.clone(),
            "tampered",
        ),
        r(
            "X25519 half small order",
            &v.label,
            &v.fields,
            small,
            "small_order",
        ),
        r(
            "one byte short",
            &v.label,
            &v.fields,
            v.sealed[..OVERHEAD - 1].to_vec(),
            "length",
        ),
        r(
            "empty label",
            b"",
            &v.fields,
            v.sealed.clone(),
            "empty_label",
        ),
        r(
            "empty label and a box one byte short",
            b"",
            &v.fields,
            v.sealed[..OVERHEAD - 1].to_vec(),
            "empty_label",
        ),
    ]
}

fn refusal_of(e: BoxError) -> &'static str {
    match e {
        BoxError::Tampered => "tampered",
        BoxError::SmallOrder => "small_order",
        BoxError::Length => "length",
        BoxError::EmptyLabel => "empty_label",
        other => panic!("unexpected refusal {other:?}"),
    }
}

const NEUTRAL: &[u8] = include_bytes!("vectors/box-neutral.json");
const REFUSAL: &[u8] = include_bytes!("vectors/box-refusal.json");

#[test]
fn the_neutral_vectors_seal_and_open_as_committed() {
    pinned::check("box-neutral.json", NEUTRAL);
    let file: File<BoxVector> = serde_json::from_slice(NEUTRAL).unwrap();
    let inputs = neutral_inputs();
    assert_eq!(file.vectors.len(), 3);
    for (i, (v, want)) in file.vectors.iter().zip(&inputs).enumerate() {
        assert_eq!(
            (
                &v.seed,
                &v.eseed,
                &v.nonce,
                &v.label,
                &v.fields,
                &v.plaintext
            ),
            (
                &want.seed,
                &want.eseed,
                &want.nonce,
                &want.label,
                &want.fields,
                &want.plaintext
            ),
            "vector {i}: inputs"
        );
        assert_eq!(
            hex::encode(seal_vector(v)),
            hex::encode(&v.sealed),
            "vector {i}: box"
        );
        let f = fields(&v.fields);
        let seed: [u8; 32] = v.seed.clone().try_into().unwrap();
        assert_eq!(
            open(&seed, &v.label, &refs(&f), &v.sealed)
                .unwrap()
                .as_slice(),
            v.plaintext
        );
    }
}

#[test]
fn the_refusal_vectors_are_refused_as_committed() {
    pinned::check("box-refusal.json", REFUSAL);
    let file: File<Refusal> = serde_json::from_slice(REFUSAL).unwrap();
    let neutral: File<BoxVector> = serde_json::from_slice(NEUTRAL).unwrap();
    let want = refusals(&neutral.vectors[0]);
    assert_eq!(file.vectors.len(), want.len());
    for (r, w) in file.vectors.iter().zip(&want) {
        assert_eq!(
            (&r.name, &r.seed, &r.label, &r.fields, &r.sealed, &r.refusal),
            (&w.name, &w.seed, &w.label, &w.fields, &w.sealed, &w.refusal),
            "{}: as derived from the first neutral vector",
            r.name
        );
        let f = fields(&r.fields);
        let seed: [u8; 32] = r.seed.clone().try_into().unwrap();
        let got = open(&seed, &r.label, &refs(&f), &r.sealed).map_err(refusal_of);
        assert_eq!(got, Err(r.refusal.as_str()), "{}", r.name);
    }
}

/// Writes the two files when asked, so they are generated by the code the tests then hold to them.
/// Ignored by default: run it with `--ignored` and `XWING_BOX_WRITE_VECTORS=1`, then record the new
/// hashes in `SHA256SUMS` by hand. A test that only writes can never fail, so it is not in the run.
#[test]
#[ignore = "writes the committed vectors; run on purpose only"]
fn write_vectors_when_asked() {
    if std::env::var("XWING_BOX_WRITE_VECTORS").as_deref() != Ok("1") {
        return;
    }
    let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/vectors/");
    let mut vs = neutral_inputs();
    for v in &mut vs {
        v.sealed = seal_vector(v);
    }
    let neutral = File {
        comment: "Boxes sealed by xwing-box with fixed randomness: the seed and eseed of the three \
                  upstream X-Wing vectors (xwing-draft06.json), then the nonce. fields are hex. \
                  The box is ciphertext (1120) || fp (8) || nonce (24) || XChaCha20-Poly1305 output."
            .into(),
        vectors: vs.clone(),
    };
    let refusal = File {
        comment: "The first neutral box changed in one way each, with the refusal it must get."
            .into(),
        vectors: refusals(&vs[0]),
    };
    let write = |name: &str, v: String| std::fs::write(format!("{dir}{name}"), v + "\n").unwrap();
    write(
        "box-neutral.json",
        serde_json::to_string_pretty(&neutral).unwrap(),
    );
    write(
        "box-refusal.json",
        serde_json::to_string_pretty(&refusal).unwrap(),
    );
}
