//! ZIP 312 at zcash/zips PR #895, head 1aabd3c1: the rationale under the nonce rule, computed.
//! Reusing one nonce pair across signature shares reveals the signing key share.

use std::collections::BTreeMap;

use rand::rngs::OsRng;
use reddsa::frost::redpallas as frost;
use reddsa::frost::redpallas::{
    Ciphersuite, Field, Group, PallasBlake2b512, PallasGroup, PallasScalarField,
};

type S = <PallasScalarField as Field>::Scalar;
type P = <PallasGroup as Group>::Element;

fn b32(v: &[u8]) -> [u8; 32] {
    v.try_into().unwrap()
}

/// Two key packages of a 2-of-3 group and its public key package. A dealer only to get keys
/// quickly; what these tests check is the share function and the binding factor, not key
/// generation.
fn keys_2_of_3() -> (Vec<frost::keys::KeyPackage>, frost::keys::PublicKeyPackage) {
    let (shares, pk) =
        frost::keys::generate_with_dealer(3, 2, frost::keys::IdentifierList::Default, OsRng)
            .unwrap();
    let kps = shares
        .values()
        .map(|s| frost::keys::KeyPackage::try_from(s.clone()).unwrap())
        .collect();
    (kps, pk)
}

fn scalar(b: &[u8]) -> S {
    <PallasScalarField as Field>::deserialize(&b32(b)).unwrap()
}

fn ser_el(p: &P) -> [u8; 32] {
    PallasGroup::serialize(p).unwrap()
}

/// RFC 9591 4.4 binding factors, written out here (not frost-core's code): prefix =
/// SerializeElement(group key) || H4(msg) || H5(encode_group_commitment_list), then H1(prefix ||
/// SerializeScalar(id)). `vk` is the RANDOMIZED group key, as Rerandomized-FROST.sign passes it.
fn binding_factors(vk: &P, msg: &[u8], comms: &[(S, P, P)]) -> Vec<S> {
    let mut enc = Vec::new();
    for (id, d, e) in comms {
        enc.extend_from_slice(&<PallasScalarField as Field>::serialize(id));
        enc.extend_from_slice(&ser_el(d));
        enc.extend_from_slice(&ser_el(e));
    }
    let mut prefix = ser_el(vk).to_vec();
    prefix.extend_from_slice(PallasBlake2b512::H4(msg).as_ref());
    prefix.extend_from_slice(PallasBlake2b512::H5(&enc).as_ref());
    comms
        .iter()
        .map(|(id, _, _)| {
            let mut x = prefix.clone();
            x.extend_from_slice(&<PallasScalarField as Field>::serialize(id));
            PallasBlake2b512::H1(&x)
        })
        .collect()
}

