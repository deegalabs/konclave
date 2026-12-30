//! Konclave FROST <-> PCZT bridge.
//!
//! Bridges the two official Zcash tools that currently don't interoperate for a
//! headless Orchard (pre-NU6.3) or Ironwood (post-NU6.3) FROST spend; the pool is
//! detected from the transaction, so the same commands work across the upgrade:
//!   - `extract`: reads a proven PCZT (from zcash-devtool) and prints the shielded
//!     sighash plus the per-spend randomizer (alpha) that the FROST ceremony needs.
//!   - `inject`: applies the external redpallas signatures produced by the FROST
//!     ceremony back into the PCZT, then writes the signed PCZT (for broadcast).
//!
//! This is glue only: all crypto lives in the official libraries (orchard/pczt) and
//! the FROST math stays in frost-core. It mirrors zcash-sign's logic at the library
//! versions used by zcash-devtool, so the PCZT wire format matches.

use std::io::Read;

mod selection;
use selection::Selection;

use anyhow::{anyhow, Result};
use clap::{Parser, Subcommand};
use konclave_seal::spends::spends_to_sign;
use orchard::primitives::redpallas::{self, SpendAuth};
use pczt::{
    roles::low_level_signer::{OrchardParseError, Signer as LowSigner},
    roles::signer::Signer as HlSigner,
    Pczt,
};
use zcash_primitives::transaction::fees::zip317 as prim_zip317;

#[derive(Parser)]
#[command(
    name = "konclave-signer",
    about = "Konclave FROST<->PCZT bridge (extract sighash+randomizer, inject FROST signatures)"
)]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Print the shielded sighash and the per-spend randomizers (alpha) for FROST.
    Extract {
        /// Path to the proven PCZT.
        pczt: String,
    },
    /// Apply external redpallas signatures to Orchard spends; write the signed PCZT.
    Inject {
        /// Path to the proven PCZT.
        pczt: String,
        /// Output path for the signed PCZT.
        out: String,
        /// One or more signatures, each as "<action_index>:<128-hex-chars>".
        #[arg(long = "sig", required = true, value_parser = parse_sig)]
        sig: Vec<(usize, [u8; 64])>,
    },
    /// Build an unproven multi-output Orchard PCZT for a payroll (N recipients, one tx).
    BuildPayroll {
        /// Wallet directory (contains data.sqlite).
        #[arg(long)]
        wallet: String,
        /// Account UUID to spend from.
        #[arg(long)]
        account: String,
        /// Payroll spec JSON path: [{"address":..,"value_zat":..,"memo":..}, ...].
        #[arg(long)]
        spec: String,
        /// Output path for the unproven PCZT.
        #[arg(long)]
        out: String,
        /// Consensus network: "main" (default) or "test". Testnet targets Ironwood/NU6.3
        /// validation once the engine is rebuilt against it; production stays mainnet.
        #[arg(long, default_value = "main")]
        network: String,
        /// The vault has permitted the ZIP 2009 fee (every seat reports it reads that rate and the
        /// operator's switch is open). Without it the build pays the legacy 5,000 per action.
        #[arg(long)]
        zip2009_permitted: bool,
        /// The height from which that permission holds (the highest `fee_from` the seats reported).
        /// Without it the permission is not used, so a rolled-back caller is read as legacy.
        #[arg(long)]
        zip2009_from: Option<u32>,
        /// Which notes the build takes first: the fewest, largest first (default), or the oldest
        /// (the library's own order, kept for comparison in tests; the coordinator never asks for it).
        #[arg(long, value_enum, default_value_t = Selection::Largest)]
        selection: Selection,
        /// Pay any change to ONE output instead of splitting it into up to `CHANGE_SPLIT_MAX` (the
        /// coordinator asks for it only when the split would take the transaction past what the
        /// vault can sign).
        #[arg(long)]
        single_change: bool,
    },
    /// Print the exit status `inject` uses for a refused signature, as
    /// `{"signature_rejected": <n>}`. A build that predates the status has no such command, which is
    /// how the coordinator knows not to read its exits that way.
    InjectStatuses,
}

/// The confirmations a vault's build asks of its notes (#870), set here by name so a library update
/// cannot change them unnoticed: 3 for the wallet's own change and the anchor depth, 10 for notes
/// received from others. These are ZIP 315's counts. Since NU7, blocks come every 25 seconds, so the
/// same counts are about a third of the time they were; they stay ZIP 315's because the library
/// warns that a policy of one's own can make a wallet's transactions distinguishable, and ZIP 218
/// does not argue for reducing them. Revisit when ZIP 315 is updated for NU7.
const TRUSTED_CONFIRMATIONS: u32 = 3;
const UNTRUSTED_CONFIRMATIONS: u32 = 10;

fn vault_confirmations() -> zcash_client_backend::data_api::wallet::ConfirmationsPolicy {
    use std::num::NonZeroU32;
    zcash_client_backend::data_api::wallet::ConfirmationsPolicy::new(
        NonZeroU32::new(TRUSTED_CONFIRMATIONS).expect("a count above zero"),
        NonZeroU32::new(UNTRUSTED_CONFIRMATIONS).expect("a count above zero"),
        // As ZIP 315's default; a vault has no transparent funds to shield.
        true,
    )
    .expect("the trusted count is not above the untrusted one")
}

/// The ZIP 317 fee rule at a marginal fee: the one place a rule is constructed. Grace actions and the
/// P2PKH sizes are ZIP 317's own (the vault has no transparent part), only the marginal moves.
fn build_fee_rule(marginal: u64) -> Result<prim_zip317::FeeRule> {
    prim_zip317::FeeRule::non_standard(
        zcash_protocol::value::Zatoshis::from_u64(marginal)
            .map_err(|_| anyhow!("marginal fee out of range"))?,
        konclave_seal::epochs::GRACE_ACTIONS as usize,
        prim_zip317::P2PKH_STANDARD_INPUT_SIZE,
        prim_zip317::P2PKH_STANDARD_OUTPUT_SIZE,
    )
    .ok_or_else(|| anyhow!("fee rule"))
}

/// The marginal fee a build pays, decided ONCE from the facts, before the fee rule exists. The
/// permission is used only on mainnet (the table is mainnet's; a testnet build stays legacy), only
/// with a height to hold it from, and only when the wallet's target has reached that height; then
/// `konclave_seal::epochs::fee_rule_for` says what the era at the target pays. Over facts alone, so
/// every branch is testable without a wallet.
fn marginal_for_build(mainnet: bool, target: u32, permitted: bool, from: Option<u32>) -> u64 {
    // The predicate is konclave-seal's, the one the coordinator's guard asks too.
    konclave_seal::epochs::fee_rule_for(
        target,
        konclave_seal::epochs::zip2009_in_force(mainnet, target, permitted, from),
    )
}

/// Error type for the low-level signing closure used to read per-spend randomizers.
/// Must be `From<OrchardParseError>`; the payload is carried for `Debug` diagnostics.
#[derive(Debug)]
#[allow(dead_code)]
enum OErr {
    Parse(OrchardParseError),
}
impl From<OrchardParseError> for OErr {
    fn from(e: OrchardParseError) -> Self {
        OErr::Parse(e)
    }
}

/// Which shielded pool a transaction's FROST spends live in. Post-NU6.3, new funds land in the
/// Ironwood pool; pre-NU6.3 notes are Orchard. A single Konclave send spends from one pool.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Pool {
    Orchard,
    Ironwood,
}

fn parse_sig(s: &str) -> std::result::Result<(usize, [u8; 64]), String> {
    let (idx, hexsig) = s.split_once(':').ok_or("expected <index>:<hex>")?;
    let idx: usize = idx
        .parse()
        .map_err(|_| "invalid action index".to_string())?;
    let bytes = hex::decode(hexsig.trim()).map_err(|_| "invalid hex signature".to_string())?;
    let arr: [u8; 64] = bytes
        .try_into()
        .map_err(|_| "signature must be exactly 64 bytes".to_string())?;
    Ok((idx, arr))
}

fn read_pczt(path: &str) -> Result<Pczt> {
    let mut buf = vec![];
    std::fs::File::open(path)?.read_to_end(&mut buf)?;
    Pczt::parse(&buf).map_err(|e| anyhow!("failed to parse PCZT: {:?}", e))
}

/// The shielded sighash of a proven PCZT (V5 Orchard or V6 Ironwood), via the canonical signer
/// role, which handles both tx versions and verifies each signature it later applies.
fn shielded_sighash(pczt: &Pczt) -> Result<[u8; 32]> {
    let signer = HlSigner::new(pczt.clone())
        .map_err(|e| anyhow!("signer init (is the PCZT proven?): {:?}", e))?;
    Ok(signer.shielded_sighash())
}

// Which spends of a bundle this vault signs is `konclave_seal::spends::spends_to_sign`, the one
// rule konclave-wasm reads too: the spends still awaiting a signature, and a refusal for any spend
// that still carries `dummy_sk`.

/// Real Orchard-pool spends `(idx, alpha)` (empty for a pure-Ironwood tx).
fn orchard_spends(pczt: &Pczt) -> Result<Vec<(usize, [u8; 32])>> {
    let mut r = Ok(vec![]);
    LowSigner::new(pczt.clone())
        .sign_orchard_with(|_pczt, bundle, _| {
            r = spends_to_sign(bundle);
            Ok::<(), OErr>(())
        })
        .map_err(|e| anyhow!("orchard parse: {:?}", e))?;
    r.map_err(|e| anyhow!(e))
}

/// Real Ironwood-pool spends `(idx, alpha)` (empty for a pre-NU6.3 Orchard tx).
fn ironwood_spends(pczt: &Pczt) -> Result<Vec<(usize, [u8; 32])>> {
    let mut r = Ok(vec![]);
    LowSigner::new(pczt.clone())
        .sign_ironwood_with(|_pczt, bundle, _| {
            r = spends_to_sign(bundle);
            Ok::<(), OErr>(())
        })
        .map_err(|e| anyhow!("ironwood parse: {:?}", e))?;
    r.map_err(|e| anyhow!(e))
}

/// Which pool this transaction's FROST spends are in. A single Konclave send spends from one
/// pool; a mix (both pools with real spends) is rejected rather than risk mis-signing.
fn active_pool(pczt: &Pczt) -> Result<Pool> {
    let has_orchard = !orchard_spends(pczt)?.is_empty();
    let has_ironwood = !ironwood_spends(pczt)?.is_empty();
    match (has_orchard, has_ironwood) {
        (true, false) => Ok(Pool::Orchard),
        (false, true) => Ok(Pool::Ironwood),
        (false, false) => Err(anyhow!("no real shielded spends to sign in this PCZT")),
        (true, true) => Err(anyhow!(
            "mixed Orchard+Ironwood spends are not supported by this bridge"
        )),
    }
}

/// The `(action_index, alpha)` randomizers of the real spends the FROST ceremony must sign,
/// from whichever pool (Orchard pre-NU6.3, or Ironwood post-NU6.3) the tx spends from.
fn extract_randomizers(pczt: &Pczt) -> Result<Vec<(usize, [u8; 32])>> {
    match active_pool(pczt)? {
        Pool::Orchard => orchard_spends(pczt),
        Pool::Ironwood => ironwood_spends(pczt),
    }
}

fn extract(path: &str) -> Result<()> {
    let pczt = read_pczt(path)?;
    let sighash = shielded_sighash(&pczt)?;
    println!("SIGHASH {}", hex::encode(sighash));
    for (idx, alpha) in extract_randomizers(&pczt)? {
        println!("RANDOMIZER {} {}", idx, hex::encode(alpha));
    }
    Ok(())
}

