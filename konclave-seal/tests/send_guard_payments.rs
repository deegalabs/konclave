//! The destination verdict read against an outside table: zcash-send-guard's NU8 payment-pool
//! vectors (tests/fixtures/send_guard_ironwood_payments.json, see the fixtures README). Each row
//! gives an address, its network and what a payment funded from Ironwood can do with it after NU8:
//! the pool it lands in, or why it cannot be paid. The addresses come from zcash-test-vectors and
//! zcash-send-guard, not from the code under test. The verdict takes no height or funding pool, so
//! the fixture keeps only the Ironwood-funded rows at the NU8 activation height.
//!
//! A vault pays only an Orchard receiver on the web, so some rows differ on purpose. Those are
//! listed in `EXPECTED_DIFFERENCES` with the table's outcome and the reason, and the test fails if
//! the table's side changes or a row stops differing.
#![cfg(feature = "receivers")]

use konclave_seal::destination::{verdict, NetworkType, Refusal, Verdict};

const FIXTURE: &str = "tests/fixtures/send_guard_ironwood_payments.json";

struct Row {
    address: String,
    network: NetworkType,
    payment_pool: String,
    reason: String,
    source: String,
}

fn rows() -> Vec<Row> {
    let text = std::fs::read_to_string(FIXTURE).expect("fixture");
    let all: Vec<Vec<serde_json::Value>> = serde_json::from_str(&text).expect("JSON rows");
    // The first rows are one string each: the source, the license notice and the column names.
    assert_eq!(
        all[2][0].as_str(),
        Some("address, network, height, funding_pool, payment_pool, reason, source")
    );
    let rows: Vec<Row> = all
        .iter()
        .skip(3)
        .map(|r| {
            let s = |i: usize| r[i].as_str().expect("a string column").to_string();
            assert_eq!(s(3), "ironwood", "only Ironwood-funded rows are kept");
            Row {
                address: s(0),
                network: match s(1).as_str() {
                    "main" => NetworkType::Main,
                    "test" => NetworkType::Test,
                    other => panic!("network {other}"),
                },
                payment_pool: s(4),
                reason: s(5),
                source: s(6),
            }
        })
        .collect();
    // Here, so that every test fails on a cut-down table instead of passing with nothing to read.
    assert_eq!(rows.len(), 27, "the fixture's row count");
    rows
}

/// What the table's outcome means for a vault's verdict, where the two describe the same thing.
fn table_verdict(row: &Row) -> Verdict {
    match (row.payment_pool.as_str(), row.reason.as_str()) {
        // An Orchard receiver: from NU6.3 the payment lands in Ironwood (ZIP 326).
        ("ironwood", "ok") => Verdict::Shielded,
        // A transparent receiver is the only one the payment can use: a public payment.
        ("legacy_transparent", "ok") => Verdict::Transparent,
        // A Sapling receiver after NU8 can be paid only from Sapling funds (ZIP 219).
        ("none", "sapling_needs_sapling_funds") => Verdict::Refused(Refusal::SaplingOnly),
        (pool, reason) => panic!("{}: no verdict for ({pool}, {reason})", row.address),
    }
}

/// Rows where the vault's verdict differs from the table on purpose:
/// (address, the table's (payment_pool, reason), the vault's verdict, why they differ).
type Difference = (
    &'static str,
    (&'static str, &'static str),
    Verdict,
    &'static str,
);
const EXPECTED_DIFFERENCES: &[Difference] = &[
    (
        "tex10wur2u9clts5dcpu2vc6qg93uzyj7cca2xm732",
        ("legacy_transparent", "tex_two_transactions"),
        Verdict::Refused(Refusal::Tex),
        "a TEX address (ZIP 320): the table counts it payable, landing in the transparent pool in two \
         transactions, but a vault has no transparent inputs and refuses it, as verdict.rs pins",
    ),
    (
        "tu1pdfndpydh8ld7a4jvaezadqzuwp9ggculldx35d5acr6anp2jh9yd8v9e5hqweswa7mmzv5jllz55mx5gshj42wq",
        ("pq_transparent", "ok"),
        Verdict::Refused(Refusal::NoOrchardReceiver),
        "a post-quantum transparent receiver only: payable from Ironwood after NU8 (ZIP 273, ZIP 280), \
         but a vault pays only an Orchard receiver, as verdict.rs pins for a receiver item alone",
    ),
];

#[test]
fn every_row_agrees_or_differs_on_purpose() {
    let rows = rows();
    let mut unexpected = Vec::new();
    let mut differed = Vec::new();
    for row in &rows {
        let got = verdict(&row.address, row.network);
        let listed = EXPECTED_DIFFERENCES
            .iter()
            .find(|(a, _, _, _)| *a == row.address);
        match listed {
            Some((_, table, want, _)) => {
                // The table's side first: if a refresh changes it, the reason written above is stale.
                assert_eq!(
                    (row.payment_pool.as_str(), row.reason.as_str()),
                    *table,
                    "{} ({}): the table's outcome for a listed row",
                    row.address,
                    row.source
                );
                assert_eq!(got, *want, "{} ({})", row.address, row.source);
                differed.push(row.address.as_str());
            }
            None if row.payment_pool == "pq_transparent" || got != table_verdict(row) => {
                unexpected.push(format!(
                    "{} ({}): table ({}, {}), verdict {:?}",
                    row.address, row.source, row.payment_pool, row.reason, got
                ));
            }
            None => {}
        }
    }
    assert!(
        unexpected.is_empty(),
        "rows that differ and are not listed:\n{}",
        unexpected.join("\n")
    );
    // A listed difference that no row has any more is stale.
    for (a, _, _, _) in EXPECTED_DIFFERENCES {
        assert!(differed.contains(a), "{a} is listed but not in the fixture");
    }
}

#[test]
fn every_address_read_on_the_other_network_is_wrong_network() {
    for row in rows() {
        let other = match row.network {
            NetworkType::Main => NetworkType::Test,
            _ => NetworkType::Main,
        };
        assert_eq!(
            verdict(&row.address, other),
            Verdict::Refused(Refusal::WrongNetwork),
            "{} ({})",
            row.address,
            row.source
        );
    }
}
