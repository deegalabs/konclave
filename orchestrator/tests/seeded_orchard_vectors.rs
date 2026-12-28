//! The seeded Orchard v5 vectors in `konclave-wasm/tests/vectors/`, and the generator that rebuilds
//! them byte for byte. They stand where the repo needs an Orchard-pool, note version 2 shape: a V5
//! transaction (NU6.2 branch id), PCZT encoding v1, proven, with the viewing key and the witness on
//! each spend as a wallet leaves them.
//!
//! Everything here is fixed: three spending keys from `[seed; 32]` (so these keys are
//! public: never fund or register them), notes with fixed `rho` and `rseed`, a two-leaf commitment
//! tree computed here, and a seeded ChaCha rng for the builder, the padding signature and the proof.
//! Nothing reads the OS rng.
//!
//! Regenerate with
//! `cargo test -p orchestrator --test seeded_orchard_vectors -- --ignored regenerate`
//! (proving takes a while in a debug build; add `--release` to speed it up).
use incrementalmerkletree::{Hashable, Level};
use orchard::builder::{Builder, BundleType};
use orchard::bundle::BundleVersion;
use orchard::circuit::ProvingKey;
use orchard::keys::{FullViewingKey, Scope, SpendingKey};
use orchard::note::{ExtractedNoteCommitment, Note, RandomSeed, Rho};
use orchard::tree::{Anchor, MerkleHashOrchard, MerklePath};
use orchard::value::NoteValue;
use orchard::Address;
use pczt::roles::{creator::Creator, io_finalizer::IoFinalizer, prover::Prover};
use rand_chacha::{rand_core::SeedableRng, ChaCha8Rng};
use zcash_address::unified::{Address as UnifiedAddress, Encoding, Receiver, Revision, Uitem};
use zcash_primitives::transaction::{builder::PcztParts, TxVersion};
use zcash_protocol::consensus::{BlockHeight, BranchId, MainNetwork};

const V: &str = "../konclave-wasm/tests/vectors/";

/// The spending-key seeds: the vault the two-spend vector spends from, the vault the single-spend
/// one spends from, and the key the payments go to.
const TWO_SPEND_SEED: u8 = 41;
const SINGLE_SPEND_SEED: u8 = 42;
const PAYEE_SEED: u8 = 43;

const EMPTY_MEMO: [u8; 512] = {
    let mut m = [0u8; 512];
    m[0] = 0xF6;
    m
};

fn key(seed: u8) -> (SpendingKey, FullViewingKey) {
    let sk = SpendingKey::from_bytes([seed; 32]).expect("a usable spending key");
    let fvk = FullViewingKey::from(&sk);
    (sk, fvk)
}

/// The spend validating key of a seed's viewing key: the key a quorum signs for.
fn ak_of(seed: u8) -> [u8; 32] {
    key(seed).1.to_bytes()[..32].try_into().unwrap()
}

