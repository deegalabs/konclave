//! The destination decoder, read against the SAME proven vectors konclave-wasm's `ua_receiver`
//! tests use: the address a person typed (the output's `user_address`, set by an Updater) must
//! decode to the receiver the prover bound into the note (`recipient`). Both come from proven PCZTs
//! (the Orchard vectors are seeded, the Ironwood one is a testnet send, its label written again as
//! the mainnet address of the same receiver when the reader became mainnet-only); neither is
//! produced by the code under test.
#![cfg(all(feature = "receivers", feature = "pczt"))]

mod support;
use konclave_seal::destination::{orchard_receiver, NetworkType};
use support::{with_bundle, Pool};

const V: &str = "../konclave-wasm/tests/vectors/";

/// (user_address, recipient) of every labelled output of a vector's bundle in `pool`.
fn labelled(name: &str, pool: Pool) -> Vec<(String, [u8; 43])> {
    let bytes = std::fs::read(format!("{V}{name}")).expect("vector");
    with_bundle(&bytes, pool, |b| {
        b.actions()
            .iter()
            .filter_map(|a| {
                let o = a.output();
                let ua = o.user_address().clone()?;
                let r = o.recipient().as_ref()?.to_raw_address_bytes();
                Some((ua, r))
            })
            .collect()
    })
}

#[test]
fn it_reproduces_what_the_prover_bound_into_the_note() {
    let mut seen = 0;
    // Every label is a mainnet address: the two Orchard vectors are seeded v5 PCZTs labelled for
    // mainnet, and the Ironwood vector's label was written again as mainnet (see the module note).
    for (name, pool, net) in [
        (
            "ironwood_single_spend.proven.pczt",
            Pool::Ironwood,
            NetworkType::Main,
        ),
        (
            "orchard_v5_single_spend.proven.pczt",
            Pool::Orchard,
            NetworkType::Main,
        ),
        (
            "orchard_v5_two_spend.proven.pczt",
            Pool::Orchard,
            NetworkType::Main,
        ),
    ] {
        for (ua, recipient) in labelled(name, pool) {
            assert_eq!(
                orchard_receiver(&ua, net),
                Ok(recipient),
                "{name}: the decoded receiver must be the one in the note"
            );
            seen += 1;
        }
    }
    assert_eq!(seen, 3, "one labelled output in each of the three vectors");
}

#[test]
fn it_refuses_what_a_shielded_vault_cannot_pay() {
    for bad in ["", "not an address"] {
        assert!(orchard_receiver(bad, NetworkType::Main).is_err(), "{bad:?}");
    }
    // A real transparent address (valid checksum): it decodes, and has no Orchard receiver.
    let t = orchard_receiver("t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs", NetworkType::Main).unwrap_err();
    assert!(t.starts_with("no Orchard receiver"), "{t}");
    // A bare Sapling address (valid checksum, CLAUDE.md §8): it decodes, and has no Orchard
    // receiver, so a payment to it is refused rather than locked in a pool the vault cannot spend.
    let z = orchard_receiver(
        "zs1qqqqqqqqqqqqqqqqqqcguyvaw2vjk4sdyeg0lc970u659lvhqq7t0np6hlup5lusxle75c8v35z",
        NetworkType::Main,
    )
    .unwrap_err();
    assert!(z.starts_with("no Orchard receiver"), "{z}");
}

/// A testnet unified address WITHOUT an Orchard receiver (orchestrator/src/address.rs tests).
const TESTNET_UA_NO_ORCHARD: &str = "utest10c5kutapazdnf8ztl3pu43nkfsjx89fy3uuff8tsmxm6s86j37pe7uz94z5jhkl49pqe8yz75rlsaygexk6jpaxwx0esjr8wm5ut7d5s";

fn one(name: &str, pool: Pool) -> (String, [u8; 43]) {
    labelled(name, pool).pop().expect("a labelled output")
}

/// The unified address `native` written again for `network`, by zcash_address (not by the code
/// under test); the same helper konclave-wasm's network test uses.
fn written_for(native: &str, network: NetworkType) -> String {
    use zcash_address::unified::{Address, Encoding};
    let (_, _, unified) = Address::decode(native).expect("a unified address");
    unified.encode(&network)
}

#[test]
fn it_refuses_an_address_of_another_network() {
    // A testnet address of a real note's receiver, read as mainnet, and a mainnet label read as
    // testnet.
    let (label, test_r) = one("ironwood_single_spend.proven.pczt", Pool::Ironwood);
    let test_ua = written_for(&label, NetworkType::Test);
    assert!(test_ua.starts_with("utest1"), "{test_ua}");
    assert_eq!(orchard_receiver(&test_ua, NetworkType::Test), Ok(test_r));
    let refused = orchard_receiver(&test_ua, NetworkType::Main).unwrap_err();
    assert!(refused.contains("not Main"), "{refused}");
    let (main_ua, main_r) = one("orchard_v5_two_spend.proven.pczt", Pool::Orchard);
    assert_eq!(orchard_receiver(&main_ua, NetworkType::Main), Ok(main_r));
    assert!(orchard_receiver(&main_ua, NetworkType::Test).is_err());
}

#[test]
fn it_refuses_a_unified_address_with_no_orchard_receiver() {
    assert!(orchard_receiver(TESTNET_UA_NO_ORCHARD, NetworkType::Test).is_err());
}

#[test]
fn surrounding_whitespace_is_ignored_as_the_wasm_decoder_does() {
    // zcash_address trims too; this pins the behaviour, not who provides it.
    let (ua, r) = one("orchard_v5_two_spend.proven.pczt", Pool::Orchard);
    assert_eq!(
        orchard_receiver(&format!("  {ua}\n"), NetworkType::Main),
        Ok(r)
    );
}
