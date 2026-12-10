//! The upstream ML-KEM-768 known-answer vectors: NIST ACVP, FIPS 203 "internal projection" files,
//! taken unchanged from github.com/usnistgov/ACVP-Server at commit
//! 65370b861b96efd30dfe0daae607bde26a78a5c8 (the commit ml-kem 0.3.4's own tests cite):
//! `gen-val/json-files/ML-KEM-keyGen-FIPS203/internalProjection.json` and
//! `gen-val/json-files/ML-KEM-encapDecap-FIPS203/internalProjection.json`.
//!
//! Only the ML-KEM-768 groups are run (the parameter set X-Wing uses); the files are kept whole so
//! their hash is the upstream file's hash.

use ml_kem::kem::{Decapsulate, KeyExport};
use ml_kem::{ml_kem_768, Seed, B32};
use serde::Deserialize;
use sha2::{Digest, Sha256};

const KEYGEN: &str = include_str!("vectors/acvp-ml-kem-keygen.json");
const ENCAPDECAP: &str = include_str!("vectors/acvp-ml-kem-encapdecap.json");
const KEYGEN_SHA256: &str = "0fdca41ed30f49c828af80c73a6424ece3accc1e3430ae14492363aaadeb0e48";
const ENCAPDECAP_SHA256: &str = "4b5afd6c7075b1ffebc099a70dcf907b189daadd42921223127732e3ec83c333";

#[derive(Deserialize)]
struct File {
    #[serde(rename = "testGroups")]
    groups: Vec<Group>,
}

#[derive(Deserialize)]
struct Group {
    #[serde(rename = "parameterSet")]
    parameter_set: String,
    function: Option<String>,
    #[serde(default, with = "hex")]
    dk: Vec<u8>,
    tests: Vec<Case>,
}

#[derive(Deserialize)]
struct Case {
    #[serde(rename = "tcId")]
    id: u32,
    #[serde(default, with = "hex")]
    d: Vec<u8>,
    #[serde(default, with = "hex")]
    z: Vec<u8>,
    #[serde(default, with = "hex")]
    ek: Vec<u8>,
    #[serde(default, with = "hex")]
    dk: Vec<u8>,
    #[serde(default, with = "hex")]
    m: Vec<u8>,
    #[serde(default, with = "hex")]
    c: Vec<u8>,
    #[serde(default, with = "hex")]
    k: Vec<u8>,
}

fn groups_768(file: &str) -> Vec<Group> {
    let f: File = serde_json::from_str(file).expect("ACVP file parses");
    f.groups
        .into_iter()
        .filter(|g| g.parameter_set == "ML-KEM-768")
        .collect()
}

#[allow(deprecated)]
fn expanded(dk: &[u8]) -> ml_kem_768::DecapsulationKey {
    use ml_kem::ExpandedKeyEncoding;
    let arr = dk
        .try_into()
        .expect("an ML-KEM-768 expanded key is 2,400 bytes");
    ml_kem_768::DecapsulationKey::from_expanded_bytes(&arr).expect("the expanded key validates")
}

#[test]
fn vector_files_are_the_pinned_upstream_files() {
    assert_eq!(hex::encode(Sha256::digest(KEYGEN)), KEYGEN_SHA256);
    assert_eq!(hex::encode(Sha256::digest(ENCAPDECAP)), ENCAPDECAP_SHA256);
}

#[test]
#[allow(deprecated)]
fn keygen_768() {
    use ml_kem::ExpandedKeyEncoding;
    let groups = groups_768(KEYGEN);
    assert_eq!(groups.len(), 1);
    let mut n = 0;
    for t in &groups[0].tests {
        let mut seed = Seed::default();
        seed[..32].copy_from_slice(&t.d);
        seed[32..].copy_from_slice(&t.z);
        let dk = ml_kem_768::DecapsulationKey::from_seed(seed);
        assert_eq!(
            &*dk.encapsulation_key().to_bytes(),
            t.ek.as_slice(),
            "tc {}: ek",
            t.id
        );
        assert_eq!(&*dk.to_expanded_bytes(), t.dk.as_slice(), "tc {}: dk", t.id);
        n += 1;
    }
    assert_eq!(n, 25);
}

#[test]
fn encapsulation_and_decapsulation_768() {
    let groups = groups_768(ENCAPDECAP);
    let (mut enc, mut dec) = (0, 0);
    for g in &groups {
        match g.function.as_deref() {
            Some("encapsulation") => {
                for t in &g.tests {
                    let ek = ml_kem_768::EncapsulationKey::new(t.ek.as_slice().try_into().unwrap())
                        .unwrap_or_else(|_| panic!("tc {}: ek validates", t.id));
                    let m: B32 = t.m.as_slice().try_into().unwrap();
                    let (c, k) = ek.encapsulate_deterministic(&m);
                    assert_eq!(c.as_slice(), t.c.as_slice(), "tc {}: c", t.id);
                    assert_eq!(k.as_slice(), t.k.as_slice(), "tc {}: k", t.id);
                    let dk = expanded(&t.dk);
                    assert_eq!(dk.decapsulate(&c).as_slice(), t.k.as_slice(), "tc {}", t.id);
                    enc += 1;
                }
            }
            Some("decapsulation") => {
                // Validation cases: some ciphertexts are modified, and the expected key is then the
                // implicit-rejection key, which this checks too.
                let dk = expanded(&g.dk);
                for t in &g.tests {
                    let c = ml_kem_768::Ciphertext::try_from(t.c.as_slice()).unwrap();
                    assert_eq!(dk.decapsulate(&c).as_slice(), t.k.as_slice(), "tc {}", t.id);
                    dec += 1;
                }
            }
            other => panic!("unexpected function {other:?}"),
        }
    }
    assert_eq!((enc, dec), (25, 10));
}
