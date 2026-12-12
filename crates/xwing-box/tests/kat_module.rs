//! The `kat` module, which the wasm32 run calls, against the same upstream files natively. If this
//! passes and the vitest run over the built module fails, the difference is the target, not the code.

use serde::Deserialize;
use xwing_box::kat;

#[derive(Deserialize)]
struct XVector {
    #[serde(with = "hex")]
    seed: Vec<u8>,
    #[serde(with = "hex")]
    eseed: Vec<u8>,
    #[serde(with = "hex")]
    ss: Vec<u8>,
    #[serde(with = "hex")]
    pk: Vec<u8>,
    #[serde(with = "hex")]
    ct: Vec<u8>,
}

#[test]
fn xwing_vectors_through_the_kat_module() {
    for file in [
        include_str!("vectors/xwing-draft06.json"),
        include_str!("vectors/xwing-draft11.json"),
    ] {
        let vs: Vec<XVector> = serde_json::from_str(file).unwrap();
        assert_eq!(vs.len(), 3);
        for v in vs {
            let seed: [u8; 32] = v.seed.as_slice().try_into().unwrap();
            assert_eq!(kat::xwing_public_key(seed).as_slice(), v.pk.as_slice());
            let (ct, ss) =
                kat::xwing_encapsulate(&v.pk, v.eseed.as_slice().try_into().unwrap()).unwrap();
            assert_eq!(ct.as_slice(), v.ct.as_slice());
            assert_eq!(ss.as_slice(), v.ss.as_slice());
            assert_eq!(
                kat::xwing_decapsulate(seed, &v.ct).unwrap().as_slice(),
                v.ss.as_slice()
            );
        }
    }
}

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
    let f: File = serde_json::from_str(file).unwrap();
    f.groups
        .into_iter()
        .filter(|g| g.parameter_set == "ML-KEM-768")
        .collect()
}

#[test]
fn ml_kem_vectors_through_the_kat_module() {
    let mut n = 0;
    for g in groups_768(include_str!("vectors/acvp-ml-kem-keygen.json")) {
        for t in g.tests {
            let (ek, dk) = kat::ml_kem_768_keygen(
                t.d.as_slice().try_into().unwrap(),
                t.z.as_slice().try_into().unwrap(),
            );
            assert_eq!(
                (ek.as_slice(), dk.as_slice()),
                (t.ek.as_slice(), t.dk.as_slice())
            );
            n += 1;
        }
    }
    for g in groups_768(include_str!("vectors/acvp-ml-kem-encapdecap.json")) {
        for t in g.tests {
            if g.function.as_deref() == Some("encapsulation") {
                let (c, k) =
                    kat::ml_kem_768_encapsulate(&t.ek, t.m.as_slice().try_into().unwrap()).unwrap();
                assert_eq!(
                    (c.as_slice(), k.as_slice()),
                    (t.c.as_slice(), t.k.as_slice())
                );
                assert_eq!(
                    kat::ml_kem_768_decapsulate(&t.dk, &c).unwrap().as_slice(),
                    t.k.as_slice()
                );
            } else {
                assert_eq!(
                    kat::ml_kem_768_decapsulate(&g.dk, &t.c).unwrap().as_slice(),
                    t.k.as_slice()
                );
            }
            n += 1;
        }
    }
    assert_eq!(n, 25 + 25 + 10);
}

#[test]
fn small_order_refused_through_the_kat_module() {
    let v: Vec<XVector> = serde_json::from_str(include_str!("vectors/xwing-draft06.json")).unwrap();
    let mut pk = v[0].pk.clone();
    pk[1184..].copy_from_slice(&[0u8; 32]);
    assert_eq!(
        kat::xwing_encapsulate(&pk, &[7u8; 64]),
        Err(xwing_box::KeyError::SmallOrderX25519)
    );
    let mut ct = v[0].ct.clone();
    ct[1088..].copy_from_slice(&[0u8; 32]);
    assert_eq!(
        kat::xwing_decapsulate(v[0].seed.as_slice().try_into().unwrap(), &ct),
        None
    );
}