fn note(fvk: &FullViewingKey, value: u64, n: u8, version: BundleVersion) -> Note {
    let mut rho = [0u8; 32];
    rho[0] = n + 1;
    rho[1] = value as u8;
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

/// The Merkle path of leaf `position` (0 or 1) in a tree holding `leaves` and nothing else.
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

fn unified_label(address: &Address) -> String {
    UnifiedAddress::try_from_items(
        Revision::R0,
        vec![Uitem::Data(Receiver::Orchard(
            address.to_raw_address_bytes(),
        ))],
    )
    .expect("a unified address")
    .encode(&zcash_protocol::consensus::NetworkType::Main)
}

/// What one vector is made of: the vault's spend values, the payment, the change, the expiry.
struct Shape {
    seed: u8,
    spends: &'static [u64],
    payment: u64,
    change: u64,
    expiry: u32,
    rng_seed: u64,
}

const TWO_SPEND: Shape = Shape {
    seed: TWO_SPEND_SEED,
    spends: &[500_000, 170_000],
    payment: 500_000,
    change: 160_000,
    expiry: 3_413_815,
    rng_seed: 0x6b63_6f76_0001,
};
const SINGLE_SPEND: Shape = Shape {
    seed: SINGLE_SPEND_SEED,
    spends: &[500_000],
    payment: 100_000,
    change: 390_000,
    expiry: 3_413_831,
    rng_seed: 0x6b63_6f76_0002,
};

/// The proven PCZT of `shape`, built by the roles a wallet runs.
fn proven(shape: &Shape, pk: &ProvingKey) -> Vec<u8> {
    let mut rng = ChaCha8Rng::seed_from_u64(shape.rng_seed);
    let version = BundleVersion::orchard_v2();
    let (_, fvk) = key(shape.seed);
    let (_, payee) = key(PAYEE_SEED);
    let payee_address = payee.address_at(0u32, Scope::External);
    let vault_change = fvk.address_at(0u32, Scope::Internal);

    let notes: Vec<Note> = shape
        .spends
        .iter()
        .enumerate()
        .map(|(n, v)| note(&fvk, *v, n as u8, version))
        .collect();
    let leaves: Vec<ExtractedNoteCommitment> =
        notes.iter().map(|n| n.commitment().into()).collect();
    let anchor: Anchor = path(&leaves, 0).root(leaves[0]);

    let mut builder = Builder::new(
        BundleType::Transactional {
            bundle_required: true,
            pad_to_minimum: Some(2),
        },
        version,
        version.default_flags(),
        anchor,
    )
    .expect("a builder");
    for (n, n_note) in notes.iter().enumerate() {
        builder
            .add_spend(fvk.clone(), *n_note, path(&leaves, n))
            .expect("a spend");
    }
    let ovk = Some(fvk.to_ovk(Scope::External));
    builder
        .add_output(
            ovk.clone(),
            payee_address,
            NoteValue::from_raw(shape.payment),
            EMPTY_MEMO,
        )
        .expect("the payment");
    builder
        .add_output(
            ovk,
            vault_change,
            NoteValue::from_raw(shape.change),
            EMPTY_MEMO,
        )
        .expect("the change");
    let (mut bundle, _) = builder.build_for_pczt(&mut rng).expect("a bundle");

    // The payment output is labelled with the address it pays, as the wallet writes it.
    let label = unified_label(&payee_address);
    let at = bundle
        .actions()
        .iter()
        .position(|a| {
            a.output().value().map(|v| v.inner()) == Some(shape.payment)
                && a.output().recipient().as_ref() == Some(&payee_address)
        })
        .expect("the payment action");
    bundle
        .update_with(|mut u| {
            u.update_action_with(at, |mut a| {
                a.set_output_user_address(label);
                Ok(())
            })
        })
        .expect("a label");

    let pczt = Creator::build_from_parts(PcztParts {
        params: MainNetwork,
        version: TxVersion::V5,
        consensus_branch_id: BranchId::Nu6_2,
        lock_time: 0,
        expiry_height: BlockHeight::from_u32(shape.expiry),
        transparent: None,
        sapling: None,
        orchard: Some(bundle),
        ironwood: None,
    })
    .expect("a PCZT");
    let pczt = IoFinalizer::new(pczt)
        .finalize_io(&mut rng)
        .expect("a finalized PCZT");
    let prover = Prover::new(pczt);
    assert!(prover.requires_orchard_proof());
    prover
        .create_orchard_proof(&mut rng, pk)
        .expect("a proof")
        .finish()
        .serialize()
        .expect("a serialized PCZT")
}

/// `proven` with the sealed `out_ciphertext` of the payment replaced by the change output's, so
/// it no longer opens under the vault's key (79 bytes differ).
fn other_a(proven: &[u8]) -> Vec<u8> {
    use pczt::roles::verifier::{OrchardError, Verifier};
    let mut seals: Vec<[u8; 80]> = vec![];
    let mut labelled: Vec<bool> = vec![];
    let mut take = |b: &orchard::pczt::Bundle| -> Result<(), OrchardError<()>> {
        seals = b
            .actions()
            .iter()
            .map(|a| a.output().encrypted_note().out_ciphertext)
            .collect();
        labelled = b
            .actions()
            .iter()
            .map(|a| a.output().user_address().is_some())
            .collect();
        Ok(())
    };
    let _ = Verifier::new(pczt::Pczt::parse(proven).unwrap()).with_orchard(&mut take);
    assert_eq!(seals.len(), 2);
    let find = |seal: &[u8; 80]| -> Vec<usize> {
        (0..=proven.len() - 80)
            .filter(|&i| proven[i..i + 80] == seal[..])
            .collect()
    };
    assert_eq!(
        labelled.iter().filter(|l| **l).count(),
        1,
        "one labelled payment"
    );
    let (pay, change) = if labelled[0] { (0, 1) } else { (1, 0) };
    let (a, b) = (find(&seals[pay]), find(&seals[change]));
    assert!(a.len() == 1 && b.len() == 1, "each seal occurs once");
    let mut out = proven.to_vec();
    out[a[0]..a[0] + 80].copy_from_slice(&seals[change]);
    assert_ne!(out, proven);
    out
}

struct Vectors {
    two_spend_proven: Vec<u8>,
    single_spend_proven: Vec<u8>,
    two_spend_published: Vec<u8>,
    two_spend_other_a: Vec<u8>,
}

fn build() -> Vectors {
    let pk = ProvingKey::build(BundleVersion::orchard_v2().circuit_version());
    let two_spend_proven = proven(&TWO_SPEND, &pk);
    let single_spend_proven = proven(&SINGLE_SPEND, &pk);
    Vectors {
        two_spend_published: orchestrator::pczt::published_copy(&two_spend_proven).unwrap(),
        two_spend_other_a: other_a(&two_spend_proven),
        two_spend_proven,
        single_spend_proven,
    }
}

const FILES: [&str; 4] = [
    "orchard_v5_two_spend.proven.pczt",
    "orchard_v5_single_spend.proven.pczt",
    "orchard_v5_two_spend.published.pczt",
    "orchard_v5_two_spend.other_a.pczt",
];

#[test]
#[ignore]
fn regenerate() {
    let v = build();
    for (name, bytes) in FILES.iter().zip([
        &v.two_spend_proven,
        &v.single_spend_proven,
        &v.two_spend_published,
        &v.two_spend_other_a,
    ]) {
        std::fs::write(format!("{V}{name}"), bytes).unwrap();
    }
}

/// Builds twice and compares to the files; slow (two proofs), so it is run on request:
/// `-- --ignored the_committed_files_are_what_the_generator_makes`.
#[test]
#[ignore]
fn the_committed_files_are_what_the_generator_makes() {
    let v = build();
    let again = build();
    assert_eq!(v.two_spend_proven, again.two_spend_proven, "deterministic");
    for (name, bytes) in FILES.iter().zip([
        &v.two_spend_proven,
        &v.single_spend_proven,
        &v.two_spend_published,
        &v.two_spend_other_a,
    ]) {
        assert_eq!(
            &std::fs::read(format!("{V}{name}")).unwrap(),
            bytes,
            "{name}"
        );
    }
}

/// The key each vector's spends are made for, as the literals its readers use
/// (`konclave-seal/tests/spend_checks.rs`, `konclave-wasm/src/lib.rs`).
#[test]
fn the_seeded_keys_are_the_ones_the_readers_name() {
    let hex = |b: [u8; 32]| b.iter().map(|x| format!("{x:02x}")).collect::<String>();
    assert_eq!(
        hex(ak_of(TWO_SPEND_SEED)),
        "85a30d8d8e17df32724d45f20be9e1e888d7d813e244dd1539b3ae385f65162f"
    );
    assert_eq!(
        hex(ak_of(SINGLE_SPEND_SEED)),
        "c605c0eb00d6bb40b6d058a7308f85883a9b589feb7c4d07265951d415fb1e34"
    );
}

/// The committed files have the shape the readers rely on, read without building anything.
#[test]
fn the_committed_files_have_the_shape_the_readers_rely_on() {
    for name in FILES {
        let bytes = std::fs::read(format!("{V}{name}")).unwrap();
        // The header: "PCZT", then the encoding version 1 (little endian), then the V5 tx version.
        assert_eq!(&bytes[..8], b"PCZT\x01\0\0\0", "{name}: PCZT encoding v1");
        let p = pczt::Pczt::parse(&bytes).unwrap();
        assert_eq!(*p.global().tx_version(), 5, "{name}");
        assert_eq!(*p.global().consensus_branch_id(), 0x5437_f330, "{name}");
        assert_eq!(p.orchard().actions().len(), 2, "{name}");
    }
}
