//! ZIP 312 checks (zcash/zips PR #895, head 1aabd3c1) that need the Pallas field from the release
//! orchard links.
#![cfg(feature = "zip2005")]
use blake2b_simd::Params;
use ff::{Field as _, FromUniformBytes, PrimeField};
use pasta_curves_orchard::arithmetic::{CurveAffine, CurveExt};
use pasta_curves_orchard::group::GroupEncoding;
use pasta_curves_orchard::pallas;
use reddsa::frost::redpallas as frost;
use reddsa::frost::redpallas::{Group, PallasGroup};

/// G^Orchard, defined by the protocol spec as GroupHash^P("z.cash:Orchard", "G"), is the generator
/// of the FROST(Pallas, BLAKE2b-512) group Konclave's DKG and signing use (reddsa 0.5.2), and is
/// orchard's own spend-authorization base point ([1] G from a RedPallas SpendAuth key of 1).
#[test]
fn b1_g_orchard_is_the_frost_generator_and_orchards_spend_auth_base() {
    let by_spec = pallas::Point::hash_to_curve("z.cash:Orchard")(b"G").to_bytes();
    let frost_g = PallasGroup::serialize(&PallasGroup::generator()).unwrap();
    let mut one = [0u8; 32];
    one[0] = 1;
    let orchard_g: [u8; 32] = (&orchard::primitives::redpallas::VerificationKey::from(
        &orchard::primitives::redpallas::SigningKey::<orchard::primitives::redpallas::SpendAuth>::try_from(one).unwrap(),
    ))
        .into();
    let h = |b: &[u8]| b.iter().map(|x| format!("{x:02x}")).collect::<String>();
    assert_eq!(
        by_spec, frost_g,
        "the FROST generator is GroupHash(z.cash:Orchard, G)"
    );
    assert_eq!(
        by_spec, orchard_g,
        "orchard's SpendAuth base point is the same"
    );
    assert!(h(&by_spec).starts_with("63c975b8") && h(&by_spec).ends_with("55b7"));
    // And it is not the Pallas generator (-1, 2) the COCKTAIL(Pallas) vectors use.
    let neg_one = -pallas::Base::ONE;
    let gen = pallas::Affine::from_xy(neg_one, pallas::Base::from(2)).unwrap();
    assert_ne!(gen.to_bytes(), by_spec);
}

/// randomizer_regenerate, written out from the ZIP: HR(randomizer_seed ||
/// encode_group_commitment_list(commitment_list)), HR = BLAKE2b-512("FROST_RedPallasA", m) read as
/// a little-endian integer mod r_P. Compared with what frost-rerandomized 3.0.0 regenerates, the
/// function behind Konclave's seed path (coordinator_randomizer_seed / participant_round2, used by
/// the demos only, not the money path).
#[test]
fn b2_seed_path_randomizer_is_the_zip_formula() {
    use rand::rngs::OsRng;
    // A dealer only to get two commitments quickly; its keys play no part in what this checks.
    let (shares, pubkeys) =
        frost::keys::generate_with_dealer(3, 2, frost::keys::IdentifierList::Default, OsRng)
            .unwrap();
    let mut cm = std::collections::BTreeMap::new();
    for (id, s) in shares.iter().take(2) {
        let kp = frost::keys::KeyPackage::try_from(s.clone()).unwrap();
        let (_n, c) = frost::round1::commit(kp.signing_share(), &mut OsRng);
        cm.insert(*id, c);
    }
    let (params, seed) = frost::rerandomized::RandomizedParams::new_from_commitments(
        pubkeys.verifying_key(),
        &cm,
        OsRng,
    )
    .unwrap();
    assert_eq!(seed.len(), 32, "Ns bytes");
    let mut enc = Vec::new();
    for (id, c) in &cm {
        enc.extend_from_slice(&id.serialize());
        enc.extend_from_slice(&c.hiding().serialize().unwrap());
        enc.extend_from_slice(&c.binding().serialize().unwrap());
    }
    let mut h = Params::new()
        .hash_length(64)
        .personal(b"FROST_RedPallasA")
        .to_state();
    h.update(&seed);
    h.update(&enc);
    let wide: [u8; 64] = *h.finalize().as_array();
    let mine = pallas::Scalar::from_uniform_bytes(&wide).to_repr();
    assert_eq!(params.randomizer().serialize(), mine.to_vec());
    // and the participant's regeneration from the seed gives the same randomizer
    let regen = frost::rerandomized::RandomizedParams::regenerate_from_seed_and_commitments(
        pubkeys.verifying_key(),
        &seed,
        &cm,
    )
    .unwrap();
    assert_eq!(regen.randomizer().serialize(), mine.to_vec());
    // red check: H2's personalization instead of HR's gives a different value
    let mut h2 = Params::new()
        .hash_length(64)
        .personal(b"Zcash_RedPallasH")
        .to_state();
    h2.update(&seed);
    h2.update(&enc);
    let wide2: [u8; 64] = *h2.finalize().as_array();
    assert_ne!(pallas::Scalar::from_uniform_bytes(&wide2).to_repr(), mine);
}
