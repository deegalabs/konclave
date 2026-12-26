//! The coordinator's size model against real payrolls (#1283).
//!
//! `net_send::PCZT_FIXED_BYTES` and `PCZT_BYTES_PER_ACTION` estimate the published PCZT of a
//! transaction that does not exist yet, so a proposal too large to sign is refused when it is made.
//! The committed vectors carry two to five actions, where the fixed part dominates; these tests build
//! payrolls of up to 120 lines with the Orchard builder and the PCZT creator and IO finalizer, each line
//! labelled with a unified address of three receivers (213 characters, what the model was fitted on),
//! in both pools. They check that the model stays above every one of them and not
//! far above, and that a payroll of exactly the size the cap allows, sealed by the real sealing, fits
//! the relay in both request versions.
//!
//! The vault's own builder (`konclave-signer`, `propose_and_build`) adds wallet data to each output
//! that these payrolls do not carry, about 30 bytes a line; `konclave-signer` measures the model on
//! payrolls that builder makes (`the_size_model_bounds_a_payroll_this_builder_makes`).
//!
//! Unproven: the published copy carries no proof (`pczt::published_copy`), so proving changes
//! nothing it measures and only costs time. The keys come from fixed seeds and are public: never
//! fund or register them.
use incrementalmerkletree::{Hashable, Level};
use orchard::builder::{Builder, BundleType};
use orchard::bundle::BundleVersion;
use orchard::keys::{FullViewingKey, Scope, SpendingKey};
use orchard::note::{ExtractedNoteCommitment, Note, RandomSeed, Rho};
use orchard::tree::{Anchor, MerkleHashOrchard, MerklePath};
use orchard::value::NoteValue;
use orchestrator::net_send::{
    max_signable_actions_in, seal_request_wire_in, RequestVersion, SignRequest, SpendReq,
    PCZT_BYTES_PER_ACTION, PCZT_FIXED_BYTES, RELAY_MAX_DATA, REQUEST_KIND,
};
use orchestrator::pczt::{action_count_of, published_copy};
use pczt::roles::{creator::Creator, io_finalizer::IoFinalizer};
use rand_chacha::{rand_core::SeedableRng, ChaCha8Rng};
use zcash_address::unified::{Address as UnifiedAddress, Encoding, Receiver, Revision, Uitem};
use zcash_primitives::transaction::{builder::PcztParts, TxVersion};
use zcash_protocol::consensus::{BlockHeight, BranchId, MainNetwork, NetworkType};

#[derive(Clone, Copy, Debug)]
enum Pool {
    Orchard,
    Ironwood,
}

const POOLS: [Pool; 2] = [Pool::Orchard, Pool::Ironwood];

fn key(seed: u8) -> FullViewingKey {
    FullViewingKey::from(&SpendingKey::from_bytes([seed; 32]).expect("a usable spending key"))
}

fn note(fvk: &FullViewingKey, value: u64, n: u8, version: BundleVersion) -> Note {
    let mut rho = [0u8; 32];
    rho[0] = n + 1;
    let rho = Rho::from_bytes(&rho).expect("a field element");
    let rseed = RandomSeed::from_bytes([n + 7; 32], &rho).expect("a usable seed");
    Note::from_parts(
        fvk.address_at(0u32, Scope::External),
        NoteValue::from_raw(value),
        rho,
        rseed,
        version.note_version(),
    )
    .expect("a note")
}

/// The Merkle path of leaf `position` in a tree holding `leaves` and nothing else (two at most).
fn path(leaves: &[ExtractedNoteCommitment], position: usize) -> MerklePath {
    let hash = |i: usize| {
        leaves
            .get(i)
            .map(MerkleHashOrchard::from_cmx)
            .unwrap_or_else(MerkleHashOrchard::empty_leaf)
    };
    let mut auth = [MerkleHashOrchard::empty_leaf(); 32];
    auth[0] = hash(position ^ 1);
    for (level, node) in auth.iter_mut().enumerate().skip(1) {
        *node = MerkleHashOrchard::empty_root(Level::from(level as u8));
    }
    MerklePath::from_parts(position as u32, auth)
}

/// A unified address with a transparent, a Sapling and an Orchard receiver: the label the output
/// carries in the published copy.
fn long_label(address: &orchard::Address) -> String {
    UnifiedAddress::try_from_items(
        Revision::R0,
        vec![
            Uitem::Data(Receiver::P2pkh([7u8; 20])),
            Uitem::Data(Receiver::Sapling([9u8; 43])),
            Uitem::Data(Receiver::Orchard(address.to_raw_address_bytes())),
        ],
    )
    .expect("a unified address")
    .encode(&NetworkType::Main)
}

