//! What the v0.26.0 code signed and derived still reads the same, byte for byte.
//!
//! `fixtures/v026_statements.txt` was written by THIS file run in a checkout of the v0.26.0 tag
//! (4b492e1c), with `KONCLAVE_WRITE_STATEMENTS=<path>`. The test below reads it under the code of
//! today: every message, encoding, digest, derived key and certificate string is recomputed and
//! compared, and every signature v0.26.0 made is verified. The file uses only the API v0.26.0 had, so
//! the same file run at the tag against a fixture written by today's code checks the other way. That
//! direction is a manual run at the tag (`KONCLAVE_CHECK_STATEMENTS=<path>`); CI runs only this one.
//!
//! Not pinned here: the Ed25519 write key derived from `write_seed` and a write signature made by
//! v0.26.0 (`write_pub` below is a constant). The seed is pinned; the key and a signature belong in
//! the next fixture written at a tag.
//!
//! A deployment that runs a device and a coordinator of different versions depends on this: a seat
//! certificate signed by one must verify under the other.
#![cfg(feature = "share-sig")]

use konclave_seal::share_sig::{
    read_key_hash, seat_message, sign_room, sign_seat, verify_room, verify_seat, PkpCanonical,
    ProofJson, SeatProof, SeatStatement,
};
use konclave_seal::{
    device_key_from_share, write_key_seed_from_share, write_message, ALL_WRITE_ACTIONS,
};
use reddsa::orchard::SpendAuth;

const FIXTURE: &str = include_str!("fixtures/v026_statements.txt");

fn hx(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn arr<const N: usize>(s: &str) -> [u8; N] {
    konclave_seal::hex::decode(s)
        .expect("the fixture holds hex")
        .try_into()
        .expect("the fixture's field has its length")
}

/// A small scalar, so the share is a valid signing key on every version.
fn share() -> [u8; 32] {
    let mut s = [0u8; 32];
    s[0] = 7;
    s[1] = 0x26;
    s
}

fn verifying_share() -> [u8; 32] {
    let sk = reddsa::SigningKey::<SpendAuth>::try_from(share()).unwrap();
    <[u8; 32]>::from(reddsa::VerificationKey::from(&sk))
}

fn statement() -> SeatStatement {
    SeatStatement {
        vault_id: [0x11; 32],
        cp: 3,
        t: 2,
        n: 3,
        seat: 2,
        pkp_digest: package().digest(),
        read_key_hash: read_key_hash(&[0x55; 32]),
        comms_pub: device_key_from_share(b"konclave v026 key package").public_bytes(),
        write_pub: [0x66; 32],
    }
}

fn package() -> PkpCanonical {
    PkpCanonical {
        group_key: [0x21; 32],
        t: 2,
        shares: vec![[0x31; 32], [0x32; 32], [0x33; 32]],
    }
}

const ROOM_MSG: &[u8] = b"{\"kind\":\"rejoin\",\"seat\":2}";

/// Every deterministic value, by name. Signatures are randomised, so they are checked by verifying.
fn deterministic() -> Vec<(String, String)> {
    let st = statement();
    let mut out = vec![
        ("verifying_share".into(), hx(&verifying_share())),
        ("pkp_encode".into(), hx(&package().encode())),
        ("pkp_digest".into(), hx(&package().digest())),
        ("read_key_hash".into(), hx(&read_key_hash(&[0x55; 32]))),
        ("comms_pub".into(), hx(&st.comms_pub)),
        (
            "write_seed".into(),
            hx(&write_key_seed_from_share(b"konclave v026 key package")),
        ),
        ("seat_message".into(), hx(&seat_message(&st))),
    ];
    for a in ALL_WRITE_ACTIONS {
        out.push((
            format!("write_message_{}", a.tag()),
            hx(&write_message("v-26", a, "p\0q", 2, 1_764_000_000, "n-1")),
        ));
    }
    out
}

fn proof(sig: [u8; 64]) -> SeatProof {
    let st = statement();
    SeatProof {
        seat: st.seat,
        comms_pub: st.comms_pub,
        write_pub: st.write_pub,
        read_key_hash: st.read_key_hash,
        sig,
    }
}

fn field<'a>(text: &'a str, name: &str) -> &'a str {
    text.lines()
        .find_map(|l| l.strip_prefix(name).and_then(|r| r.strip_prefix(' ')))
        .unwrap_or_else(|| panic!("the fixture has no {name}"))
}

