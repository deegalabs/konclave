//! The transaction the coordinator's builder makes under NU8, read by the device (B2).
//!
//! `vectors/nu8_builder.pczt` is what `konclave-signer`'s `propose_and_build` produced on a network
//! with NU8 active (test `the_nu8_transaction_the_builder_makes_has_the_branch_version_and_expiry_the_device_reads`
//! in konclave-signer/src/main.rs rewrites it and `nu8_builder.json` when `KONCLAVE_WRITE_NU8_FIXTURE`
//! names a directory). The json holds the sighash the SIGNER computed for it. Here the device reads the
//! same bytes with a table that has an NU8 row, and must arrive at the same sighash; with a table that
//! stops at NU7 it must refuse. Public data only (a throwaway test wallet's own payment, unproven).
//!
//! The table is made up for the test (no mainnet row would fit a builder chain at height 100,000), and
//! the file is its own so that it moves no line of lib.rs and the committed `wasm-pkg` stays what the
//! source builds.

use konclave_seal::epochs::{Anchor, NU7, NU8};
use konclave_wasm::pczt_bridge::{read_for_signing_with, Epoch, NetworkRules};
use pczt::Pczt;

mod support;

const VECTOR: &[u8] = include_bytes!("vectors/nu8_builder.pczt");
const META: &str = include_str!("vectors/nu8_builder.json");
const ANCHOR_UNIX: i64 = 1_800_000_000;
const NU8_AT: u32 = 100_000;

static NU7_ROW: Epoch = Epoch {
    activation_height: 90_000,
    branch_id: NU7,
    tx_version: 6,
    version_group_id: 0xD884_B698,
    spacing_s: 25,
    expiry_delta: 120,
};
static NU8_ROW: Epoch = Epoch {
    activation_height: NU8_AT,
    branch_id: NU8,
    tx_version: 6,
    version_group_id: 0xD884_B698,
    spacing_s: 25,
    expiry_delta: 120,
};
static WITH_NU8: [Epoch; 2] = [NU7_ROW, NU8_ROW];
static WITHOUT_NU8: [Epoch; 1] = [NU7_ROW];

fn field(key: &str) -> String {
    let at = META.find(&format!("\"{key}\":")).expect(key) + key.len() + 3;
    META[at..]
        .trim_start_matches('"')
        .split(['"', ',', '}'])
        .next()
        .unwrap()
        .to_string()
}

/// The builder's test wallet runs on a regtest-like network, so its payee label is a `uregtest1...`
/// address, and the device only knows mainnet. The label is advisory text (the commitment is what
/// pays, and the device checks the label names that receiver), so the same receiver is re-encoded
/// for mainnet here and nothing else of the transaction is touched.
fn for_mainnet(bytes: &[u8]) -> Vec<u8> {
    use zcash_address::unified::{Address, Encoding};
    use zcash_protocol::consensus::NetworkType;
    let at = bytes
        .windows(9)
        .position(|w| w == b"uregtest1")
        .expect("the label");
    let len = bytes[at..]
        .iter()
        .take_while(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        .count();
    let label = std::str::from_utf8(&bytes[at..at + len]).unwrap();
    let (_, _, ua) = Address::decode(label).expect("a unified address");
    let main = ua.encode(&NetworkType::Main);
    // On the wire: Some(1), the varint length (one byte below 128, two below 16384), the text.
    let old = [&[1u8][..], &varint(len), label.as_bytes()].concat();
    let new = [&[1u8][..], &varint(main.len()), main.as_bytes()].concat();
    let from = bytes
        .windows(old.len())
        .position(|w| w == old)
        .expect("the label on the wire");
    [&bytes[..from], &new, &bytes[from + old.len()..]].concat()
}

fn varint(mut v: usize) -> Vec<u8> {
    let mut out = vec![];
    loop {
        let byte = (v & 0x7f) as u8;
        v >>= 7;
        if v == 0 {
            out.push(byte);
            return out;
        }
        out.push(byte | 0x80);
    }
}

fn rules(epochs: &'static [Epoch], expiry: u32) -> NetworkRules {
    NetworkRules {
        epochs,
        fees: konclave_seal::epochs::MAINNET.fees,
        // The made-up clock: the block 130 before the expiry, so +250 s is the target (expiry - 120).
        anchor: Anchor {
            height: expiry - 130,
            unix: ANCHOR_UNIX,
        },
    }
}

#[test]
fn the_vector_is_what_the_signer_says_it_is() {
    let pczt = Pczt::parse(VECTOR).unwrap();
    assert_eq!(*pczt.global().consensus_branch_id(), NU8);
    assert_eq!(*pczt.global().tx_version(), 6);
    assert_eq!(
        pczt.global().expiry_height().to_string(),
        field("expiry_height")
    );
    // target + 120: the signer's tip + 1 + 120.
    assert_eq!(
        *pczt.global().expiry_height(),
        field("tip").parse::<u32>().unwrap() + 121
    );
}

#[test]
fn the_device_reads_the_nu8_transaction_the_builder_makes_to_the_signers_sighash() {
    let bytes = for_mainnet(VECTOR);
    let expiry = *Pczt::parse(&bytes).unwrap().global().expiry_height();
    let got = read_for_signing_with(
        &rules(&WITH_NU8, expiry),
        &bytes,
        ANCHOR_UNIX + 25 * 10,
        None,
        Some(&support::fvk_in(&bytes)),
    )
    .expect("a device whose table has the NU8 row reads the coordinator's NU8 transaction");
    assert_eq!(got.branch_id, NU8);
    assert_eq!(got.expiry_height, expiry);
    assert_eq!(hex::encode(got.sighash), field("sighash"));
}

#[test]
fn a_device_whose_table_has_no_nu8_row_refuses_it() {
    let bytes = for_mainnet(VECTOR);
    let expiry = *Pczt::parse(&bytes).unwrap().global().expiry_height();
    let e = read_for_signing_with(
        &rules(&WITHOUT_NU8, expiry),
        &bytes,
        ANCHOR_UNIX + 25 * 10,
        None,
        Some(&support::fvk_in(&bytes)),
    )
    .map(|_| ())
    .unwrap_err();
    assert!(e.starts_with("[network]"), "{e}");
}