/// Apply external redpallas signatures to the given spend action indices, returning the signed
/// PCZT. The signer role verifies each signature against the shielded sighash as it is applied
/// (a bad signature or an out-of-range index is an error, never a silently-wrong tx), and the
/// pool is resolved from the tx so an Orchard or an Ironwood send both work.
fn inject_sigs(pczt: Pczt, sigs: &[(usize, [u8; 64])]) -> Result<Pczt> {
    let pool = active_pool(&pczt)?;
    let mut signer = HlSigner::new(pczt).map_err(|e| anyhow!("signer init: {:?}", e))?;
    for (idx, sig) in sigs {
        let signature = redpallas::Signature::<SpendAuth>::from(*sig);
        let res = match pool {
            Pool::Orchard => signer.apply_orchard_signature(*idx, signature),
            Pool::Ironwood => signer.apply_ironwood_signature(*idx, signature),
        };
        res.map_err(|e| {
            anyhow::Error::new(SignatureRejected(format!(
                "apply {:?} signature at index {}: {:?}",
                pool, idx, e
            )))
        })?;
    }
    Ok(signer.finish())
}

// The exit status of `inject` when a signature was checked and refused; every other failure (the
// PCZT could not be read, the output could not be written) exits 1, so the caller can tell "this
// answer is wrong" from "the check did not run" without reading the error text.
use konclave_seal::spends::INJECT_EXIT_SIGNATURE_REJECTED as EXIT_SIGNATURE_REJECTED;

/// A signature that was checked against the transaction and refused.
#[derive(Debug)]
struct SignatureRejected(String);

impl std::fmt::Display for SignatureRejected {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for SignatureRejected {}

/// The wallet library refused a line's address for its ZIP 316 expiry (#1053). Carried as a type so
/// `main` can say it in the form the coordinator reads, instead of a debug string.
#[derive(Debug)]
struct ExpiredDestination(konclave_seal::build_status::DestinationExpired);

/// What `main` says for a build the wallet library refused for an address's expiry (#1053): the one
/// line the coordinator reads on stdout, and the status that tells it to read that line. Any other
/// failure is `None`, and ends as an ordinary error.
fn expired_report(e: &anyhow::Error) -> Option<(String, i32)> {
    let ExpiredDestination(d) = e.downcast_ref::<ExpiredDestination>()?;
    Some((
        d.to_line(),
        konclave_seal::build_status::BUILD_EXIT_DESTINATION_EXPIRED,
    ))
}

impl std::fmt::Display for ExpiredDestination {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        use konclave_seal::build_status::Expiry;
        let why = match self.0.expiry {
            Expiry::Expired => "has expired",
            Expiry::ExpiresTooSoon => "expires before this transaction would",
        };
        write!(f, "the address of line {} {why}", self.0.line + 1)
    }
}

impl std::error::Error for ExpiredDestination {}

/// The library's expiry refusal, as the one status the coordinator reads; `None` for every other
/// build error. Every variant of the library's reason is mapped, and one it adds later reads as an
/// expired address, because what it asks of the member is the same: a current address.
fn expired_destination<A, B, C, D, E, F>(
    e: &zcash_client_backend::data_api::error::Error<A, B, C, D, E, F>,
) -> Option<konclave_seal::build_status::DestinationExpired> {
    use konclave_seal::build_status::{DestinationExpired, Expiry};
    use zcash_client_backend::data_api::error::{AddressExpiryError as Why, Error as WalletErr};
    match e {
        WalletErr::RecipientAddressExpiry {
            payment_index,
            error,
        } => Some(DestinationExpired {
            line: *payment_index,
            expiry: match error {
                Why::ExpiryHeightConflict { .. } => Expiry::ExpiresTooSoon,
                _ => Expiry::Expired,
            },
        }),
        _ => None,
    }
}

fn inject(path: &str, out_path: &str, sigs: Vec<(usize, [u8; 64])>) -> Result<()> {
    let pczt = read_pczt(path)?;
    let signed = inject_sigs(pczt, &sigs)?;
    let bytes = signed
        .serialize()
        .map_err(|e| anyhow!("serialize signed PCZT: {:?}", e))?;
    std::fs::write(out_path, bytes)?;
    println!("wrote signed PCZT to {}", out_path);
    Ok(())
}

/// Build an unproven Orchard PCZT paying N recipients in one transaction: the one builder, for a
/// payroll and for a single payment (a payroll of one line). It mirrors what `zcash-devtool pczt
/// create` did (which only pays one) and extends it to a multi-payment ZIP 321 request.
#[allow(clippy::too_many_arguments)]
fn build_payroll(
    wallet: &str,
    account_uuid: &str,
    spec_path: &str,
    out: &str,
    network: &str,
    zip2009_permitted: bool,
    zip2009_from: Option<u32>,
    selection: Selection,
    single_change: bool,
) -> Result<()> {
    use std::str::FromStr;

    use rand10::{rand_core::UnwrapErr, rngs::SysRng};
    use serde::Deserialize;
    use uuid::Uuid;
    use zcash_address::ZcashAddress;
    use zcash_client_backend::data_api::{Account as _, WalletRead};
    use zcash_client_sqlite::{util::SystemClock, AccountUuid, WalletDb};
    use zcash_protocol::{
        consensus::Network,
        memo::{Memo, MemoBytes},
        value::Zatoshis,
    };
    use zip321::{Payment, TransactionRequest};

    #[derive(Deserialize)]
    struct SpecLine {
        address: String,
        value_zat: u64,
        #[serde(default)]
        memo: Option<String>,
    }

    let params = match network {
        "main" | "mainnet" => Network::MainNetwork,
        "test" | "testnet" => Network::TestNetwork,
        other => {
            return Err(anyhow!(
                "unknown network {other:?} (expected \"main\" or \"test\")"
            ))
        }
    };
    let db_path = format!("{}/data.sqlite", wallet.trim_end_matches('/'));
    let mut db = WalletDb::for_path(&db_path, params, SystemClock, UnwrapErr(SysRng))
        .map_err(|e| anyhow!("open wallet {db_path}: {e:?}"))?;

    let uuid = Uuid::from_str(account_uuid).map_err(|_| anyhow!("invalid account uuid"))?;
    let account = db
        .get_account(AccountUuid::from_uuid(uuid))
        .map_err(|e| anyhow!("get_account: {e:?}"))?
        .ok_or_else(|| anyhow!("account not found: {account_uuid}"))?;

    let lines: Vec<SpecLine> = serde_json::from_str(&std::fs::read_to_string(spec_path)?)?;
    if lines.is_empty() {
        return Err(anyhow!("payroll spec has no lines"));
    }

    let mut payments = Vec::with_capacity(lines.len());
    for (i, l) in lines.iter().enumerate() {
        let addr =
            ZcashAddress::from_str(&l.address).map_err(|_| anyhow!("line {i}: bad address"))?;
        let value = Zatoshis::from_u64(l.value_zat).map_err(|_| anyhow!("line {i}: bad value"))?;
        let memo = l
            .memo
            .as_ref()
            .map(|m| Memo::from_str(m))
            .transpose()?
            .map(MemoBytes::from);
        payments.push(
            Payment::new(addr, Some(value), memo, None, None, vec![])
                .map_err(|e| anyhow!("line {i}: {e:?}"))?,
        );
    }
    let request = TransactionRequest::new(payments).map_err(|e| anyhow!("request: {e:?}"))?;

    // The wallet's own target height is read BEFORE the rule is built (F5): the marginal fee is also
    // the dust and split threshold of the change strategy, so a rule that looked at the height
    // inside `fee_required` would disagree with its own threshold. The wallet's tip only rises, so
    // the height the proposal uses is never below this one; at the switch the build pays the
    // lower-height (legacy) fee, which a device accepts and the network relays.
    let confirmations = vault_confirmations();
    let (target, _anchor) = db
        .get_target_and_anchor_heights(confirmations.trusted())
        .map_err(|e| anyhow!("target height: {e:?}"))?
        .ok_or_else(|| anyhow!("the wallet has no block data: sync it first"))?;
    let marginal = marginal_for_build(
        matches!(params, Network::MainNetwork),
        u32::from(target),
        zip2009_permitted,
        zip2009_from,
    );
    let pczt = propose_and_build(
        &mut db,
        &params,
        account.id(),
        request,
        marginal,
        selection,
        single_change,
    )?;

    let bytes = pczt
        .serialize()
        .map_err(|e| anyhow!("serialize payroll PCZT: {:?}", e))?;
    std::fs::write(out, bytes)?;
    println!("wrote payroll PCZT ({} outputs) to {}", lines.len(), out);
    Ok(())
}

/// The proposal and the unproven PCZT a vault's build makes from a wallet, a request and a marginal
/// fee: the input selector, the spend policy, the confirmations and the change strategy live HERE
/// and nowhere else, so a test that drives this function drives what the coordinator builds.
fn propose_and_build<C, P, CL, R>(
    db: &mut zcash_client_sqlite::WalletDb<C, P, CL, R>,
    params: &P,
    account_id: zcash_client_sqlite::AccountUuid,
    request: zip321::TransactionRequest,
    marginal: u64,
    selection: Selection,
    single_change: bool,
) -> Result<Pczt>
where
    P: zcash_protocol::consensus::Parameters + Clone,
    zcash_client_sqlite::WalletDb<C, P, CL, R>:
        zcash_client_backend::data_api::WalletRead<
                Error = zcash_client_sqlite::error::SqliteClientError,
                AccountId = zcash_client_sqlite::AccountUuid,
            > + zcash_client_backend::data_api::WalletWrite
            + zcash_client_backend::data_api::InputSource<
                Error = zcash_client_sqlite::error::SqliteClientError,
                AccountId = zcash_client_sqlite::AccountUuid,
                NoteRef = zcash_client_sqlite::ReceivedNoteId,
            > + zcash_client_backend::data_api::WalletCommitmentTrees,
{
    use std::num::NonZeroUsize;

    use rand10::{rand_core::UnwrapErr, rngs::SysRng};
    use zcash_client_backend::{
        data_api::{
            error::Error as WalletErr,
            wallet::{
                create_pczt_from_proposal,
                input_selection::{GreedyInputSelector, SpendPolicy},
                propose_transfer,
            },
        },
        fees::{zip317::MultiOutputChangeStrategy, DustOutputPolicy, SplitPolicy},
        wallet::OvkPolicy,
    };
    use zcash_client_sqlite::util::SystemClock;
    use zcash_protocol::{value::Zatoshis, ShieldedPool};

    let confirmations = vault_confirmations();
    let fee_rule = build_fee_rule(marginal)?;
    let change_strategy = MultiOutputChangeStrategy::new(
        fee_rule,
        None,
        ShieldedPool::Orchard,
        DustOutputPolicy::default(),
        // The vault keeps up to CHANGE_SPLIT_MAX notes of at least 0.1 ZEC (parallel spends)
        // unless the coordinator asks for one change output, which it does only when that split
        // would take the transaction past what the vault can sign.
        if single_change {
            SplitPolicy::single_output()
        } else {
            // How many change outputs the builder may make is konclave-seal's number (no device
            // check reads it yet).
            SplitPolicy::with_min_output_value(
                NonZeroUsize::new(konclave_seal::proposal::CHANGE_SPLIT_MAX).unwrap(),
                Zatoshis::from_u64(10_000_000).unwrap(),
            )
        },
    );
    // The same call for both orders: only the selector differs (selection.rs).
    macro_rules! propose {
        ($selector:expr) => {
            propose_transfer(
                db,
                params,
                account_id,
                &$selector,
                &change_strategy,
                request,
                confirmations,
                &SpendPolicy::default(),
                None,
                // proposed_version: None -> build at the version implied by the target height (V6
                // from NU6.3/Ironwood onward), so the pool is resolved from consensus, not here.
                None,
            )
            .map_err(|e: WalletErr<_, std::convert::Infallible, _, _, _, _>| {
                anyhow!("propose_transfer: {e:?}")
            })?
        };
    }
    let proposal = match selection {
        Selection::Largest => propose!(selection::LargestFirstSelector::new()),
        Selection::Oldest => propose!(GreedyInputSelector::new()),
    };

    // `None` expiry (the caller syncs before building) and the DEFAULT Orchard-pool padding; the
    // pool (Orchard pre-NU6.3, Ironwood post-NU6.3) is resolved from consensus at the target height.
    // The final arg changed from an orchard `BundleType` to `BundlePadding` in the Ironwood line
    // (backend 0.24); DEFAULT preserves the previous behavior.
    create_pczt_from_proposal(
        db,
        params,
        &SystemClock,
        &mut UnwrapErr(SysRng),
        account_id,
        OvkPolicy::Sender,
        &proposal,
        None,
        zcash_primitives::transaction::builder::BundlePadding::DEFAULT,
    )
    .map_err(
        |e: WalletErr<_, _, std::convert::Infallible, _, std::convert::Infallible, _>| {
            match expired_destination(&e) {
                Some(d) => anyhow::Error::new(ExpiredDestination(d)),
                None => anyhow!("create_pczt_from_proposal: {e:?}"),
            }
        },
    )
}