/// Write the fixture with the code of this checkout.
fn write(path: &str) {
    let seat_sig = sign_seat(&share(), &statement()).unwrap();
    let room_sig = sign_room(&share(), ROOM_MSG).unwrap();
    let pj = ProofJson::from(&proof(seat_sig));
    let mut text = String::from(
        "# Written by konclave-seal/tests/v026_statements.rs; the committed copy at the v0.26.0 tag (4b492e1c).\n",
    );
    for (k, v) in deterministic() {
        text += &format!("{k} {v}\n");
    }
    text += &format!("seat_sig {}\nroom_sig {}\n", hx(&seat_sig), hx(&room_sig));
    text += &format!(
        "proof_comms_pub {}\nproof_write_pub {}\nproof_read_key_hash {}\nproof_sig {}\n",
        pj.comms_pub, pj.write_pub, pj.read_key_hash, pj.sig
    );
    std::fs::write(path, text).unwrap();
}

fn check(text: &str) {
    for (k, v) in deterministic() {
        assert_eq!(field(text, &k), v, "{k} changed");
    }
    let seat_sig: [u8; 64] = arr(field(text, "seat_sig"));
    let room_sig: [u8; 64] = arr(field(text, "room_sig"));
    let vs = verifying_share();
    assert!(
        verify_seat(&vs, &statement(), &seat_sig),
        "the seat certificate no longer verifies"
    );
    assert!(
        verify_room(&vs, ROOM_MSG, &room_sig),
        "the room signature no longer verifies"
    );
    // The certificate as it travels: today's encoder writes the strings the fixture's writer wrote,
    // and today's parser reads them back to the same certificate.
    let pj = ProofJson::from(&proof(seat_sig));
    let want = ProofJson {
        seat: 2,
        comms_pub: field(text, "proof_comms_pub").into(),
        write_pub: field(text, "proof_write_pub").into(),
        read_key_hash: field(text, "proof_read_key_hash").into(),
        sig: field(text, "proof_sig").into(),
    };
    assert_eq!(pj, want, "the certificate's JSON strings changed");
    assert_eq!(want.parse(), Some(proof(seat_sig)));
}

#[test]
fn what_v026_signed_and_derived_reads_the_same_today() {
    if let Ok(path) = std::env::var("KONCLAVE_WRITE_STATEMENTS") {
        write(&path);
        return;
    }
    if let Ok(path) = std::env::var("KONCLAVE_CHECK_STATEMENTS") {
        check(&std::fs::read_to_string(path).unwrap());
    }
    check(FIXTURE);
}

/// The check cannot pass a fixture that says something else.
#[test]
fn a_changed_byte_or_signature_is_refused() {
    let flip = |name: &str| {
        let v = field(FIXTURE, name);
        let c = if v.starts_with('0') { "1" } else { "0" };
        FIXTURE.replacen(&format!("{name} {v}"), &format!("{name} {c}{}", &v[1..]), 1)
    };
    for name in [
        "seat_message",
        "pkp_digest",
        "write_message_approve",
        "seat_sig",
        "room_sig",
        "proof_sig",
    ] {
        let bad = flip(name);
        assert!(
            std::panic::catch_unwind(|| check(&bad)).is_err(),
            "{name} flipped still passed"
        );
    }
    // The signatures themselves are refused by the verifiers, not only by the JSON comparison.
    let mut seat_sig: [u8; 64] = arr(field(FIXTURE, "seat_sig"));
    seat_sig[0] ^= 1;
    assert!(!verify_seat(&verifying_share(), &statement(), &seat_sig));
    let mut room_sig: [u8; 64] = arr(field(FIXTURE, "room_sig"));
    room_sig[0] ^= 1;
    assert!(!verify_room(&verifying_share(), ROOM_MSG, &room_sig));
}
