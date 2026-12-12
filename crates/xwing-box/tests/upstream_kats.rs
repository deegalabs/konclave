//! The upstream X-Wing known-answer vectors, as committed files pinned by hash.
//!
//! `xwing-draft06.json` is `spec/test-vectors.json` at tag `draft-connolly-cfrg-xwing-kem-06` of
//! github.com/dconnolly/draft-connolly-cfrg-xwing-kem (what x-wing 0.1.1 implements), and
//! `xwing-draft11.json` the same file at tag `-11`. The two are byte-identical, which is the
//! evidence that draft 11 did not change the wire; the test keeps both so a future draft that
//! regenerates them shows up as a hash change here.
//!
//! Each vector is checked through this crate's own surface: the refusing decapsulation key and
//! `check_recipient_key`, not x-wing's accepting defaults.

use core::convert::Infallible;
use rand_core::{utils, TryCryptoRng, TryRng};
use serde::Deserialize;
use x_wing::{Ciphertext, Encapsulate, KeyExport, TryDecapsulate};
use xwing_box::{check_recipient_key, DecapsulationKey, CIPHERTEXT_SIZE, RECIPIENT_KEY_SIZE};

mod pinned;

const DRAFT06: &str = include_str!("vectors/xwing-draft06.json");
const DRAFT11: &str = include_str!("vectors/xwing-draft11.json");

#[derive(Deserialize)]
struct Vector {
    #[serde(with = "hex")]
    seed: Vec<u8>,
    #[serde(with = "hex")]
    eseed: Vec<u8>,
    #[serde(with = "hex")]
    ss: Vec<u8>,
    #[serde(with = "hex")]
    sk: Vec<u8>,
    #[serde(with = "hex")]
    pk: Vec<u8>,
    #[serde(with = "hex")]
    ct: Vec<u8>,
}

/// Hands out the vector's bytes in order, as the draft's derandomized functions consume them.
struct Fixed(Vec<u8>);

impl TryRng for Fixed {
    type Error = Infallible;
    fn try_next_u32(&mut self) -> Result<u32, Infallible> {
        utils::next_word_via_fill(self)
    }
    fn try_next_u64(&mut self) -> Result<u64, Infallible> {
        utils::next_word_via_fill(self)
    }
    fn try_fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), Infallible> {
        assert!(self.0.len() >= dest.len(), "vector randomness exhausted");
        dest.copy_from_slice(&self.0[..dest.len()]);
        self.0.drain(..dest.len());
        Ok(())
    }
}
impl TryCryptoRng for Fixed {}

fn run(file: &str) -> usize {
    let vectors: Vec<Vector> = serde_json::from_str(file).expect("vector file parses");
    for (i, v) in vectors.iter().enumerate() {
        // The draft's secret key is the 32-byte seed itself.
        assert_eq!(v.sk, v.seed, "vector {i}: sk is the seed");
        let sk: [u8; 32] = v.sk.as_slice().try_into().unwrap();
        let dk = DecapsulationKey::from(sk);

        assert_eq!(v.pk.len(), RECIPIENT_KEY_SIZE);
        let ek = check_recipient_key(&v.pk).unwrap_or_else(|e| panic!("vector {i}: {e:?}"));
        assert_eq!(
            &*x_wing::Decapsulator::encapsulation_key(&dk).to_bytes(),
            v.pk.as_slice(),
            "vector {i}: public key from the seed"
        );

        assert_eq!(v.eseed.len(), 64);
        let (ct, ss) = ek.encapsulate_with_rng(&mut Fixed(v.eseed.clone()));
        assert_eq!(ct.len(), CIPHERTEXT_SIZE);
        assert_eq!(&*ct, v.ct.as_slice(), "vector {i}: ciphertext");
        assert_eq!(
            ss.as_slice(),
            v.ss.as_slice(),
            "vector {i}: shared key (encapsulate)"
        );

        let ct = Ciphertext::try_from(v.ct.as_slice()).unwrap();
        let ss = dk.try_decapsulate(&ct).expect("an honest ciphertext opens");
        assert_eq!(
            ss.as_slice(),
            v.ss.as_slice(),
            "vector {i}: shared key (decapsulate)"
        );
    }
    vectors.len()
}

#[test]
fn vector_files_are_the_pinned_upstream_files() {
    pinned::check("xwing-draft06.json", DRAFT06.as_bytes());
    pinned::check("xwing-draft11.json", DRAFT11.as_bytes());
    // Draft 11 changed no byte of the vectors.
    assert_eq!(DRAFT06, DRAFT11);
}

/// Every file in `vectors/` is on the list, and the list names no file that is not there.
#[test]
fn sha256sums_lists_every_vector_file() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/vectors");
    let mut on_disk: Vec<String> = std::fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .filter(|n| n != "SHA256SUMS")
        .collect();
    on_disk.sort();
    let mut listed: Vec<String> = pinned::names().into_iter().map(String::from).collect();
    listed.sort();
    assert_eq!(on_disk, listed);
}

#[test]
fn draft06_vectors_pass() {
    assert_eq!(run(DRAFT06), 3);
}

#[test]
fn draft11_vectors_pass() {
    assert_eq!(run(DRAFT11), 3);
}
