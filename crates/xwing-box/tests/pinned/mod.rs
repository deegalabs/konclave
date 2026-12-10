//! The one list of vector hashes (`vectors/SHA256SUMS`, `sha256sum` format), read by every
//! verifier: these tests, the wasm32 run under vitest and the second reader.

use sha2::{Digest, Sha256};

const SUMS: &str = include_str!("../vectors/SHA256SUMS");

/// Panics unless `bytes` hash to the line SHA256SUMS holds for `name`.
pub fn check(name: &str, bytes: &[u8]) {
    let want = SUMS
        .lines()
        .find_map(|l| l.split_once("  ").filter(|(_, n)| *n == name))
        .map(|(h, _)| h)
        .unwrap_or_else(|| panic!("{name} is not in SHA256SUMS"));
    assert_eq!(hex::encode(Sha256::digest(bytes)), want, "{name}: hash");
}

/// The names SHA256SUMS lists.
#[allow(dead_code)]
pub fn names() -> Vec<&'static str> {
    SUMS.lines()
        .filter_map(|l| l.split_once("  ").map(|(_, n)| n))
        .collect()
}