fn main() -> Result<()> {
    match Cli::parse().cmd {
        Cmd::Extract { pczt } => extract(&pczt),
        Cmd::InjectStatuses => {
            println!("{{\"signature_rejected\":{EXIT_SIGNATURE_REJECTED}}}");
            Ok(())
        }
        Cmd::Inject { pczt, out, sig } => match inject(&pczt, &out, sig) {
            Err(e) if e.downcast_ref::<SignatureRejected>().is_some() => {
                eprintln!("Error: {e:#}");
                std::process::exit(EXIT_SIGNATURE_REJECTED);
            }
            other => other,
        },
        Cmd::BuildPayroll {
            wallet,
            account,
            spec,
            out,
            network,
            zip2009_permitted,
            zip2009_from,
            selection,
            single_change,
        } => build_payroll(
            &wallet,
            &account,
            &spec,
            &out,
            &network,
            zip2009_permitted,
            zip2009_from,
            selection,
            single_change,
        )
        .inspect_err(|e| {
            if let Some((line, status)) = expired_report(e) {
                println!("{line}");
                eprintln!("Error: {e:#}");
                std::process::exit(status);
            }
        }),
    }
}

// Destructive tests for the fund-critical FROST<->PCZT bridge, closing security-audit item C6.
// The fixtures under tests/vectors/ are REAL proven Orchard PCZTs from mainnet ceremonies (the
// DKG-vault send `aab00f90...` and the funding send `7f8e59bb...`), with the FROST signatures that
// were actually broadcast. They pin the sighash, the per-spend randomizers, and byte-for-byte
// reproduction of the signed PCZT - so a regression in extraction or injection cannot pass silently.
#[cfg(test)]
mod tests {
    use super::*;

    // A REAL Ironwood (NU6.3 / V6) FROST vector, produced by a 2-of-3 ceremony on testnet: a
    // proven PCZT with four real Ironwood spends, and a genuine aggregate signature for the spend
    // at action index 0 (the signed vector applies that one signature). This is the post-NU6.3
    // replacement for the pre-Ironwood Orchard (v1 PCZT) vectors; see
    // temp/IRONWOOD-PRODUCTIZATION-PLAN.md for how the clean cut at activation is sequenced.
    const IW_PROVEN: &[u8] = include_bytes!("../tests/vectors/ironwood_single_spend.proven.pczt");
    const IW_SIGNED: &[u8] = include_bytes!("../tests/vectors/ironwood_single_spend.signed.pczt");
    const IW_SIG0: &[u8] = include_bytes!("../tests/vectors/ironwood_single_spend.sig0.raw");

    /// #870: the vault's build asks ZIP 315's confirmation counts by name, and the library's default
    /// is still those same counts: a library update that moves either fails here instead of moving
    /// the vault's anchor depth unnoticed.
    #[test]
    fn the_vault_asks_zip_315s_confirmations_and_the_library_default_has_not_moved() {
        use zcash_client_backend::data_api::wallet::ConfirmationsPolicy;
        let ours = vault_confirmations();
        assert_eq!(ours.trusted().get(), 3, "the wallet's own change");
        assert_eq!(ours.untrusted().get(), 10, "notes received from others");
        assert_eq!(
            ours,
            ConfirmationsPolicy::default(),
            "zcash_client_backend's default moved: decide whether the vault follows (#870)"
        );
        // The build reads the named policy, not the library's default.
        let src = include_str!("main.rs");
        let body = &src[src.find("fn build_payroll(").unwrap()..src.find("#[cfg(test)]").unwrap()];
        assert!(body.contains("vault_confirmations()"));
        assert!(!body.contains(concat!("ConfirmationsPolicy::", "default()")));
        // The app says the same counts (ui/src/api.ts, the "waiting for confirmations" line): one
        // rule, so the screen cannot keep a number the build no longer asks.
        let ui = include_str!("../../ui/src/api.ts");
        assert!(ui.contains(&format!(
            "CONFIRMATIONS_TRUSTED = {TRUSTED_CONFIRMATIONS}\n"
        )));
        assert!(ui.contains(&format!(
            "CONFIRMATIONS_UNTRUSTED = {UNTRUSTED_CONFIRMATIONS}\n"
        )));
    }

    fn parse(bytes: &[u8]) -> Pczt {
        Pczt::parse(bytes).expect("fixture is a valid PCZT")
    }
    fn sig64(bytes: &[u8]) -> [u8; 64] {
        bytes.try_into().expect("fixture signature is 64 bytes")
    }

    #[test]
    fn parse_sig_accepts_index_and_hex() {
        let (idx, sig) = parse_sig(&format!("1:{}", "ab".repeat(64))).unwrap();
        assert_eq!(idx, 1);
        assert_eq!(sig, [0xabu8; 64]);
    }

    #[test]
    fn parse_sig_rejects_malformed() {
        assert!(parse_sig("nocolon").is_err()); // missing ':'
        assert!(parse_sig("x:abcd").is_err()); // non-numeric index
        assert!(parse_sig("0:zz").is_err()); // non-hex signature
        assert!(parse_sig(&format!("0:{}", "ab".repeat(10))).is_err()); // wrong length (20 != 64 bytes)
    }

    #[test]
    fn ironwood_tx_is_detected_as_ironwood_pool() {
        assert_eq!(active_pool(&parse(IW_PROVEN)).unwrap(), Pool::Ironwood);
    }

    /// The proven Ironwood fixture with its consensus branch rewritten to NU7's (0x77190AD9). The branch id
    /// sits once in the PCZT's global section, as a postcard varint (5 bytes for either id), so the
    /// patch changes no length. The proofs and the signatures do not depend on it; the sighash does.
    fn as_nu7(bytes: &[u8]) -> Vec<u8> {
        let nu7 = [0xd9, 0x95, 0xe4, 0xb8, 0x07];
        let at = nu6_3_branch_at(bytes);
        [&bytes[..at], &nu7[..], &bytes[at + 5..]].concat()
    }

    /// Where the NU6.3 branch id (a 5-byte postcard varint) sits in a fixture. It
    /// occurs once, in the global section.
    fn nu6_3_branch_at(bytes: &[u8]) -> usize {
        let nu6_3 = [0xdb, 0xac, 0x94, 0xbd, 0x03];
        let at: Vec<usize> = bytes
            .windows(5)
            .enumerate()
            .filter(|(_, w)| *w == nu6_3)
            .map(|(i, _)| i)
            .collect();
        assert_eq!(
            at.len(),
            1,
            "the NU6.3 branch id occurs once in the fixture"
        );
        at[0]
    }

    #[test]
    fn an_nu7_pczt_has_the_sighash_the_stable_crate_computes_and_it_commits_to_the_branch() {
        let nu6_3 = shielded_sighash(&parse(IW_PROVEN)).unwrap();
        let nu7 = shielded_sighash(&parse(&as_nu7(IW_PROVEN))).unwrap();
        assert_ne!(nu6_3, nu7, "the branch id is hashed into the sighash");
        // The ORACLE for the device's own recompute: konclave-wasm's test of the same name holds this
        // literal too, so the two implementations meet on one value.
        assert_eq!(
            hex::encode(nu7),
            "9b869f2332ef5a0d8e987612e9bdbe67275a6fdc1d742b77b929d4bbb0a0601d"
        );
    }

    #[test]
    fn the_nu8_builder_vector_has_the_sighash_the_device_checks() {
        // konclave-wasm/tests/nu8_builder_vector.rs holds the same literal (vectors/nu8_builder.json):
        // the signer built on this release's crates and the device meet on one value.
        let bytes = include_bytes!("../../konclave-wasm/tests/vectors/nu8_builder.pczt");
        let pczt = parse(bytes);
        assert_eq!(
            *pczt.global().consensus_branch_id(),
            0x42e1_3092,
            "an NU8 transaction"
        );
        assert_eq!(
            hex::encode(shielded_sighash(&pczt).unwrap()),
            "027c2cb932828ac06b14b6a64cf6de768b658b5517e3cc17f308785b76882f69"
        );
    }

    #[test]
    fn extract_ironwood_sighash_and_randomizers() {
        let pczt = parse(IW_PROVEN);
        assert_eq!(
            hex::encode(shielded_sighash(&pczt).unwrap()),
            "332de126200c22131337474ae50367218ec87815c23d297dcdc8278ecb8903b0",
        );
        let r = extract_randomizers(&pczt).unwrap();
        assert_eq!(r.len(), 4, "four real Ironwood spends");
        assert_eq!(r[0].0, 0);
        assert_eq!(
            hex::encode(r[0].1),
            "63267dad44b3621cd5246056295def55bd012cb053de4ba7af406e35d4ba4734",
        );
        assert_eq!(r[3].0, 3);
        assert_eq!(
            hex::encode(r[3].1),
            "cf92a74546950873969d7540a65ccaaaf849f73f62ca7ae50ccab671cb023512",
        );
    }

    #[test]
    fn inject_reproduces_signed_ironwood_pczt() {
        let signed = inject_sigs(parse(IW_PROVEN), &[(0, sig64(IW_SIG0))]).unwrap();
        assert_eq!(
            signed.serialize().unwrap().as_slice(),
            IW_SIGNED,
            "injecting the aggregate signature must reproduce the exact signed PCZT",
        );
    }

    /// The proven Ironwood fixture with `Global.tx_modifiable` set to `flags`. The fixture carries 0,
    /// which is what an IO Finalizer leaves, so a test of the Signer's update needs the bits set first.
    /// The flags are a raw byte after the branch id, the optional lock time, the expiry height and the
    /// coin type (postcard varints), so the patch changes no length.
    fn with_tx_modifiable(bytes: &[u8], flags: u8) -> Vec<u8> {
        let mut at = nu6_3_branch_at(bytes) + 5;
        let skip_varint = |at: &mut usize| {
            while bytes[*at] & 0x80 != 0 {
                *at += 1;
            }
            *at += 1;
        };
        if bytes[at] == 1 {
            at += 1;
            skip_varint(&mut at); // fallback_lock_time
        } else {
            at += 1;
        }
        skip_varint(&mut at); // expiry_height
        skip_varint(&mut at); // coin_type
        let mut out = bytes.to_vec();
        out[at] = flags;
        assert_eq!(
            *parse(&out).global().tx_modifiable(),
            flags,
            "the patched byte is the flags field"
        );
        out
    }

    /// ZIP 374: "Having produced a signature, the Signer MUST update `Global.tx_modifiable` as
    /// specified in that field's description." A shielded signature commits to every input and
    /// output, so bits 0 (transparent inputs), 1 (transparent outputs) and 7 (shielded) go to 0. Bit
    /// 2 (a SIGHASH_SINGLE input is present) is not a Signer's to clear and stays as it was.
    #[test]
    fn inject_clears_the_modifiable_flags_zip_374_asks_a_signer_to_clear() {
        let all = 0b1000_0111;
        let signed = inject_sigs(
            parse(&with_tx_modifiable(IW_PROVEN, all)),
            &[(0, sig64(IW_SIG0))],
        )
        .unwrap();
        let global = signed.global();
        assert!(!global.inputs_modifiable(), "bit 0");
        assert!(!global.outputs_modifiable(), "bit 1");
        assert!(!global.shielded_modifiable(), "bit 7");
        assert!(global.has_sighash_single(), "bit 2 is left alone");
        assert_eq!(*global.tx_modifiable(), 0b0000_0100);
    }

    #[test]
    fn inject_rejects_out_of_range_index() {
        let err = inject_sigs(parse(IW_PROVEN), &[(99, sig64(IW_SIG0))]);
        assert!(err.is_err(), "an action index past the end must fail");
    }

