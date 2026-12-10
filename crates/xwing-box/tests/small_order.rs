//! A small-order X25519 component is refused on both sides.
//!
//! x-wing 0.1.1 checks nothing on the encapsulation side (its `EncapsulationKey` validates only the
//! ML-KEM half), so the refusal there is this crate's `check_recipient_key`. On the decapsulation
//! side x-wing's plain key accepts the ciphertext and returns a shared key; the crate's
//! `DecapsulationKey` is the refusing type. Each test below also shows the accepting default, so a
//! change that swaps the type back is caught by the assertion that differs.

use serde::Deserialize;
use x_wing::{Ciphertext, Decapsulate, TryDecapsulate};
use xwing_box::{
    check_recipient_key, DecapsulationKey, KeyError, CIPHERTEXT_SIZE, RECIPIENT_KEY_SIZE,
};

/// Points of order 1, 2, 4 and 8 on Curve25519 and their non-canonical encodings
/// (the list libsodium and the X25519 test suites use).
const SMALL_ORDER: [[u8; 32]; 7] = [
    hex32("0000000000000000000000000000000000000000000000000000000000000000"),
    hex32("0100000000000000000000000000000000000000000000000000000000000000"),
    hex32("e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800"),
    hex32("5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157"),
    hex32("ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f"),
    hex32("edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f"),
    hex32("eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f"),
];

/// Every spelling of each point: as listed, and with bit 255 set, which X25519 ignores when it
/// decodes (RFC 7748 §5), so the same point under another encoding.
fn every_spelling() -> Vec<[u8; 32]> {
    let mut all = SMALL_ORDER.to_vec();
    for p in SMALL_ORDER {
        let mut high = p;
        high[31] |= 0x80;
        all.push(high);
    }
    assert_eq!(all.len(), 14);
    all
}

const fn hex32(s: &str) -> [u8; 32] {
    const fn nib(c: u8) -> u8 {
        match c {
            b'0'..=b'9' => c - b'0',
            b'a'..=b'f' => c - b'a' + 10,
            _ => panic!("hex"),
        }
    }
    let b = s.as_bytes();
    let mut out = [0u8; 32];
    let mut i = 0;
    while i < 32 {
        out[i] = (nib(b[2 * i]) << 4) | nib(b[2 * i + 1]);
        i += 1;
    }
    out
}

#[derive(Deserialize)]
struct Vector {
    #[serde(with = "hex")]
    sk: Vec<u8>,
    #[serde(with = "hex")]
    pk: Vec<u8>,
    #[serde(with = "hex")]
    ct: Vec<u8>,
}

fn first_vector() -> Vector {
    let mut all: Vec<Vector> =
        serde_json::from_str(include_str!("vectors/xwing-draft11.json")).unwrap();
    all.swap_remove(0)
}

#[test]
fn an_honest_key_is_accepted() {
    assert!(check_recipient_key(&first_vector().pk).is_ok());
}

#[test]
fn encapsulation_refuses_a_small_order_x25519_half() {
    let v = first_vector();
    for (i, p) in every_spelling().iter().enumerate() {
        let mut pk = v.pk.clone();
        pk[RECIPIENT_KEY_SIZE - 32..].copy_from_slice(p);
        // x-wing alone takes it.
        assert!(
            x_wing::EncapsulationKey::try_from(pk.as_slice()).is_ok(),
            "point {i}"
        );
        assert_eq!(
            check_recipient_key(&pk).unwrap_err(),
            KeyError::SmallOrderX25519,
            "point {i}"
        );
    }
}

#[test]
fn decapsulation_refuses_a_small_order_x25519_half() {
    let v = first_vector();
    let sk: [u8; 32] = v.sk.as_slice().try_into().unwrap();
    for (i, p) in every_spelling().iter().enumerate() {
        let mut ct = v.ct.clone();
        ct[CIPHERTEXT_SIZE - 32..].copy_from_slice(p);
        let ct = Ciphertext::try_from(ct.as_slice()).unwrap();
        // x-wing's plain key cannot refuse it: its `decapsulate` is infallible and returns a key.
        let _accepted: [u8; 32] = x_wing::DecapsulationKey::from(sk).decapsulate(&ct).into();
        assert!(
            DecapsulationKey::from(sk).try_decapsulate(&ct).is_err(),
            "point {i}"
        );
    }
}

#[test]
fn encapsulation_refuses_an_ml_kem_half_out_of_range() {
    let mut pk = first_vector().pk;
    // The first 12-bit coefficient becomes 4095, above q = 3329 (FIPS 203 §7.2 modulus check).
    pk[0] = 0xff;
    pk[1] |= 0x0f;
    assert_eq!(check_recipient_key(&pk).unwrap_err(), KeyError::MlKem);
}

#[test]
fn a_key_of_the_wrong_length_is_refused() {
    let pk = first_vector().pk;
    assert_eq!(
        check_recipient_key(&pk[..RECIPIENT_KEY_SIZE - 1]).unwrap_err(),
        KeyError::Length
    );
}