/// The Rationale under the nonce MUST NOT: "Each signature share made with the same pair of nonces
/// is therefore one more linear equation in the two nonces and the participant's signing key
/// share, and enough of these equations reveal the signing key share." Three sessions of ONE
/// transaction (same message, same commitment list, three randomizers) that reuse one nonce pair:
/// solve the 3x3 system and get the share back. The share function is the one Konclave signs with
/// (frost_rerandomized::sign with an explicit randomizer); the reuse is forced here by cloning the
/// nonces.
#[test]
#[allow(deprecated)]
fn s5_three_reuses_of_one_nonce_pair_across_randomizers_reveal_the_share() {
    let (kps, pk) = keys_2_of_3();
    let (k1, k2) = (&kps[0], &kps[1]);
    let msg = b"zip312 check: one transaction, three spends";
    let (n1, c1) = frost::round1::commit(k1.signing_share(), &mut OsRng);
    let (_n2, c2) = frost::round1::commit(k2.signing_share(), &mut OsRng);
    let mut cm = BTreeMap::new();
    cm.insert(*k1.identifier(), c1);
    cm.insert(*k2.identifier(), c2);
    let sp = frost::SigningPackage::new(cm.clone(), msg);

    let el = |c: &frost::round1::NonceCommitment| {
        PallasGroup::deserialize(&b32(&c.serialize().unwrap())).unwrap()
    };
    let comms: Vec<(S, P, P)> = cm
        .iter()
        .map(|(id, c)| (scalar(&id.serialize()), el(c.hiding()), el(c.binding())))
        .collect();
    let (x1, x2) = (comms[0].0, comms[1].0);
    // Lagrange coefficient of seat 1 in the set {1, 2}, at 0.
    let lambda = x2 * <PallasScalarField as Field>::invert(&(x2 - x1)).unwrap();

    let mut rows = Vec::new();
    for j in 0..3u8 {
        let mut a = [0u8; 32];
        a[0] = 7 + j; // small, distinct, valid randomizers
        let alpha = scalar(&a);
        let r = frost::rerandomized::Randomizer::deserialize(&a).unwrap();
        let z_bytes = frost_rerandomized::sign(&sp, &n1.clone(), k1, r)
            .unwrap()
            .serialize();
        let z = scalar(&z_bytes);
        let vk_rand = pk.verifying_key().to_element() + PallasGroup::generator() * alpha;
        let rho = binding_factors(&vk_rand, msg, &comms);
        // Cross-check the hand-written binding factor against frost-core's preimage.
        let pre = sp
            .binding_factor_preimages(&frost::VerifyingKey::new(vk_rand), &[])
            .unwrap();
        assert_eq!(PallasBlake2b512::H1(&pre[0].1), rho[0]);
        let big_r = comms[0].1 + comms[0].2 * rho[0] + comms[1].1 + comms[1].2 * rho[1];
        let mut pre_c = ser_el(&big_r).to_vec();
        pre_c.extend_from_slice(&ser_el(&vk_rand));
        pre_c.extend_from_slice(msg);
        let c = PallasBlake2b512::H2(&pre_c);
        // z = d + rho e + lambda c (sk_1 + alpha)  =>  z - lambda c alpha = d + rho e + (lambda c) sk_1
        rows.push((
            [<PallasScalarField as Field>::one(), rho[0], lambda * c],
            z - lambda * c * alpha,
        ));
    }
    // Gaussian elimination over the scalar field.
    let inv = |s: &S| <PallasScalarField as Field>::invert(s).unwrap();
    let mut m: Vec<([S; 3], S)> = rows;
    for col in 0..3 {
        let p = (col..3)
            .find(|&r| m[r].0[col] != <PallasScalarField as Field>::zero())
            .unwrap();
        m.swap(col, p);
        let f = inv(&m[col].0[col]);
        for x in m[col].0.iter_mut() {
            *x *= f;
        }
        m[col].1 *= f;
        for r in 0..3 {
            if r != col {
                let g = m[r].0[col];
                for k in 0..3 {
                    let v = m[col].0[k];
                    m[r].0[k] -= g * v;
                }
                let v = m[col].1;
                m[r].1 -= g * v;
            }
        }
    }
    let recovered = m[2].1;
    assert_eq!(
        recovered,
        k1.signing_share().to_scalar(),
        "three shares on one nonce pair reveal the signing key share"
    );
}

// ---- red check: the binding factor cross-check above can fail ----

/// The binding factor takes the RANDOMIZED group key: with the plain group key the hand-written
/// value no longer matches frost-core's, so sessions that differ only in alpha have different rho.
#[test]
fn r5_binding_factor_differs_without_the_randomized_key() {
    let (kps, pk) = keys_2_of_3();
    let (k1, k2) = (&kps[0], &kps[1]);
    let msg = b"zip312 check: red rho";
    let (_n1, c1) = frost::round1::commit(k1.signing_share(), &mut OsRng);
    let (_n2, c2) = frost::round1::commit(k2.signing_share(), &mut OsRng);
    let mut cm = BTreeMap::new();
    cm.insert(*k1.identifier(), c1);
    cm.insert(*k2.identifier(), c2);
    let sp = frost::SigningPackage::new(cm.clone(), msg);
    let el = |c: &frost::round1::NonceCommitment| {
        PallasGroup::deserialize(&b32(&c.serialize().unwrap())).unwrap()
    };
    let comms: Vec<(S, P, P)> = cm
        .iter()
        .map(|(id, c)| (scalar(&id.serialize()), el(c.hiding()), el(c.binding())))
        .collect();
    let mut a = [0u8; 32];
    a[0] = 9;
    let vk_rand = pk.verifying_key().to_element() + PallasGroup::generator() * scalar(&a);
    let pre = sp
        .binding_factor_preimages(&frost::VerifyingKey::new(vk_rand), &[])
        .unwrap();
    let plain = binding_factors(&pk.verifying_key().to_element(), msg, &comms);
    assert_ne!(PallasBlake2b512::H1(&pre[0].1), plain[0]);
    let mut a2 = [0u8; 32];
    a2[0] = 10;
    let vk_rand2 = pk.verifying_key().to_element() + PallasGroup::generator() * scalar(&a2);
    assert_ne!(
        binding_factors(&vk_rand, msg, &comms)[0],
        binding_factors(&vk_rand2, msg, &comms)[0]
    );
}