    #[test]
    fn inject_rejects_wrong_signature() {
        // A validly-shaped but incorrect signature must be rejected as it is applied,
        // not silently written into a broken transaction.
        let err = inject_sigs(parse(IW_PROVEN), &[(0, [0u8; 64])]);
        assert!(err.is_err(), "a signature that does not verify must fail");
    }

    /// The caller tells "this answer is wrong" from "the check did not run" by the exit status, so a
    /// refused signature or index must carry the marker that selects it, and a PCZT that cannot be
    /// read must not.
    #[test]
    fn a_refused_signature_is_told_apart_from_a_check_that_did_not_run() {
        for sigs in [vec![(0, [0u8; 64])], vec![(99, sig64(IW_SIG0))]] {
            let err = inject_sigs(parse(IW_PROVEN), &sigs).unwrap_err();
            assert!(err.downcast_ref::<SignatureRejected>().is_some(), "{err:#}");
        }
        let unread = inject("/nonexistent/konclave.pczt", "/nonexistent/out", vec![]).unwrap_err();
        assert!(unread.downcast_ref::<SignatureRejected>().is_none());
    }

    // A wallet-controlled ZERO-VALUE spend that still awaits a signature. Derived from
    // `ironwood_single_spend.proven.pczt` by setting action 1's spend value to 0, so it differs
    // from the real vector in exactly the one field under test and nothing else.
    //
    // This shape is not synthetic in the wild: post-NU6.3 the builder pairs a requested spend or
    // output with a fabricated zero-valued counterpart under the cross-address restriction, and
    // that counterpart is WALLET-CONTROLLED - ours to sign, not a protocol padding dummy. The
    // padding dummy is the one carrying `dummy_sk`, and the IO Finalizer signs and clears it, so
    // it arrives here with `spend_auth_sig == Some`. This one arrives with `None`.
    //
    // librustzcash states the rule (`zcash_client_backend/src/data_api/wallet.rs`): an action
    // needs a signature "if and only if its spend requires one: this covers both the requested
    // real spends and the wallet-controlled zero-value spends [...] Protocol padding dummies are
    // pre-signed and cleared by the IO Finalizer, so they are excluded by this check."
    const IW_ZERO_VALUE: &[u8] =
        include_bytes!("../tests/vectors/ironwood_zero_value_spend.proven.pczt");

    #[test]
    fn a_zero_value_spend_awaiting_a_signature_is_collected() {
        // The regression this guards: selecting by `value != 0` skips this spend, nobody signs it,
        // and the failure surfaces far away as `MissingSpendAuthSig` at extract (#86). Selecting by
        // "does it still need a signature" is what upstream `zcash-sign` switched to for Ironwood
        // (frost-tools #592).
        let r = extract_randomizers(&parse(IW_ZERO_VALUE)).unwrap();
        let indices: Vec<usize> = r.iter().map(|(i, _)| *i).collect();
        assert_eq!(
            indices,
            vec![0, 1, 2, 3],
            "every unsigned spend must be collected, including the zero-value one at index 1",
        );
    }

    #[test]
    fn an_already_signed_spend_is_not_collected() {
        // The other half: the discriminator must not become "collect everything". A spend the IO
        // Finalizer (or an earlier signer) already authorized carries a signature and is skipped -
        // which is what keeps a protocol padding dummy out of the ceremony.
        let signed = inject_sigs(parse(IW_PROVEN), &[(0, sig64(IW_SIG0))]).unwrap();
        let r = extract_randomizers(&signed).unwrap();
        let indices: Vec<usize> = r.iter().map(|(i, _)| *i).collect();
        assert_eq!(
            indices,
            vec![1, 2, 3],
            "action 0 now carries a signature and must not be collected again",
        );
    }

    // `ironwood_single_spend.proven.pczt` with `dummy_sk` set on action 1 and nothing else
    // changed (the bytes after action 1's `alpha` read `zip32_derivation: None, dummy_sk: None`;
    // the second became `Some(sk)`). Action 1 is a spend the vault signs; the key left on it is
    // what a padding dummy carries before the IO Finalizer signs and clears it.
    // konclave-wasm carries the identical file.
    const IW_DUMMY_SK: &[u8] =
        include_bytes!("../tests/vectors/ironwood_dummy_sk_spend.proven.pczt");

    #[test]
    fn a_spend_still_carrying_dummy_sk_is_refused() {
        // "Signers MUST reject PCZTs that contain `dummy_sk` values" (pczt, orchard). It awaits a
        // signature like a real spend, so the predicate alone collected it.
        let err = extract_randomizers(&parse(IW_DUMMY_SK))
            .unwrap_err()
            .to_string();
        assert!(err.contains("dummy_sk"), "{err}");
    }

    // `ironwood_single_spend.signed.pczt` with `dummy_sk` set on action 0, the action that
    // already carries its signature, and nothing else changed. konclave-wasm carries the
    // identical file.
    const IW_DUMMY_SK_SIGNED: &[u8] =
        include_bytes!("../tests/vectors/ironwood_dummy_sk_signed.pczt");

    #[test]
    fn a_signed_spend_still_carrying_dummy_sk_is_refused_too() {
        // The specification refuses the PCZT, not the spend: a key left on an action that is
        // already signed is refused as well, though that action would not join the ceremony.
        let err = extract_randomizers(&parse(IW_DUMMY_SK_SIGNED))
            .unwrap_err()
            .to_string();
        assert!(err.contains("dummy_sk"), "{err}");
    }

    /// The REAL NU7 vector (testnet, 2026-10-26, a throwaway wallet's own 0.1 TAZ self-payment: public
    /// data only), built and proven by the patched `zcash-devtool` while the testnet was past NU7. The
    /// signer reads it with the branch id of NU7, and the device's hand-written ZIP 244 recompute and the
    /// `pczt` crate's agree on its sighash. What this does NOT prove: that a node accepts a transaction
    /// signed over this digest (needs a signed broadcast on testnet; the devtool's own `pczt sign` does
    /// not sign Ironwood spends, so there was no independent signature to verify here). The pinned hex
    /// is what both produced on the day, to catch a drift in either.
    #[test]
    fn a_real_nu7_pczt_reads_the_same_in_the_signer_and_on_the_device() {
        const PROVEN: &[u8] = include_bytes!("../tests/vectors/nu7_testnet.proven.pczt");
        let proven = parse(PROVEN);
        assert_eq!(*proven.global().consensus_branch_id(), 0x7719_0ad9);
        assert_eq!(
            extract_randomizers(&proven).unwrap().len(),
            1,
            "one real spend"
        );
        let sighash = shielded_sighash(&proven).unwrap();
        assert_eq!(
            sighash,
            konclave_wasm::pczt_bridge::shielded_sighash(&proven).unwrap(),
            "the signer and the device disagree on a real NU7 transaction"
        );
        assert_eq!(
            hex::encode(sighash),
            "e7002fa86ed26a033d10bbcb25dc19fd3daf0dd64c5b4028ac9af83092bd8392"
        );
    }

    // F2 part 1 for the builder. The oracle is written here: literal heights and `5_000 * max(2, n)` /
    // `1_000 * max(2, n)`; nothing is read from the table or from the function under test.
    #[test]
    fn the_rule_a_build_gets_charges_the_literal_fee_at_each_side_of_the_switch() {
        use zcash_primitives::transaction::fees::FeeRule as _;
        use zcash_protocol::consensus::Network::MainNetwork as Main;
        for n in 1..=8usize {
            for (target, permitted, from, per_action) in [
                (3_589_999u32, true, Some(3_590_000u32), 5_000u64),
                (3_590_000, true, Some(3_590_000), 1_000),
                (3_590_000, false, Some(3_590_000), 5_000),
                (3_590_000, true, None, 5_000),
                (3_599_999, true, Some(3_600_000), 5_000),
                (3_600_000, true, Some(3_600_000), 1_000),
            ] {
                let rule =
                    build_fee_rule(marginal_for_build(true, target, permitted, from)).unwrap();
                let fee = rule
                    .fee_required(&Main, target.into(), [], [], 0, 0, n, 0)
                    .unwrap();
                assert_eq!(
                    u64::from(fee),
                    per_action * (n.max(2) as u64),
                    "n={n} target={target} permitted={permitted} from={from:?}"
                );
            }
        }
    }

    // M1: the dispatch in `main` hands the flags to `build_payroll` as they were parsed, and not a
    // constant: the flag a member's vault was permitted by must reach the decision, and the note
    // order the coordinator asked for must reach the build.
    #[test]
    fn main_hands_the_parsed_flags_to_the_build() {
        let src = include_str!("main.rs");
        let body = &src[src.find("fn main() -> Result<()>").unwrap()
            ..src.find("// Destructive tests").unwrap()];
        let flat: String = body.split_whitespace().collect();
        assert!(
            flat.contains("zip2009_permitted,zip2009_from,selection,single_change,}=>build_payroll(&wallet,&account,&spec,&out,&network,zip2009_permitted,zip2009_from,selection,single_change,)"),
            "{flat}"
        );
    }

    #[test]
    fn a_testnet_build_never_uses_the_permission() {
        assert_eq!(marginal_for_build(false, 3_600_000, true, Some(0)), 5_000);
    }

    #[test]
    fn the_permission_arrives_on_the_command_line_and_defaults_to_legacy() {
        let base = [
            "konclave-signer",
            "build-payroll",
            "--wallet",
            "w",
            "--account",
            "a",
            "--spec",
            "s",
            "--out",
            "o",
        ];
        let get = |extra: &[&str]| match Cli::try_parse_from(base.iter().chain(extra)).unwrap().cmd
        {
            Cmd::BuildPayroll {
                zip2009_permitted,
                zip2009_from,
                network,
                ..
            } => (zip2009_permitted, zip2009_from, network),
            _ => unreachable!(),
        };
        assert_eq!(get(&[]), (false, None, "main".into()));
        assert_eq!(
            get(&["--zip2009-permitted", "--zip2009-from", "3590000"]),
            (true, Some(3_590_000), "main".into())
        );
        assert!(Cli::try_parse_from(base.iter().chain(&["--zip2009-from", "x"])).is_err());
    }

    #[test]
    fn build_payroll_hands_the_permission_to_the_decision_and_nothing_else_decides() {
        // Source scan: the wallet's marginal comes from `marginal_for_build` over the two flags, and
        // the rule from `build_fee_rule`; no other path to a marginal exists in this file.
        let src = include_str!("main.rs");
        let body = &src[src.find("fn build_payroll(").unwrap()..src.find("fn main()").unwrap()];
        let flat: String = body.split_whitespace().collect();
        assert!(flat.contains("marginal_for_build(matches!(params,Network::MainNetwork),u32::from(target),zip2009_permitted,zip2009_from,)"));
        assert!(flat.contains("build_fee_rule(marginal)"));
    }
}

// Which notes a build spends: the fewest, the largest first, whatever smaller notes the vault
// received earlier. Driven through `propose_and_build`, the builder the coordinator runs, against the
// library's own wallet test harness (a real sqlite wallet, fake compact blocks, Ironwood active). The
// cap itself is the coordinator's (`build_within_cap` and its tests in orchestrator/src/send.rs).
#[cfg(test)]
mod note_order {
    use super::*;
    use std::str::FromStr;
    use zcash_client_backend::data_api::testing::{
        orchard::OrchardPoolTester, pool::ShieldedPoolTester, AddressType, FakeCompactOutput,
        IronwoodFvk, TestBuilder,
    };
    use zcash_client_backend::data_api::Account as _;
    use zcash_client_sqlite::testing::{db::TestDbFactory, BlockCache};
    use zcash_primitives::block::BlockHash;
    use zcash_protocol::{consensus::BlockHeight, local_consensus::LocalNetwork, value::Zatoshis};

    /// What `funding_check` builds at: always the legacy marginal fee (F3, `orchestrator/src/send.rs`).
    const PROBE_MARGINAL: u64 = 5_000;
    /// A small payment a vault receives (0.0001 ZEC).
    const SMALL_NOTE: u64 = 10_000;
    const ZEC: u64 = 100_000_000;