/// A payroll of `lines` lines from two notes, plus its change, each line with a full memo and the
/// long label: `lines + 1` actions (two at least). The unproven PCZT's bytes.
fn payroll(lines: usize, pool: Pool) -> Vec<u8> {
    let mut rng = ChaCha8Rng::seed_from_u64(1283);
    let version = match pool {
        Pool::Orchard => BundleVersion::orchard_v2(),
        Pool::Ironwood => BundleVersion::ironwood_v3(),
    };
    let fvk = key(41);
    let notes: Vec<Note> = [500_000u64, 170_000]
        .iter()
        .enumerate()
        .map(|(n, v)| note(&fvk, *v, n as u8, version))
        .collect();
    let leaves: Vec<ExtractedNoteCommitment> =
        notes.iter().map(|n| n.commitment().into()).collect();
    let anchor: Anchor = path(&leaves, 0).root(leaves[0]);
    let mut b = Builder::new(
        BundleType::Transactional {
            bundle_required: true,
            pad_to_minimum: Some(2),
        },
        version,
        version.default_flags(),
        anchor,
    )
    .expect("a builder");
    for (n, spent) in notes.iter().enumerate() {
        b.add_spend(fvk.clone(), *spent, path(&leaves, n))
            .expect("a spend");
    }
    let ovk = Some(fvk.to_ovk(Scope::External));
    let mut payees = Vec::with_capacity(lines);
    for i in 0..lines {
        let to = key(60 + (i % 100) as u8).address_at(i as u32, Scope::External);
        payees.push(to);
        b.add_output(
            ovk.clone(),
            to,
            NoteValue::from_raw(1_000 + i as u64),
            [0x41; 512],
        )
        .expect("an output");
    }
    let mut empty = [0u8; 512];
    empty[0] = 0xF6;
    b.add_output(
        ovk,
        fvk.address_at(0u32, Scope::Internal),
        NoteValue::from_raw(5_000),
        empty,
    )
    .expect("the change");
    let (mut bundle, _) = b.build_for_pczt(&mut rng).expect("a bundle");
    for to in &payees {
        let at = bundle
            .actions()
            .iter()
            .position(|a| a.output().recipient().as_ref() == Some(to))
            .expect("each line has its action");
        bundle
            .update_with(|mut u| {
                u.update_action_with(at, |mut a| {
                    a.set_output_user_address(long_label(to));
                    Ok(())
                })
            })
            .expect("the label");
    }
    let (version, consensus_branch_id, orchard, ironwood) = match pool {
        Pool::Orchard => (TxVersion::V5, BranchId::Nu6_2, Some(bundle), None),
        Pool::Ironwood => (TxVersion::V6, BranchId::Nu7, None, Some(bundle)),
    };
    let parts = PcztParts {
        params: MainNetwork,
        version,
        consensus_branch_id,
        lock_time: 0,
        expiry_height: BlockHeight::from_u32(3_600_000),
        transparent: None,
        sapling: None,
        orchard,
        ironwood,
    };
    let pczt = Creator::build_from_parts(parts).expect("a PCZT");
    IoFinalizer::new(pczt)
        .finalize_io(&mut rng)
        .expect("finalized")
        .serialize()
        .expect("serialized")
}

fn model(actions: usize) -> usize {
    PCZT_FIXED_BYTES + PCZT_BYTES_PER_ACTION * actions
}

/// (actions, published bytes) of a payroll of `lines` lines.
fn measured(lines: usize, pool: Pool) -> (usize, usize) {
    let pczt = payroll(lines, pool);
    let actions = action_count_of(&pczt).expect("countable");
    assert_eq!(
        actions,
        (lines + 1).max(2),
        "{pool:?}: one action a line, plus the change"
    );
    (actions, published_copy(&pczt).expect("publishable").len())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Above every payroll, and not far above a large one: a model at four times the published size,
/// which is what #1283 found, refuses payrolls a vault can sign. The per-action part sits within a
/// tenth above the measured growth per line, and the whole within a quarter above a payroll of ten
/// lines or more.
#[test]
fn the_size_model_bounds_real_payrolls_and_sits_close_above_them() {
    for pool in POOLS {
        let points: Vec<(usize, usize)> = [1, 10, 60, 120]
            .into_iter()
            .map(|lines| measured(lines, pool))
            .collect();
        for &(actions, published) in &points {
            assert!(
                published <= model(actions),
                "{pool:?}, {actions} actions: published {published} > model {}",
                model(actions)
            );
            if actions > 10 {
                assert!(
                    model(actions) * 4 <= published * 5,
                    "{pool:?}, {actions} actions: model {} is more than a quarter above {published}",
                    model(actions)
                );
            }
        }
        let (a0, p0) = points[1];
        let (a1, p1) = points[3];
        let per_action = (p1 - p0).div_ceil(a1 - a0);
        assert!(
            per_action <= PCZT_BYTES_PER_ACTION && PCZT_BYTES_PER_ACTION * 10 <= per_action * 11,
            "{pool:?}: {per_action} bytes a line measured, {PCZT_BYTES_PER_ACTION} modelled"
        );
    }
}

/// Through the real sealing, not the model's filler: a payroll of exactly as many actions as the cap
/// allows, its published copy in the request, every action counted as a spend (the most the first
/// request can carry for it), fits the relay in both versions and for a small and the largest vault.
#[test]
fn a_real_payroll_at_the_cap_fits_the_relay() {
    let seats = orchestrator::helper::MAX_SEATS as usize;
    for pool in POOLS {
        for devices in [1, 3, 18, seats] {
            let pubs: Vec<String> = (0..devices)
                .map(|_| hex(&konclave_seal::DeviceKey::generate().public_bytes()))
                .collect();
            for version in [RequestVersion::V1, RequestVersion::V2] {
                let cap = max_signable_actions_in(devices, version);
                assert!(
                    cap >= 2,
                    "{pool:?}, {devices} devices, {version:?}: cap {cap}"
                );
                let pczt = payroll(cap - 1, pool);
                assert_eq!(action_count_of(&pczt).unwrap(), cap);
                let req = SignRequest {
                    kind: REQUEST_KIND.into(),
                    sighash: "cd".repeat(32),
                    spends: (0..cap)
                        .map(|i| SpendReq {
                            index: u32::MAX - i as u32,
                            alpha: "ab".repeat(32),
                        })
                        .collect(),
                    pczt_hex: hex(&published_copy(&pczt).unwrap()),
                };
                let wire = seal_request_wire_in(&req, &pubs, version).expect("sealed");
                assert!(
                    wire.len() <= RELAY_MAX_DATA,
                    "{pool:?}, {devices} devices, {version:?}, {cap} actions: {} > {RELAY_MAX_DATA}",
                    wire.len()
                );
            }
        }
    }
}
