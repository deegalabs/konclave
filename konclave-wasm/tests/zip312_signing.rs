//! Checks of Konclave's signing path against ZIP 312 at zcash/zips PR #895, head 1aabd3c1.
//! They do not cover every normative statement of the ZIP.

use std::collections::BTreeMap;

use konclave_wasm::ceremony;
use konclave_wasm::dkg::{identifier_bytes, part1_wire, part2_wire, part3_wire, WireItem};
use orchard::primitives::redpallas::{self as orp, SpendAuth};
use reddsa::frost::redpallas as frost;
use reddsa::frost::redpallas::{Group, PallasGroup};

const ALPHA_A: &str = "b2ad61e8bf0de877dd01c52356526adf39b036ffed2e0217ece19407e1717624";
const ALPHA_B: &str = "557c4ff828ed56eb33e8ba7f508a43915338ccf3ad71d1ecedc98e6e861bfc0f";

/// A 3-party, 2-of-3 DKG over the product's wire functions. Returns the key packages and the
/// public key package every device ends with.
fn dkg_2_of_3() -> (Vec<frost::keys::KeyPackage>, frost::keys::PublicKeyPackage) {
    let (n, t) = (3u16, 2u16);
    let ids: Vec<Vec<u8>> = (1..=n).map(|i| identifier_bytes(i).unwrap()).collect();
    let mut r1_secrets = Vec::new();
    let mut r1_wire: Vec<WireItem> = Vec::new();
    for id in &ids {
        let (s, p) = part1_wire(id, n, t).unwrap();
        r1_secrets.push(s);
        r1_wire.push((id.clone(), p));
    }
    let mut r2_secrets = Vec::new();
    let mut inbox: BTreeMap<Vec<u8>, Vec<WireItem>> = BTreeMap::new();
    for id in &ids {
        let others: Vec<WireItem> = r1_wire.iter().filter(|(o, _)| o != id).cloned().collect();
        let (s2, out) = part2_wire(r1_secrets.remove(0), &others).unwrap();
        r2_secrets.push(s2);
        for (to, pkg) in out {
            inbox.entry(to).or_default().push((id.clone(), pkg));
        }
    }
    let mut kps = Vec::new();
    let mut pk = None;
    for (i, id) in ids.iter().enumerate() {
        let others: Vec<WireItem> = r1_wire.iter().filter(|(o, _)| o != id).cloned().collect();
        let (kp, pkb) = part3_wire(&r2_secrets[i], &others, &inbox[id]).unwrap();
        kps.push(frost::keys::KeyPackage::deserialize(&kp).unwrap());
        let p = frost::keys::PublicKeyPackage::deserialize(&pkb).unwrap();
        if let Some(prev) = &pk {
            assert_eq!(
                prev, &p,
                "every device ends with the same public key package"
            );
        }
        pk = Some(p);
    }
    (kps, pk.unwrap())
}

/// One signing session over the product's functions (round 1, package, round 2 with an explicit
/// alpha, per-share check, aggregate). Returns (commitments as sent, package, shares, signature).
#[allow(clippy::type_complexity)]
fn session(
    kps: &[frost::keys::KeyPackage],
    pk: &frost::keys::PublicKeyPackage,
    alpha: &[u8],
    msg: &[u8],
) -> (
    Vec<(Vec<u8>, Vec<u8>)>,
    Vec<u8>,
    Vec<(Vec<u8>, Vec<u8>)>,
    Vec<u8>,
) {
    let group_vk = *pk.verifying_key();
    let signers: Vec<&frost::keys::KeyPackage> = kps.iter().take(2).collect();
    let mut nonces = Vec::new();
    let mut commits = Vec::new();
    for kp in &signers {
        let (n, c) = ceremony::participant_round1(kp);
        nonces.push(n);
        commits.push((kp.identifier().serialize(), c));
    }
    let sp = ceremony::coordinator_signing_package(&commits, msg).unwrap();
    let mut shares = Vec::new();
    for (kp, n) in signers.iter().zip(nonces.iter_mut()) {
        let share = ceremony::participant_round2_with_randomizer(&sp, n, kp, alpha, msg).unwrap();
        ceremony::check_share_with_randomizer(
            &sp,
            &group_vk,
            alpha,
            &kp.identifier().serialize(),
            &share,
            pk,
        )
        .unwrap();
        shares.push((kp.identifier().serialize(), share));
    }
    let sig = ceremony::coordinator_aggregate_with_randomizer(&sp, &group_vk, alpha, &shares, pk)
        .unwrap();
    (commits, sp, shares, sig)
}