    fn network(nu7: bool) -> LocalNetwork {
        let at = BlockHeight::from_u32(100_000);
        LocalNetwork {
            nu6: Some(at),
            nu6_1: Some(at),
            nu6_2: Some(at),
            nu6_3: Some(at),
            nu7: nu7.then_some(at),
            ..TestBuilder::<(), ()>::DEFAULT_NETWORK
        }
    }

    /// One block of the vault's history: notes of these values, Ironwood unless `orchard`, to the
    /// external address unless `change`.
    #[derive(Clone)]
    struct Block {
        values: Vec<u64>,
        orchard: bool,
        change: bool,
    }

    fn small_notes(n: usize) -> Block {
        Block {
            values: vec![SMALL_NOTE; n],
            orchard: false,
            change: false,
        }
    }

    fn notes(values: &[u64]) -> Block {
        Block {
            values: values.to_vec(),
            orchard: false,
            change: false,
        }
    }

    struct Wallet {
        blocks: Vec<Block>,
        /// Empty blocks after the last one (10 makes every note spendable).
        confirmations: u32,
        /// Blocks appended after the confirmations (not yet spendable).
        recent: Vec<Block>,
        nu7: bool,
        /// The notes arrive at another address of the vault's key than its first one.
        other_address: bool,
    }

    impl Wallet {
        fn of(blocks: Vec<Block>) -> Self {
            Wallet {
                blocks,
                confirmations: UNTRUSTED_CONFIRMATIONS,
                recent: vec![],
                nu7: false,
                other_address: false,
            }
        }
    }

    /// Builds a payment of `lines` x `pay` from the wallet in the given order.
    fn build(w: &Wallet, lines: usize, pay: u64, selection: Selection) -> Result<Pczt, String> {
        build_with(w, lines, pay, selection, false)
    }

    fn build_with(
        w: &Wallet,
        lines: usize,
        pay: u64,
        selection: Selection,
        single_change: bool,
    ) -> Result<Pczt, String> {
        let lines = vec![Line::to_outside(pay, None); lines];
        build_lines(w, &lines, selection, single_change).map(|(p, _)| p)
    }

    /// One payment line: its value, its memo and whether it pays the vault itself.
    #[derive(Clone)]
    struct Line {
        pay: u64,
        memo: Option<&'static str>,
        to_vault: bool,
        /// The outside address carries a ZIP 316 expiry height this many blocks from the chain
        /// tip (negative: already passed).
        expires_in: Option<i32>,
        /// The outside address, when it is not the stand-in one.
        to: Option<&'static str>,
    }

    impl Line {
        fn to_outside(pay: u64, memo: Option<&'static str>) -> Self {
            Line {
                pay,
                memo,
                to_vault: false,
                expires_in: None,
                to: None,
            }
        }
    }

    /// Builds the payment `lines` describe from the wallet, with the builder the coordinator runs
    /// (`propose_and_build`), and returns it with the wallet's viewing key.
    fn build_lines(
        w: &Wallet,
        lines: &[Line],
        selection: Selection,
        single_change: bool,
    ) -> Result<(Pczt, orchard::keys::FullViewingKey), String> {
        build_lines_err(w, lines, selection, single_change).map_err(|e| e.to_string())
    }

    /// [`build_lines`], with the builder's error as it is, for a test that reads its type.
    fn build_lines_err(
        w: &Wallet,
        lines: &[Line],
        selection: Selection,
        single_change: bool,
    ) -> anyhow::Result<(Pczt, orchard::keys::FullViewingKey)> {
        build_lines_at(w, lines, selection, single_change, PROBE_MARGINAL)
    }

    /// [`build_lines_err`] at a marginal fee of the caller's choice: the send's own build, where
    /// the probe always builds at [`PROBE_MARGINAL`].
    fn build_lines_at(
        w: &Wallet,
        lines: &[Line],
        selection: Selection,
        single_change: bool,
        marginal: u64,
    ) -> anyhow::Result<(Pczt, orchard::keys::FullViewingKey)> {
        let mut st = TestBuilder::new()
            .with_network(network(w.nu7))
            .with_data_store_factory(TestDbFactory::default())
            .with_block_cache(BlockCache::new())
            .with_account_from_sapling_activation(BlockHash([0; 32]))
            .build();
        let ofvk = st.test_account_orchard().unwrap().clone();
        let ifvk = IronwoodFvk(ofvk.clone());
        let account_id = st.test_account().unwrap().id();
        let mut heights: Vec<BlockHeight> = vec![];
        macro_rules! add {
            ($b:expr) => {{
                let b: &Block = $b;
                let scope = if b.change {
                    AddressType::Internal
                } else if w.other_address {
                    AddressType::DiversifiedExternal(orchard::keys::DiversifierIndex::from(7u32))
                } else {
                    AddressType::DefaultExternal
                };
                let h = if b.orchard {
                    let outs: Vec<_> = b
                        .values
                        .iter()
                        .map(|v| {
                            FakeCompactOutput::new(
                                ofvk.clone(),
                                scope,
                                Zatoshis::const_from_u64(*v),
                            )
                        })
                        .collect();
                    st.generate_next_block_multi(&outs).0
                } else {
                    let outs: Vec<_> = b
                        .values
                        .iter()
                        .map(|v| {
                            FakeCompactOutput::new(
                                ifvk.clone(),
                                scope,
                                Zatoshis::const_from_u64(*v),
                            )
                        })
                        .collect();
                    st.generate_next_block_multi(&outs).0
                };
                heights.push(h);
            }};
        }
        for b in &w.blocks {
            add!(b);
        }
        for _ in 0..w.confirmations {
            heights.push(st.generate_empty_block().0);
        }
        for b in &w.recent {
            add!(b);
        }
        let (first, count) = (heights[0], heights.len());
        st.scan_cached_blocks(first, count);

        let outside = OrchardPoolTester::sk_default_address(&OrchardPoolTester::sk(&[0xf5; 32]));
        let vault = zcash_client_backend::address::UnifiedAddress::from_receivers(
            Some(ofvk.address_at(0u32, orchard::keys::Scope::External)),
            None,
            None,
            None,
            None,
        )
        .unwrap();
        let payments = lines
            .iter()
            .map(|line| {
                let to = if line.to_vault {
                    vault.to_zcash_address(zcash_protocol::consensus::Parameters::network_type(
                        st.network(),
                    ))
                } else if let Some(n) = line.expires_in {
                    let tip = *heights.last().unwrap();
                    let at = BlockHeight::from_u32((u32::from(tip) as i64 + n as i64) as u32);
                    let receiver = match &outside {
                        zcash_client_backend::address::Address::Unified(ua) => {
                            *ua.orchard().unwrap()
                        }
                        _ => unreachable!("the outside address is unified"),
                    };
                    zcash_client_backend::address::UnifiedAddress::from_receivers(
                        Some(receiver),
                        None,
                        None,
                        Some(at),
                        None,
                    )
                    .unwrap()
                    .to_zcash_address_revision(
                        zcash_protocol::consensus::Parameters::network_type(st.network()),
                        zcash_address::unified::Revision::R2,
                    )
                    .unwrap()
                } else if let Some(to) = line.to {
                    to.parse::<zcash_address::ZcashAddress>().unwrap()
                } else {
                    outside.to_zcash_address(st.network())
                };
                let memo = line.memo.map(|m| {
                    zcash_protocol::memo::MemoBytes::from(
                        zcash_protocol::memo::Memo::from_str(m).unwrap(),
                    )
                });
                zip321::Payment::new(
                    to,
                    Some(Zatoshis::from_u64(line.pay).unwrap()),
                    memo,
                    None,
                    None,
                    vec![],
                )
                .unwrap()
            })
            .collect();
        let request = zip321::TransactionRequest::new(payments).unwrap();
        let params = network(w.nu7);
        propose_and_build(
            st.wallet_mut().db_mut(),
            &params,
            account_id,
            request,
            marginal,
            selection,
            single_change,
        )
        .map(|p| (p, ofvk))
    }

    /// `main`'s answer for an expired address is the coordinator's reader in reverse: the line it
    /// prints parses back to the same refusal, with the status that says to read it, also through
    /// a context; any other failure has no answer and ends as an ordinary error.
    #[test]
    fn main_reports_an_expired_destination_in_the_form_the_coordinator_reads() {
        use konclave_seal::build_status::{
            DestinationExpired, Expiry, BUILD_EXIT_DESTINATION_EXPIRED,
        };
        for d in [
            DestinationExpired {
                line: 3,
                expiry: Expiry::Expired,
            },
            DestinationExpired {
                line: 1,
                expiry: Expiry::ExpiresTooSoon,
            },
        ] {
            for e in [
                anyhow::Error::new(ExpiredDestination(d)),
                anyhow::Error::new(ExpiredDestination(d)).context("building the payroll"),
            ] {
                let (line, status) = expired_report(&e).expect("an expired address is reported");
                assert_eq!(status, BUILD_EXIT_DESTINATION_EXPIRED);
                assert_eq!(DestinationExpired::from_stdout(&line), Some(d));
            }
        }
        assert!(expired_report(&anyhow::anyhow!("insufficient funds")).is_none());
    }

    /// The refusal a build of these lines ends with, read the way `main` reads it.
    fn expired_line(lines: &[Line]) -> Option<konclave_seal::build_status::DestinationExpired> {
        let w = Wallet::of(vec![notes(&[ZEC])]);
        match build_lines_err(&w, lines, Selection::Largest, false) {
            Ok(_) => None,
            Err(e) => e.downcast_ref::<ExpiredDestination>().map(|d| d.0),
        }
    }

    fn line_expiring(n: i32) -> Line {
        Line {
            expires_in: Some(n),
            ..Line::to_outside(ZEC / 100, None)
        }
    }

    #[test]
    fn an_expired_address_is_refused_by_its_line() {
        use konclave_seal::build_status::{DestinationExpired, Expiry};
        assert_eq!(
            expired_line(&[line_expiring(-5)]),
            Some(DestinationExpired {
                line: 0,
                expiry: Expiry::Expired,
            })
        );
    }

    #[test]
    fn an_address_that_expires_before_the_transaction_is_refused_by_its_line() {
        use konclave_seal::build_status::{DestinationExpired, Expiry};
        assert_eq!(
            expired_line(&[line_expiring(2)]),
            Some(DestinationExpired {
                line: 0,
                expiry: Expiry::ExpiresTooSoon,
            })
        );
    }

    #[test]
    fn a_payroll_names_the_one_expired_line_of_three() {
        use konclave_seal::build_status::{DestinationExpired, Expiry};
        let lines = vec![
            Line::to_outside(ZEC / 100, None),
            Line::to_outside(ZEC / 100, None),
            line_expiring(-5),
        ];
        assert_eq!(
            expired_line(&lines),
            Some(DestinationExpired {
                line: 2,
                expiry: Expiry::Expired,
            })
        );
    }

    #[test]
    fn an_address_that_outlives_the_transaction_builds() {
        let w = Wallet::of(vec![notes(&[ZEC])]);
        build_lines_err(&w, &[line_expiring(1_000)], Selection::Largest, false).unwrap();
    }

    /// The values of the notes a PCZT really spends (padding spends carry zero), both pools, read
    /// through the same low-level signer role the bridge uses.
    fn spent(p: &Pczt) -> Vec<u64> {
        let mut v = vec![];
        let mut take = |bundle: &orchard::pczt::Bundle| {
            for a in bundle.actions() {
                if let Some(x) = a.spend().value() {
                    if x.inner() > 0 {
                        v.push(x.inner());
                    }
                }
            }
        };
        LowSigner::new(p.clone())
            .sign_orchard_with(|_, b, _| {
                take(b);
                Ok::<(), OErr>(())
            })
            .unwrap()
            .sign_ironwood_with(|_, b, _| {
                take(b);
                Ok::<(), OErr>(())
            })
            .unwrap();
        v.sort_unstable();
        v
    }

    fn actions(p: &Pczt) -> usize {
        konclave_seal::spends::action_count(p)
    }

