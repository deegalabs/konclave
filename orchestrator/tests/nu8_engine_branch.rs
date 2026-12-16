//! Payments resume after NU8 only if the engine the coordinator links builds for NU8 past the
//! activation, and the coordinator's post-build branch check (`epoch::check_built`) lets that through.
//! v0.27.1 paused them because its crates did not know NU8: past the height the builder chose NU7, and
//! the check refused it as `not_updated`. Both halves are read here from the crates the workspace
//! links, so this file fails on a crate line without NU8 (it compiles there on purpose: it names no
//! NU8 item of the crates) and passes on one that has it.

use konclave_seal::epochs::{MAINNET, NU7, NU8};
use orchestrator::epoch::{check_built, refusal_of, Refusal};
use zcash_primitives::transaction::builder::default_tx_expiry_delta;
use zcash_protocol::consensus::{BlockHeight, BranchId, Network};

const NET: Network = Network::MainNetwork;
/// NU8's mainnet height, written out (ZIP 280), not read from the table under test.
const NU8_A: u32 = 3_685_000;

/// What the linked builder puts in a transaction whose next block is `target`: the branch it picks for
/// that height and the ordinary expiry it gives it.
fn built_for(target: u32) -> (u32, u32) {
    let branch = BranchId::for_height(&NET, BlockHeight::from_u32(target));
    (u32::from(branch), target + default_tx_expiry_delta(branch))
}

#[test]
fn from_the_activation_the_linked_builder_makes_an_nu8_transaction_the_coordinator_passes() {
    for target in [NU8_A, NU8_A + 1, NU8_A + 100_000] {
        let tip = u64::from(target - 1);
        let (branch, expiry) = built_for(target);
        assert_eq!(
            branch, NU8,
            "next block {target}: the linked crates build NU8"
        );
        check_built(&MAINNET, tip, 0, branch, expiry)
            .unwrap_or_else(|e| panic!("next block {target}: an NU8 build passes: {e}"));
    }
}

/// The destructive case: an engine without NU8 after the activation still builds NU7, and the
/// coordinator refuses it before anyone is asked to sign.
#[test]
fn from_the_activation_an_nu7_build_is_still_refused_as_not_updated() {
    for target in [NU8_A, NU8_A + 1, NU8_A + 100_000] {
        let tip = u64::from(target - 1);
        let e = check_built(&MAINNET, tip, 0, NU7, target + 120).unwrap_err();
        assert_eq!(
            refusal_of(&e),
            Some(Refusal::NotUpdated),
            "next block {target}"
        );
    }
}

/// And one block before the activation the builder still makes NU7, which passes.
#[test]
fn the_block_before_the_activation_is_still_nu7() {
    let target = NU8_A - 1;
    let (branch, expiry) = built_for(target);
    assert_eq!(branch, NU7);
    check_built(&MAINNET, u64::from(target - 1), 0, branch, expiry).unwrap();
}