fn b32(v: &[u8]) -> [u8; 32] {
    v.try_into().unwrap()
}

/// ZIP 312 Key Generation (L192-197): "The DKG MUST be run over the same group and base point as
/// the FROST ciphersuite that will use its output ... Otherwise the group public key that the DKG
/// outputs is not [ask] G for the shared ask, and is not a valid ak for the key shares." The DKG
/// key is a valid Orchard `ak`, the FROST randomizer point is orchard's [alpha] G^Orchard, and the
/// aggregated signature verifies under orchard's RedPallas verifier at rk = ak + [alpha] G^Orchard.
/// The base point comparison checks one constant two libraries share; the derivation of G^Orchard
/// from the protocol spec's group hash is in konclave-seal's zip312_basepoint test.
#[test]
fn s1_dkg_key_is_an_orchard_ak_and_the_signature_verifies_under_orchards_rk() {
    for _ in 0..8 {
        let (kps, pk) = dkg_2_of_3();
        let ak = b32(&pk.verifying_key().serialize().unwrap());
        assert!(
            orchard::keys::SpendValidatingKey::from_bytes(&ak).is_some(),
            "the DKG output is a valid Orchard ak (non-identity, y-tilde = 0)"
        );
        assert_eq!(ak[31] & 0x80, 0, "y-tilde bit is 0");
        let msg = b"zip312 check: a sighash stands here";
        for alpha_hex in [ALPHA_A, ALPHA_B] {
            let alpha = hex::decode(alpha_hex).unwrap();
            let (_, _, _, sig) = session(&kps, &pk, &alpha, msg);

            // [alpha] G as FROST computes it, and as orchard computes it from its own base point.
            let r = frost::rerandomized::Randomizer::deserialize(&alpha).unwrap();
            let params =
                frost::rerandomized::RandomizedParams::from_randomizer(pk.verifying_key(), r);
            let frost_alpha_g = PallasGroup::serialize(params.randomizer_element()).unwrap();
            let orchard_alpha_g: [u8; 32] = (&orp::VerificationKey::from(
                &orp::SigningKey::<SpendAuth>::try_from(b32(&alpha)).unwrap(),
            ))
                .into();
            assert_eq!(
                frost_alpha_g, orchard_alpha_g,
                "same base point: [alpha]G agrees"
            );

            let rk = b32(&params.randomized_verifying_key().serialize().unwrap());
            let vk = orp::VerificationKey::<SpendAuth>::try_from(rk).unwrap();
            let sig_arr: [u8; 64] = sig.as_slice().try_into().unwrap();
            assert!(
                vk.verify(msg, &orp::Signature::<SpendAuth>::from(sig_arr))
                    .is_ok(),
                "orchard's RedPallas verifier accepts the FROST signature at rk"
            );
        }
    }
}

/// Pallas DeserializeElement: "validates that the resulting element is not the group identity
/// element, returning an error if the check fails". repr_P of the identity is 32 zero bytes.
#[test]
fn s2_deserialize_element_refuses_the_identity() {
    let zero = [0u8; 32];
    assert!(frost::VerifyingKey::deserialize(&zero).is_err());
    assert!(frost::keys::VerifyingShare::deserialize(&zero).is_err());
    assert!(frost::round1::NonceCommitment::deserialize(&zero).is_err());
    assert!(PallasGroup::deserialize(&zero).is_err());
    assert!(orchard::keys::SpendValidatingKey::from_bytes(&zero).is_none());
}

/// "the FROST identifier of participant i ... is the Scalar with value i" (stated for COCKTAIL-DKG).
/// Konclave's seat i maps to the identifier whose encoding is i, little-endian, 32 bytes.
#[test]
fn s3_seat_i_is_the_scalar_i() {
    for i in 1u16..=32 {
        let mut want = [0u8; 32];
        want[..2].copy_from_slice(&i.to_le_bytes());
        assert_eq!(identifier_bytes(i).unwrap(), want.to_vec(), "seat {i}");
    }
}