    /// The coordinator's size model (`orchestrator::net_send`, #1283) against payrolls THIS builder
    /// makes: the published copy of each, with every line's label counted at the length the
    /// model was fitted on (a unified address of three receivers, 213 characters), stays under the model
    /// and not far under it. The builder adds data of its own to each output, which a payroll built
    /// with the Orchard builder alone (`orchestrator/tests/size_model.rs`) does not carry.
    #[test]
    fn the_size_model_bounds_a_payroll_this_builder_makes() {
        use orchestrator::net_send::{PCZT_BYTES_PER_ACTION, PCZT_FIXED_BYTES};
        use pczt::roles::redactor::Redactor;
        const FITTED_LABEL: usize = orchestrator::net_send::PCZT_ADDRESS_CHARS;
        let memo: &'static str = Box::leak("A".repeat(512).into_boxed_str());
        for nu7 in [false, true] {
            for (n, single_change) in [1usize, 20, 60]
                .into_iter()
                .flat_map(|n| [(n, true), (n, false)])
            {
                let mut w = Wallet::of(vec![notes(&[2 * ZEC])]);
                w.nu7 = nu7;
                let lines: Vec<Line> = (0..n)
                    .map(|_| Line::to_outside(10_000, Some(memo)))
                    .collect();
                let (p, _) = build_lines(&w, &lines, Selection::Largest, single_change).unwrap();
                let a = actions(&p);
                let change = if single_change {
                    1
                } else {
                    konclave_seal::proposal::CHANGE_SPLIT_MAX
                };
                assert_eq!(a, n + change, "one action a line, and one a change output");
                let published =
                    orchestrator::pczt::published_copy(&p.serialize().unwrap()).unwrap();
                // The same copy without the labels, so each can be counted at the fitted length.
                let unlabelled = Redactor::new(pczt::Pczt::parse(&published).unwrap())
                    .redact_orchard_with(|mut b| {
                        b.redact_actions(|mut a| a.clear_output_user_address())
                    })
                    .redact_ironwood_with(|mut b| {
                        b.redact_actions(|mut a| a.clear_output_user_address())
                    })
                    .finish()
                    .serialize()
                    .unwrap();
                assert!(unlabelled.len() < published.len(), "the lines carry labels");
                // A label of 213 bytes takes two more for its length (a varint over 127).
                let worst = unlabelled.len() + n * (FITTED_LABEL + 2);
                let model = PCZT_FIXED_BYTES + PCZT_BYTES_PER_ACTION * a;
                assert!(
                    worst <= model,
                    "nu7 {nu7}, {n} lines, {change} change: {worst} bytes published, the model counts {model}"
                );
                if n >= 20 {
                    assert!(
                        model * 9 <= worst * 10,
                        "nu7 {nu7}, {n} lines, {change} change: the model ({model}) is more than a tenth above {worst}"
                    );
                }
            }
        }
    }

    /// A unified address of the three known receivers and one of an unknown type with `extra` bytes.
    fn long_address(extra: usize) -> String {
        use zcash_address::unified::{Address as Ua, Encoding, Receiver, Revision, Uitem};
        use zcash_client_backend::data_api::testing::sapling::SaplingPoolTester;
        let orchard =
            match OrchardPoolTester::sk_default_address(&OrchardPoolTester::sk(&[0xf5; 32])) {
                zcash_client_backend::address::Address::Unified(ua) => {
                    ua.orchard().unwrap().to_raw_address_bytes()
                }
                _ => unreachable!("the outside address is unified"),
            };
        let sapling =
            match SaplingPoolTester::sk_default_address(&SaplingPoolTester::sk(&[0xf5; 32])) {
                zcash_client_backend::address::Address::Sapling(a) => a.to_bytes(),
                _ => unreachable!("a Sapling address"),
            };
        let items = vec![
            Uitem::Data(Receiver::P2pkh([7; 20])),
            Uitem::Data(Receiver::Sapling(sapling)),
            Uitem::Data(Receiver::Orchard(orchard)),
            Uitem::Data(Receiver::Unknown {
                typecode: 0x42,
                data: vec![5; extra],
            }),
        ];
        Ua::try_from_items(Revision::R0, items)
            .unwrap()
            .encode(&zcash_protocol::consensus::NetworkType::Regtest)
    }

    /// With the length of each address counted, the model stays at or above the published copy of what
    /// this builder makes for addresses of any length, and a transaction within the cap for them has a
    /// request that fits the relay, sealed by the real sealing with every action taken as a spend.
    #[test]
    fn the_size_model_bounds_long_addresses_too() {
        use orchestrator::net_send::{
            address_bytes_over_model, max_signable_actions_paying, seal_request_wire_in,
            RequestVersion, SignRequest, SpendReq, PCZT_BYTES_PER_ACTION, PCZT_FIXED_BYTES,
            RELAY_MAX_DATA, REQUEST_KIND,
        };
        let hex = |b: &[u8]| b.iter().map(|b| format!("{b:02x}")).collect::<String>();
        let memo: &'static str = Box::leak("A".repeat(512).into_boxed_str());
        let (mut within, mut over, mut uncounted) = (0, 0, 0);
        for nu7 in [false, true] {
            for (n, extra) in [
                (20usize, 1usize),
                (20, 100),
                (19, 100),
                (17, 100),
                (20, 150),
                (5, 1_000),
                (3, 5_000),
                (1, 11_000),
                (1, 16_000),
                (1, 25_000),
            ] {
                let to: &'static str = Box::leak(long_address(extra).into_boxed_str());
                for single_change in [true, false] {
                    let mut w = Wallet::of(vec![notes(&[2 * ZEC])]);
                    w.nu7 = nu7;
                    let lines = vec![
                        Line {
                            to: Some(to),
                            ..Line::to_outside(10_000, Some(memo))
                        };
                        n
                    ];
                    let (p, _) =
                        build_lines(&w, &lines, Selection::Largest, single_change).unwrap();
                    let a = actions(&p);
                    let published =
                        orchestrator::pczt::published_copy(&p.serialize().unwrap()).unwrap();
                    let plain = PCZT_FIXED_BYTES + PCZT_BYTES_PER_ACTION * a;
                    let model = plain + address_bytes_over_model(vec![to; n]);
                    let case = format!(
                        "nu7 {nu7}, {n} lines of {} characters, {a} actions",
                        to.len()
                    );
                    println!("LONG {case}: published {} model {model}", published.len());
                    assert!(
                        published.len() <= model,
                        "{case}: {} bytes published, the model counts {model}",
                        published.len()
                    );
                    uncounted += usize::from(published.len() > plain);
                    for devices in [1usize, 3, 18, 32] {
                        let pubs: Vec<String> = (0..devices)
                            .map(|_| hex(&konclave_seal::DeviceKey::generate().public_bytes()))
                            .collect();
                        let req = SignRequest {
                            kind: REQUEST_KIND.into(),
                            sighash: "cd".repeat(32),
                            spends: (0..a)
                                .map(|i| SpendReq {
                                    index: u32::MAX - i as u32,
                                    alpha: "ab".repeat(32),
                                })
                                .collect(),
                            pczt_hex: hex(&published),
                        };
                        let wire = seal_request_wire_in(&req, &pubs, RequestVersion::V1)
                            .unwrap()
                            .len();
                        let cap = max_signable_actions_paying(devices, vec![to; n]);
                        println!("LONG   {devices} devices: cap {cap} wire {wire}");
                        if a <= cap {
                            within += 1;
                            assert!(
                                wire <= RELAY_MAX_DATA,
                                "{case}, {devices} devices, cap {cap}: {wire} > {RELAY_MAX_DATA}"
                            );
                        } else {
                            over += usize::from(wire > RELAY_MAX_DATA);
                        }
                    }
                }
            }
        }
        assert!(
            within > 0 && over > 0,
            "both sides of the cap: {within}, {over}"
        );
        assert!(uncounted > 0, "the address length matters in some of these");
    }

    /// The control: with no small notes, a 0.01 ZEC payment from a 1 ZEC note fits the cap.
    #[test]
    fn control_a_lone_large_note_pays_within_the_cap() {
        let w = Wallet::of(vec![notes(&[ZEC])]);
        let p = build(&w, 1, ZEC / 100, Selection::Largest).unwrap();
        assert_eq!(spent(&p), vec![ZEC]);
        assert_eq!(
            actions(&p),
            1 + konclave_seal::proposal::CHANGE_SPLIT_MAX,
            "one note spent: the payment and the split change"
        );
        // The rest is the split alone: the same payment with one change output is two actions.
        let single = build_with(&w, 1, ZEC / 100, Selection::Largest, true).unwrap();
        assert_eq!(spent(&single), vec![ZEC]);
        assert_eq!(actions(&single), 2, "the payment and the change");
    }

    /// The control: small notes NEWER than the large note are not reached.
    #[test]
    fn control_small_notes_after_the_large_note_are_not_selected() {
        let w = Wallet::of(vec![notes(&[ZEC]), small_notes(10)]);
        let p = build(&w, 1, ZEC / 100, Selection::Largest).unwrap();
        assert_eq!(spent(&p), vec![ZEC]);
    }

    /// With seven notes of 0.0001 ZEC older than the vault's 1 ZEC note,
    /// a 0.01 ZEC payment that note covers alone is paid from that note.
    #[test]
    fn a_payment_one_note_covers_is_paid_from_that_note() {
        let w = Wallet::of(vec![small_notes(7), notes(&[ZEC])]);
        let p = build(&w, 1, ZEC / 100, Selection::Largest).unwrap();
        assert_eq!(spent(&p), vec![ZEC], "no small note is spent");
        assert_eq!(
            actions(&p),
            1 + konclave_seal::proposal::CHANGE_SPLIT_MAX,
            "one note spent: the payment and the split change"
        );
    }

    /// The timing-free form: after any payment the vault's funds are a change
    /// note newer than every small note already received.
    #[test]
    fn a_payment_change_covers_is_paid_from_the_change() {
        let change = Block {
            values: vec![ZEC],
            orchard: false,
            change: true,
        };
        let p = build(
            &Wallet::of(vec![small_notes(7), change]),
            1,
            ZEC / 100,
            Selection::Largest,
        )
        .unwrap();
        assert_eq!(spent(&p), vec![ZEC]);
    }

    /// The same once NU7 is active (its fee and block rules are not the selection's).
    #[test]
    fn a_payment_one_note_covers_is_paid_from_that_note_under_nu7() {
        let mut w = Wallet::of(vec![small_notes(7), notes(&[ZEC])]);
        w.nu7 = true;
        let p = build(&w, 1, ZEC / 100, Selection::Largest).unwrap();
        assert_eq!(spent(&p), vec![ZEC]);
    }

    /// No single note covers: the fewest notes, the largest first, and still no small note.
    #[test]
    fn with_no_single_covering_note_the_largest_notes_pay_and_no_small_note() {
        let w = Wallet::of(vec![
            small_notes(7),
            notes(&[40_000_000, 40_000_000, 40_000_000]),
        ]);
        let p = build(&w, 1, ZEC, Selection::Largest).unwrap();
        assert_eq!(spent(&p), vec![40_000_000; 3]);
    }

    /// The order changes nothing about eligibility: a large note still under the confirmations a
    /// note from outside needs is not taken.
    #[test]
    fn an_unconfirmed_large_note_is_not_taken() {
        let mut w = Wallet::of(vec![small_notes(7), notes(&[5_000_000])]);
        w.recent = vec![notes(&[ZEC])];
        let p = build(&w, 1, ZEC / 100, Selection::Largest).unwrap();
        assert_eq!(spent(&p), vec![5_000_000]);
    }

    /// A shortfall is still the library's, with its numbers, in both orders (the coordinator parses
    /// it into `Funding::Short`).
    #[test]
    fn a_shortfall_is_still_reported_by_the_library_in_both_orders() {
        let w = Wallet::of(vec![small_notes(3), notes(&[ZEC])]);
        for sel in [Selection::Largest, Selection::Oldest] {
            let e = build(&w, 1, 2 * ZEC, sel).unwrap_err();
            assert!(e.contains("InsufficientFunds"), "{sel:?}: {e}");
        }
    }

    /// A vault whose funds are an Orchard note: small notes received now land in Ironwood (no receive into Orchard
    /// after NU6.3) and are not taken.
    #[test]
    fn a_vault_on_an_orchard_note_is_not_reached() {
        let large = Block {
            values: vec![ZEC],
            orchard: true,
            change: false,
        };
        let p = build(
            &Wallet::of(vec![small_notes(7), large]),
            1,
            ZEC / 100,
            Selection::Largest,
        )
        .unwrap();
        assert_eq!(spent(&p), vec![ZEC]);
    }

    /// A payroll whose split change would take it over: two older 0.3 ZEC notes and a newer 2 ZEC
    /// note, five lines of 0.1 ZEC. The fewest notes is the 2 ZEC note, and its change split in
    /// several outputs makes 7 actions; the coordinator's second build pays the change to one output
    /// (`build_within_cap`), which lands at 6, as the old order did.
    #[test]
    fn the_five_line_payroll_lands_at_six_actions_with_one_change_output() {
        let w = Wallet::of(vec![notes(&[30_000_000, 30_000_000]), notes(&[2 * ZEC])]);
        let split = build(&w, 5, ZEC / 10, Selection::Largest).unwrap();
        let single = build_with(&w, 5, ZEC / 10, Selection::Largest, true).unwrap();
        assert!(
            actions(&split) > 6,
            "the split build is the case: {}",
            actions(&split)
        );
        assert_eq!(actions(&single), 6);
        assert_eq!(
            spent(&single),
            spent(&split),
            "the same notes, only the change differs"
        );
    }

    /// The same payroll in a vault that also holds older small notes: the second build spends the
    /// 2 ZEC note alone and lands at 6.
    #[test]
    fn the_five_line_payroll_with_older_small_notes_lands_at_six_actions() {
        let w = Wallet::of(vec![
            small_notes(6),
            notes(&[30_000_000, 30_000_000]),
            notes(&[2 * ZEC]),
        ]);
        let single = build_with(&w, 5, ZEC / 10, Selection::Largest, true).unwrap();
        assert_eq!(actions(&single), 6);
        assert_eq!(spent(&single), vec![2 * ZEC]);
    }

    /// The order arrives on the command line: largest first unless the coordinator names the
    /// oldest, and nothing else is accepted.
    #[test]
    fn the_note_order_defaults_to_largest_first_and_parses_oldest() {
        let base = [
            "konclave-signer",
            "build-payroll",
            "--wallet",
            "w",
            "--account",
            "a",
            "--spec",
            "s",
            "--out",
            "o",
        ];
        let get = |extra: &[&str]| match Cli::try_parse_from(base.iter().chain(extra)).unwrap().cmd
        {
            Cmd::BuildPayroll { selection, .. } => selection,
            _ => unreachable!(),
        };
        assert_eq!(get(&[]), Selection::Largest);
        assert_eq!(get(&["--selection", "oldest"]), Selection::Oldest);
        assert_eq!(get(&["--selection", "largest"]), Selection::Largest);
        assert!(Cli::try_parse_from(base.iter().chain(&["--selection", "newest"])).is_err());
        let single =
            |extra: &[&str]| match Cli::try_parse_from(base.iter().chain(extra)).unwrap().cmd {
                Cmd::BuildPayroll { single_change, .. } => single_change,
                _ => unreachable!(),
            };
        assert!(
            !single(&[]),
            "the change is split unless the coordinator asks"
        );
        assert!(single(&["--single-change"]));
    }

    /// What a device reads of a PCZT the coordinator's builder wrote, after the copy that goes into
    /// the signing room (`orchestrator/src/pczt.rs`, `published_copy`) is made of it: the reading a
    /// device signs on, with the vault's own receivers and viewing key. The copy here drops the label
    /// of each output as well, because this wallet is built for a test network and the reading signs
    /// for mainnet only.
    fn read_on_the_device(
        p: &Pczt,
        fvk: &orchard::keys::FullViewingKey,
    ) -> Result<konclave_wasm::pczt_bridge::Payment, String> {
        use orchard::keys::Scope;
        use pczt::roles::redactor::Redactor;
        let receivers = [
            fvk.address_at(0u32, Scope::External).to_raw_address_bytes(),
            fvk.address_at(0u32, Scope::Internal).to_raw_address_bytes(),
        ];
        let copy = Redactor::new(p.clone())
            .redact_orchard_with(|mut b| {
                b.clear_bsk();
                b.clear_zkproof();
                b.redact_actions(|mut a| {
                    a.clear_spend_fvk();
                    a.clear_rcv();
                    a.clear_spend_witness();
                    a.clear_output_user_address();
                })
            })
            .redact_ironwood_with(|mut b| {
                b.clear_bsk();
                b.clear_zkproof();
                b.redact_actions(|mut a| {
                    a.clear_spend_fvk();
                    a.clear_rcv();
                    a.clear_spend_witness();
                    a.clear_output_user_address();
                })
            })
            .finish()
            .serialize()
            .unwrap();
        konclave_wasm::pczt_bridge::read_payment_with(
            &konclave_wasm::pczt_bridge::MAINNET,
            &copy,
            konclave_wasm::pczt_bridge::MAINNET.anchor.unix + 86_400,
            Some(&receivers),
            Some(fvk),
        )
    }

    fn orchard_note(value: u64) -> Block {
        Block {
            values: vec![value],
            orchard: true,
            change: false,
        }
    }

    /// Every payment the builder writes is one the device reads, so a change to how the builder
    /// writes payments fails here before a member meets it.
    #[test]
    fn a_real_build_reads_through_the_device() {
        let one = |pay, memo| vec![Line::to_outside(pay, memo)];
        let payroll = |n: usize, pay| -> Vec<Line> {
            (0..n)
                .map(|_| Line::to_outside(pay, Some("payslip")))
                .collect()
        };
        let big = Wallet::of(vec![notes(&[ZEC])]);
        let multi = Wallet::of(vec![notes(&[ZEC / 3, ZEC / 3, ZEC / 3]), notes(&[2 * ZEC])]);
        let orchard = Wallet::of(vec![orchard_note(ZEC)]);
        let mixed = Wallet::of(vec![orchard_note(ZEC / 2), notes(&[ZEC / 2])]);
        let mut other = Wallet::of(vec![orchard_note(ZEC)]);
        other.other_address = true;
        let cases: Vec<(&str, &Wallet, Vec<Line>, bool)> = vec![
            ("a payment", &big, one(ZEC / 100, None), false),
            (
                "a payment with a memo",
                &big,
                one(ZEC / 100, Some("rent")),
                false,
            ),
            ("a payroll of five", &big, payroll(5, ZEC / 100), false),
            (
                "a payroll of five, one change",
                &multi,
                payroll(5, ZEC / 10),
                true,
            ),
            (
                "paid from Orchard",
                &orchard,
                one(ZEC / 100, Some("m")),
                false,
            ),
            (
                "a payroll from Orchard",
                &orchard,
                payroll(4, ZEC / 100),
                false,
            ),
            (
                "paid from both pools",
                &mixed,
                one(ZEC * 6 / 10, Some("m")),
                false,
            ),
            (
                "across the pools",
                &orchard,
                one(10_000_000, Some("m")),
                true,
            ),
            (
                "everything but the fee",
                &big,
                one(ZEC - 10_000, None),
                false,
            ),
            (
                "a line to the vault",
                &big,
                vec![
                    Line::to_outside(ZEC / 100, Some("a")),
                    Line {
                        pay: ZEC / 100,
                        memo: Some("b"),
                        to_vault: true,
                        expires_in: None,
                        to: None,
                    },
                ],
                false,
            ),
            // A note received at another address of the vault's key is spent like any other.
            (
                "a note at another address",
                &other,
                one(ZEC / 100, Some("m")),
                false,
            ),
        ];
        let mut refused = vec![];
        for (name, wallet, lines, single_change) in cases {
            let (p, fvk) = build_lines(wallet, &lines, Selection::Largest, single_change)
                .unwrap_or_else(|e| panic!("{name}: the builder failed: {e}"));
            if let Err(e) = read_on_the_device(&p, &fvk) {
                refused.push(format!("{name}: {e}"));
            }
        }
        assert!(refused.is_empty(), "refused: {refused:#?}");
    }

    /// The same build, with the part of one payment output that the vault reads it back with changed:
    /// the device refuses it, and reads the build it came from.
    #[test]
    fn a_payment_that_does_not_open_is_refused_on_a_real_build() {
        let (p, fvk) = build_lines(
            &Wallet::of(vec![notes(&[ZEC])]),
            &[Line::to_outside(ZEC / 100, Some("rent"))],
            Selection::Largest,
            false,
        )
        .unwrap();
        let mut part = vec![];
        LowSigner::new(p.clone())
            .sign_ironwood_with(|_, b, _| {
                for a in b.actions() {
                    if a.output().value().is_some_and(|v| v.inner() == ZEC / 100) {
                        part = a.output().encrypted_note().out_ciphertext.to_vec();
                    }
                }
                Ok::<(), OErr>(())
            })
            .unwrap();
        assert_eq!(part.len(), 80);
        let bytes = p.clone().serialize().unwrap();
        let at: Vec<usize> = bytes
            .windows(80)
            .enumerate()
            .filter(|(_, w)| *w == &part[..])
            .map(|(i, _)| i)
            .collect();
        assert_eq!(at.len(), 1);
        let mut altered = bytes.clone();
        for b in &mut altered[at[0]..at[0] + 80] {
            *b ^= 0xff;
        }
        let altered = Pczt::parse(&altered).unwrap();
        assert!(read_on_the_device(&p, &fvk).is_ok());
        let e = read_on_the_device(&altered, &fvk).unwrap_err();
        assert!(e.starts_with("[undecryptable]"), "{e}");
    }

    /// What one action of a real build holds: whether its spend awaits a signature, the value of
    /// its output, whether the output pays the recipient its own spend names, and the sealed text.
    struct Seen {
        awaiting: bool,
        value: Option<u64>,
        same: bool,
        sealed: Vec<u8>,
        spend_recipient: [u8; 43],
        output_recipient: [u8; 43],
    }

    fn seen(p: &Pczt, ironwood: bool) -> Vec<Seen> {
        use pczt::roles::low_level_signer::Signer as LowSigner;
        let mut out = vec![];
        let mut grab = |b: &orchard::pczt::Bundle| {
            for a in b.actions() {
                let raw = |r: &Option<orchard::Address>| {
                    r.map_or([0u8; 43], |x| x.to_raw_address_bytes())
                };
                out.push(Seen {
                    awaiting: a.spend().spend_auth_sig().is_none(),
                    value: a.output().value().map(|v| v.inner()),
                    same: a.output().recipient().is_some()
                        && a.output().recipient() == a.spend().recipient(),
                    sealed: a.output().encrypted_note().enc_ciphertext.as_ref().to_vec(),
                    spend_recipient: raw(a.spend().recipient()),
                    output_recipient: raw(a.output().recipient()),
                });
            }
        };
        if ironwood {
            LowSigner::new(p.clone())
                .sign_ironwood_with(|_, b, _| {
                    grab(b);
                    Ok::<(), OErr>(())
                })
                .unwrap();
        } else {
            LowSigner::new(p.clone())
                .sign_orchard_with(|_, b, _| {
                    grab(b);
                    Ok::<(), OErr>(())
                })
                .unwrap();
        }
        out
    }

    /// The serialized `p` with the last byte of `sealed` changed, so that output no longer opens.
    fn without_opening(p: &Pczt, sealed: &[u8]) -> Vec<u8> {
        let mut bytes = p.clone().serialize().unwrap();
        let at: Vec<usize> = bytes
            .windows(sealed.len())
            .enumerate()
            .filter(|(_, w)| *w == sealed)
            .map(|(i, _)| i)
            .collect();
        assert_eq!(at.len(), 1);
        bytes[at[0] + sealed.len() - 1] ^= 1;
        bytes
    }