/// Several spends (L415-416): "Each spend MUST use its own signing session, with its own nonces,
/// commitments, randomizer_seed and randomizer". Two spends of one transaction (same sighash, two
/// alphas), one session after the other with a fresh round 1 each, as this file's session helper
/// runs them over the device's functions. There is no randomizer_seed.
#[test]
fn s4_two_spends_two_sessions_a_share_does_not_cross() {
    let (kps, pk) = dkg_2_of_3();
    let group_vk = *pk.verifying_key();
    let msg = b"zip312 check: one sighash for both spends";
    let a = hex::decode(ALPHA_A).unwrap();
    let b = hex::decode(ALPHA_B).unwrap();
    let (c1, sp1, sh1, sig1) = session(&kps, &pk, &a, msg);
    let (c2, sp2, _sh2, sig2) = session(&kps, &pk, &b, msg);
    for (x, y) in c1.iter().zip(c2.iter()) {
        assert_eq!(x.0, y.0);
        assert_ne!(
            x.1, y.1,
            "fresh commitments (so fresh nonces) for the second spend"
        );
    }
    assert!(ceremony::verify_with_randomizer(&group_vk, &a, msg, &sig1).unwrap());
    assert!(ceremony::verify_with_randomizer(&group_vk, &b, msg, &sig2).unwrap());
    assert!(!ceremony::verify_with_randomizer(&group_vk, &b, msg, &sig1).unwrap());
    assert!(!ceremony::verify_with_randomizer(&group_vk, &a, msg, &sig2).unwrap());
    let (id, share) = &sh1[0];
    // Spend 1's share offered in spend 2's session (its package, its alpha) does not verify,
    // nor under spend 1's package with spend 2's alpha.
    assert!(ceremony::check_share_with_randomizer(&sp2, &group_vk, &b, id, share, &pk).is_err());
    assert!(ceremony::check_share_with_randomizer(&sp1, &group_vk, &b, id, share, &pk).is_err());
    assert!(ceremony::check_share_with_randomizer(&sp1, &group_vk, &a, id, share, &pk).is_ok());
}

/// ZIP 374 Signer (L1647-1648): "Having produced a signature, the Signer MUST update
/// `Global.tx_modifiable`". Konclave's inject closure ignores the flag argument, so the device does
/// not clear Shielded Modifiable itself. On this vector the IO Finalizer already cleared it, and it
/// stays cleared. A PCZT that arrived with the flag set would leave the device with it still set
/// (https://github.com/deegalabs/konclave/issues/1251).
#[test]
fn s6_shielded_modifiable_comes_cleared_from_the_io_finalizer_and_inject_does_not_touch_it() {
    let proven = include_bytes!("vectors/ironwood_single_spend.proven.pczt");
    let sig0: [u8; 64] = include_bytes!("vectors/ironwood_single_spend.sig0.raw").to_owned();
    let p = pczt::Pczt::parse(proven).unwrap();
    let before = p.global().shielded_modifiable();
    let sighash = konclave_wasm::pczt_bridge::shielded_sighash(&p).unwrap();
    let out = konclave_wasm::pczt_bridge::inject_sigs(proven, sighash, &[(0, sig0)]).unwrap();
    let after = pczt::Pczt::parse(&out)
        .unwrap()
        .global()
        .shielded_modifiable();
    assert!(
        !before,
        "the IO Finalizer already cleared Shielded Modifiable on this vector"
    );
    assert!(!after);
}

// ---- red checks: the assertions above can fail ----

/// The orchard verifier is not vacuous: the same signature at rk for the OTHER randomizer fails.
#[test]
fn r1_orchard_verifier_rejects_the_signature_under_another_rk() {
    let (kps, pk) = dkg_2_of_3();
    let msg = b"zip312 check: red";
    let a = hex::decode(ALPHA_A).unwrap();
    let b = hex::decode(ALPHA_B).unwrap();
    let (_, _, _, sig) = session(&kps, &pk, &a, msg);
    let rb = frost::rerandomized::Randomizer::deserialize(&b).unwrap();
    let params_b = frost::rerandomized::RandomizedParams::from_randomizer(pk.verifying_key(), rb);
    let rk_b = b32(&params_b.randomized_verifying_key().serialize().unwrap());
    let vk = orp::VerificationKey::<SpendAuth>::try_from(rk_b).unwrap();
    let sig_arr: [u8; 64] = sig.as_slice().try_into().unwrap();
    assert!(vk
        .verify(msg, &orp::Signature::<SpendAuth>::from(sig_arr))
        .is_err());
    // and the un-randomized group key does not verify it either
    let ak = b32(&pk.verifying_key().serialize().unwrap());
    let vk0 = orp::VerificationKey::<SpendAuth>::try_from(ak).unwrap();
    assert!(vk0
        .verify(msg, &orp::Signature::<SpendAuth>::from(sig_arr))
        .is_err());
}