    /// An output of no value that does not open is refused in an action whose spend this vault
    /// does not sign, whatever recipient that spend names. The builder pairs its own spend with the
    /// payment or with the output of no value at random, so builds are repeated until it is the
    /// latter.
    #[test]
    fn an_output_that_does_not_open_is_refused_in_an_action_the_vault_does_not_sign() {
        let wallet = Wallet::of(vec![notes(&[ZEC])]);
        let mut tried = 0;
        let (p, fvk, other) = loop {
            tried += 1;
            assert!(
                tried <= 60,
                "no build had an output of no value beside a spend the builder signed itself"
            );
            let (p, fvk) = build_lines(
                &wallet,
                &[Line::to_outside(ZEC - 10_000, None)],
                Selection::Largest,
                false,
            )
            .unwrap();
            let found = seen(&p, true)
                .into_iter()
                .find(|a| !a.awaiting && a.value == Some(0));
            if let Some(other) = found {
                break (p, fvk, other);
            }
        };
        assert_ne!(other.spend_recipient, other.output_recipient);
        read_on_the_device(&p, &fvk).expect("the honest build reads");
        // The output no longer opens and pays a recipient other than the spend's: refused.
        let bytes = without_opening(&p, &other.sealed);
        let e = read_on_the_device(&Pczt::parse(&bytes).unwrap(), &fvk).unwrap_err();
        assert!(e.starts_with("[shape]"), "{e}");
        // The same, with the output's recipient also written as the spend's: still refused.
        let mut bytes = bytes;
        let at = bytes
            .windows(43)
            .position(|w| w == &other.spend_recipient[..])
            .unwrap();
        bytes[at..at + 43].copy_from_slice(&other.output_recipient);
        let e = read_on_the_device(&Pczt::parse(&bytes).unwrap(), &fvk).unwrap_err();
        assert!(e.starts_with("[shape]"), "{e}");
    }

    /// Every shape the builder writes still reads, and where an output of no value pays the
    /// recipient of the spend the vault signs in its action, one that no longer opens still reads:
    /// the acceptance half of the rule.
    #[test]
    fn the_shapes_the_builder_writes_read_with_an_output_that_does_not_open() {
        let orch = Wallet::of(vec![orchard_note(ZEC)]);
        let iron = Wallet::of(vec![notes(&[ZEC])]);
        let cases: Vec<(&str, &Wallet, bool, u64)> = vec![
            ("orchard 25k", &orch, false, ZEC - 25_000),
            ("orchard 20k", &orch, false, ZEC - 20_000),
            ("orchard 30k", &orch, false, ZEC - 30_000),
            ("orchard 1e6", &orch, false, 1_000_000),
            ("ironwood sweep", &iron, true, ZEC - 10_000),
            ("ironwood 1e6", &iron, true, 1_000_000),
        ];
        let mut opened = 0;
        for (name, w, ironwood, amount) in cases {
            let (p, fvk) = build_lines(
                w,
                &[Line::to_outside(amount, None)],
                Selection::Largest,
                false,
            )
            .unwrap();
            read_on_the_device(&p, &fvk).unwrap_or_else(|e| panic!("{name}: {e}"));
            for a in seen(&p, ironwood)
                .iter()
                .filter(|a| a.value == Some(0) && a.awaiting && a.same)
            {
                let bytes = without_opening(&p, &a.sealed);
                read_on_the_device(&Pczt::parse(&bytes).unwrap(), &fvk)
                    .unwrap_or_else(|e| panic!("{name}: {e}"));
                opened += 1;
            }
        }
        assert!(opened > 0, "the shapes include an output of no value");
    }

    // ---- Leaving a vault: what "Max" asks the builder for, by note count -------------------------
    //
    // The payment screen's Max is the free balance minus the fee estimate for ONE destination
    // (`ui/src/fee-estimate.ts` -> `konclave_seal::epochs::estimated_fee`, at the highest rate a
    // device accepts, 5,000 a action: two actions, 10,000). The coordinator checks it by building it
    // at the legacy rate (`funding_check`, PROBE_MARGINAL). In Ironwood a spend shares an action with
    // an output, so a payment that spends n notes carries max(n, 2) actions and costs
    // 5,000 x max(n, 2). Each test below is one row of the table in the exit plan: what the builder
    // answers to Max for a vault of n equal notes, and what it answers to "the spendable minus the
    // real fee" (the workaround the help gives until Max is fixed).

    /// What one equal note holds in these rows (0.01 ZEC): large enough that none is dust.
    const EXIT_NOTE: u64 = 1_000_000;

    /// The Max the payment screen offers today for a vault whose free balance is `spendable`.
    fn screen_max(spendable: u64) -> u64 {
        let fee = konclave_seal::epochs::conventional_fee(
            PROBE_MARGINAL,
            konclave_seal::epochs::estimated_actions(1),
        )
        .unwrap();
        spendable - fee
    }

    /// The fee of a payment that spends `n` notes to one outside address and leaves no change.
    fn real_exit_fee(n: usize) -> u64 {
        PROBE_MARGINAL * (n as u64).max(2)
    }

    /// Builds a payment of `pay` from a vault of `n` equal notes.
    fn exit_build(n: usize, pay: u64) -> Result<Pczt, String> {
        build(
            &Wallet::of(vec![notes(&vec![EXIT_NOTE; n])]),
            1,
            pay,
            Selection::Largest,
        )
    }

    /// The shortfall the library reports, as (available, required).
    fn shortfall(e: &str) -> (u64, u64) {
        let num = |key: &str| -> u64 {
            let i = e.find(key).unwrap_or_else(|| panic!("no {key} in {e}")) + key.len();
            let t = &e[i..];
            let open = t.find('(').unwrap() + 1;
            let close = t[open..].find(')').unwrap();
            t[open..open + close].trim().parse().unwrap()
        };
        assert!(e.contains("InsufficientFunds"), "{e}");
        (num("available:"), num("required:"))
    }

    /// Row n = 1: Max empties the vault. One spend, one output: two actions, the 10,000 reserved.
    #[test]
    fn exit_max_from_one_note_empties_the_vault() {
        let p = exit_build(1, screen_max(EXIT_NOTE)).unwrap();
        assert_eq!(spent(&p), vec![EXIT_NOTE]);
        assert_eq!(actions(&p), 2);
    }

    /// Row n = 2: Max empties the vault. Two spends pair with the output and a padding output:
    /// still two actions, still the 10,000 reserved.
    #[test]
    fn exit_max_from_two_notes_empties_the_vault() {
        let p = exit_build(2, screen_max(2 * EXIT_NOTE)).unwrap();
        assert_eq!(spent(&p), vec![EXIT_NOTE; 2]);
        assert_eq!(actions(&p), 2);
    }

    /// Row n = 3: Max is refused. Three spends need a third action, so the fee is 15,000 and the
    /// screen reserved 10,000: the builder reports a shortfall of exactly one action's fee.
    #[test]
    fn exit_max_from_three_notes_is_short_by_one_action() {
        let spendable = 3 * EXIT_NOTE;
        let e = exit_build(3, screen_max(spendable)).unwrap_err();
        let (available, required) = shortfall(&e);
        assert_eq!(available, spendable);
        assert_eq!(required - available, real_exit_fee(3) - screen_max_fee());
        assert_eq!(required - available, PROBE_MARGINAL);
    }

    /// Row n = 5: Max is refused, short by three actions' fee (25,000 needed, 10,000 reserved).
    #[test]
    fn exit_max_from_five_notes_is_short_by_three_actions() {
        let spendable = 5 * EXIT_NOTE;
        let e = exit_build(5, screen_max(spendable)).unwrap_err();
        let (available, required) = shortfall(&e);
        assert_eq!(available, spendable);
        assert_eq!(required - available, 3 * PROBE_MARGINAL);
    }

    /// The workaround the help gives, for every row: the spendable minus the real fee empties the
    /// vault, spending every note, with no change output.
    #[test]
    fn exit_spendable_minus_the_real_fee_empties_the_vault_for_every_row() {
        for n in [1usize, 2, 3, 5] {
            let spendable = n as u64 * EXIT_NOTE;
            let p = exit_build(n, spendable - real_exit_fee(n))
                .unwrap_or_else(|e| panic!("{n} notes: {e}"));
            assert_eq!(spent(&p), vec![EXIT_NOTE; n], "{n} notes");
            assert_eq!(actions(&p), n.max(2), "{n} notes");
            // Every output together is the payment: nothing is left in the vault as change.
            let out: u64 = seen(&p, true).iter().filter_map(|s| s.value).sum();
            assert_eq!(out, spendable - real_exit_fee(n), "{n} notes: no change");
        }
    }

    /// What a send builds at once ZIP 2009 is in force (`marginal_for_build`, permission on).
    const LOWER_MARGINAL: u64 = 1_000;

    /// NU7 with the lower fee permitted. The coordinator accepts an amount only if it builds at the
    /// legacy fee (F3), so the most an exit can pay is the spendable minus 5,000 x max(n, 2). The
    /// send then builds at 1,000 x max(n, 2), and the difference stays in the vault as change:
    /// 4,000 x max(n, 2), so 8,000 for one note, 8,000 for two, 12,000 for three and 20,000 for five.
    #[test]
    fn exit_on_the_lower_fee_keeps_the_fee_difference_as_change() {
        for (n, kept) in [(1usize, 8_000u64), (2, 8_000), (3, 12_000), (5, 20_000)] {
            let spendable = n as u64 * EXIT_NOTE;
            let mut w = Wallet::of(vec![notes(&vec![EXIT_NOTE; n])]);
            w.nu7 = true;
            let most = spendable - real_exit_fee(n);
            assert!(
                build_lines_at(
                    &w,
                    &[Line::to_outside(most + 1, None)],
                    Selection::Largest,
                    false,
                    PROBE_MARGINAL
                )
                .is_err(),
                "{n} notes: the probe accepts no more than the spendable minus the legacy fee"
            );
            let (p, _) = build_lines_at(
                &w,
                &[Line::to_outside(most, None)],
                Selection::Largest,
                false,
                LOWER_MARGINAL,
            )
            .unwrap_or_else(|e| panic!("{n} notes: {e}"));
            assert_eq!(spent(&p), vec![EXIT_NOTE; n], "{n} notes");
            assert_eq!(actions(&p), n.max(2), "{n} notes");
            let out: u64 = seen(&p, true).iter().filter_map(|s| s.value).sum();
            assert_eq!(out - most, kept, "{n} notes: the change");
            assert_eq!(kept, 4_000 * n.max(2) as u64);
        }
    }

    /// The remainder of an exit on the lower fee is one note. A later send from it is checked at the
    /// legacy fee of two actions (10,000) and built at the lower one (2,000), so it pays at most the
    /// remainder minus 10,000 and leaves 8,000 again: 8,000 never leaves, a larger remainder can be
    /// sent out down to it, and 8,000 itself pays nothing.
    #[test]
    fn a_later_send_from_the_remainder_leaves_8000() {
        for remainder in [12_000u64, 20_000] {
            let mut w = Wallet::of(vec![notes(&[remainder])]);
            w.nu7 = true;
            let most = remainder - 2 * PROBE_MARGINAL;
            // The check passes `most` and nothing above it.
            build_lines_at(
                &w,
                &[Line::to_outside(most, None)],
                Selection::Largest,
                false,
                PROBE_MARGINAL,
            )
            .unwrap_or_else(|e| panic!("{remainder}: the check refused {most}: {e}"));
            assert!(build_lines_at(
                &w,
                &[Line::to_outside(most + 1, None)],
                Selection::Largest,
                false,
                PROBE_MARGINAL
            )
            .is_err());
            let (p, _) = build_lines_at(
                &w,
                &[Line::to_outside(most, None)],
                Selection::Largest,
                false,
                LOWER_MARGINAL,
            )
            .unwrap_or_else(|e| panic!("{remainder}: {e}"));
            let out: u64 = seen(&p, true).iter().filter_map(|s| s.value).sum();
            assert_eq!(out - most, 8_000, "{remainder}: what stays");
        }
        let mut w = Wallet::of(vec![notes(&[8_000])]);
        w.nu7 = true;
        assert!(build_lines_at(
            &w,
            &[Line::to_outside(1, None)],
            Selection::Largest,
            false,
            PROBE_MARGINAL
        )
        .is_err());
    }

    fn screen_max_fee() -> u64 {
        EXIT_NOTE - screen_max(EXIT_NOTE)
    }
}
