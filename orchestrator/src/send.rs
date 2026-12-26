//! End-to-end spend orchestration (step 2c): chain the tested wrappers into a single
//! Ready→Sent flow - build the PCZT, prove it, extract the FROST message, run the
//! ceremony, inject the signature, and (optionally) broadcast.
//!
//! This is where "an error costs real funds" (CLAUDE.md §4), so it follows the proven
//! slice recipe exactly (docs/VERTICAL_SLICE.md) and supports a **dry-run** that stops
//! right before broadcast - everything up to a fully-signed PCZT, which is not broadcast and is not kept.
//!
//! `frostd` is started fresh per call and killed on drop, so no ceremony leaks a server
//! or a stale session.

use std::path::PathBuf;
use std::thread;
use std::time::Duration;

use serde::Deserialize;
use zeroize::Zeroizing;

use crate::ceremony::{run_coordinator, run_participant, Frostd};
use crate::epoch::EpochGate;
use crate::relay_client::{CurlTransport, RelayClient, Transport};
use crate::tools::ToolError;
use crate::{net_send, pczt, signer};

/// A vault member as the ceremony knows them: name + comm pubkey + their frost-client
/// config (which holds only that member's role material). Public paths, never a share.
#[derive(Debug, Clone, Deserialize)]
pub struct CeremonyMember {
    pub name: String,
    pub pubkey: String,
    pub config: String,
}

/// Everything the automated ceremony needs. Loaded from a JSON file (`--ceremony`) so
/// the paths, group, members and certs live outside the binary. Contains only paths and
/// public material - never a key share.
#[derive(Debug, Clone, Deserialize)]
pub struct SendConfig {
    pub devtool: PathBuf,
    pub wallet_dir: String,
    /// lightwalletd endpoint for broadcast, e.g. "zec.rocks:443".
    pub lightwalletd: String,
    /// Wallet account id (uuid) the PCZT spends from.
    pub account: String,
    pub konclave_signer: PathBuf,
    pub frostd: PathBuf,
    pub frost_client: PathBuf,
    /// The vault's members - the ceremony picks the signing set from **who approved**
    /// (5-D.3: approval ↔ share that signs).
    pub members: Vec<CeremonyMember>,
    /// How many signatures the quorum needs (t).
    pub threshold: usize,
    /// Group public key (hex).
    pub group: String,
    pub frostd_cert: String,
    pub frostd_key: String,
    #[serde(default = "default_ip")]
    pub frostd_ip: String,
    #[serde(default = "default_port")]
    pub frostd_port: u16,
    /// frost-client's view of the server, e.g. "127.0.0.1:2744".
    pub server_url: String,
    /// Scratch directory for the intermediate PCZT files.
    pub work_dir: String,
    /// 5-E: path to the 32-byte sealing key. When set, member configs ending in
    /// `.sealed` are unsealed to ephemeral 0600 files just for the ceremony - the share
    /// never sits in cleartext on disk. (Key custody is a 0600 file here; the product
    /// uses the OS keychain.)
    #[serde(default)]
    pub sealing_key_file: Option<String>,
    /// C2: OS-keychain vault id for the sealing key (Windows Credential Manager / macOS
    /// Keychain / Linux Secret Service). Preferred over `sealing_key_file` on a real
    /// desktop - no sealing key on disk. When both are set, the keychain wins.
    #[serde(default)]
    pub sealing_keychain_id: Option<String>,
    /// 5-F: `zcash-sign` binary (derives the Orchard address + UFVK from the group key).
    #[serde(default)]
    pub zcash_sign: Option<std::path::PathBuf>,
    /// 5-F: directory under which new DKG vaults (configs + wallet) are created.
    #[serde(default)]
    pub vaults_dir: Option<String>,
    /// Consensus network the wallet lives on, `"main"` or `"test"`: handed to the builder, which has
    /// no wallet configuration to read it from (the devtool it replaced read it from `keys.toml`).
    #[serde(default = "default_network")]
    pub network: String,
    /// The vault may be built at the ZIP 2009 fee (every seat reported it, and the operator's switch
    /// is not forcing the legacy one). False builds at 5,000. Handed to the builder as a permission,
    /// never as a number: the builder reads the table.
    ///
    /// `serde(skip)`: only code sets it (`helper::send_config_for`), never a ceremony file. That is also
    /// what makes `orchestrate_send_untracked` (the CLI, with no chain tip to guard against)
    /// legacy-only BY CONSTRUCTION: a config read from JSON always carries `false`.
    #[serde(skip)]
    pub zip2009_permitted: bool,
    /// The height from which that permission holds. `serde(skip)` for the same reason.
    #[serde(skip)]
    pub zip2009_from: Option<u32>,
    /// The servers a broadcast may fail over across. `serde(skip)`: only the hosted coordinator
    /// sets it (`helper::send_config_for`); a config read from a file names one server.
    #[serde(skip)]
    pub servers: Option<crate::lightclient::Servers>,
}

impl SendConfig {
    /// Whether the wallet is on mainnet, the network the fee table is written for. The builder reads
    /// `main` and `mainnet` the same way.
    pub fn is_mainnet(&self) -> bool {
        matches!(self.network.as_str(), "main" | "mainnet")
    }
}

fn default_network() -> String {
    "main".into()
}

fn default_ip() -> String {
    "127.0.0.1".into()
}
fn default_port() -> u16 {
    2744
}

/// The result of an orchestration run.
#[derive(Debug, Clone)]
pub struct SendOutcome {
    /// The broadcast txid - `None` on a dry-run (signed but not sent).
    pub txid: Option<String>,
    /// The shielded sighash the ceremony signed (hex) - useful for the receipt.
    pub sighash: String,
    /// The aggregate FROST signature(s) the quorum produced, one hex string per real spend, in
    /// spend order (64 bytes each). These make the ceremony INDEPENDENTLY verifiable off-chain:
    /// anyone can check each signature under the group's verifying key + the spend's alpha for the
    /// sighash, without trusting the operator (the basis of the ceremony record).
    pub signatures: Vec<String>,
}

/// One payroll beneficiary, fed to the multi-output PCZT builder.
#[derive(Debug, Clone, serde::Serialize)]
pub struct PayrollDest {
    pub address: String,
    pub value_zat: u64,
    pub memo: Option<String>,
}

/// What to spend: a single payment, or a payroll (N outputs in one transaction).
pub enum SpendPlan {
    Payment {
        to: String,
        value_zat: u64,
        memo: Option<String>,
    },
    Payroll {
        lines: Vec<PayrollDest>,
    },
}

impl SpendPlan {
    /// The address of every line the plan pays.
    fn addresses(&self) -> Vec<&str> {
        match self {
            SpendPlan::Payment { to, .. } => vec![to],
            SpendPlan::Payroll { lines } => lines.iter().map(|l| l.address.as_str()).collect(),
        }
    }
}

/// What the wallet says when asked whether it can fund a plan.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Funding {
    /// The wallet built the transaction, so the vault can pay this.
    Ok,
    /// It cannot, and these are the two figures that decide it, in zatoshis.
    Short { available: u64, required: u64 },
    /// The wallet CAN build it, and the signing bridge will refuse to sign it: the amount needed
    /// notes from both shielded pools (#427).
    ///
    /// Separate from `Short` because the money is there. The remedy is a different one - two
    /// payments, or consolidating the vault - and reporting it as a shortfall would send a member
    /// looking for funds they already have.
    CrossesPools,
    /// The wallet CAN build it, and the devices cannot be asked to sign it: the transaction carries
    /// `actions` actions, and the signing request of more than `max` does not fit the one relay
    /// message it crosses as (#821). Refused here so that nobody approves a payment that cannot be
    /// sent, which is where it used to fail.
    TooLarge { actions: usize, max: usize },
    /// The wallet library refused a line's address for its ZIP 316 expiry (#1053): expired, or it
    /// expires before the transaction would. The library decides; this carries its answer.
    DestinationExpired(DestinationExpired),
}

pub use konclave_seal::build_status::{DestinationExpired, Expiry};

/// The library's expiry refusal of a line's address (#1053), if `e` is one. It takes BOTH the
/// signer's status and the line it printed, so a signer from before the refusal had a form (status
/// 1, a debug string) is never read as it, and neither is any other failure that happens to exit 4.
pub fn destination_expired_of(e: &ToolError) -> Option<DestinationExpired> {
    match e {
        ToolError::NonZero {
            code: Some(c),
            stdout,
            ..
        } if *c == konclave_seal::build_status::BUILD_EXIT_DESTINATION_EXPIRED => {
            DestinationExpired::from_stdout(stdout)
        }
        _ => None,
    }
}

/// The answer to an expired destination, the same from the coordinator and the local bridge, at
/// creation and at the send: a stable `reason`, which way it expired, and for a payroll the line
/// (counted from 1, as the screen numbers them). The app words it from those; `error` is for a
/// reader of the reply.
pub fn destination_expired_body(d: DestinationExpired, payroll: bool) -> serde_json::Value {
    let whose = if payroll {
        format!("the address on line {}", d.line + 1)
    } else {
        "the address you are paying".to_string()
    };
    let what = match d.expiry {
        Expiry::Expired => "has expired",
        Expiry::ExpiresTooSoon => "expires before this payment could be mined",
    };
    let mut body = serde_json::json!({
        "error": format!("{whose} {what}; ask the recipient for a current one"),
        "reason": konclave_seal::build_status::DESTINATION_EXPIRED_REASON,
        "expiry": d.expiry,
    });
    if payroll {
        body["line"] = serde_json::json!(d.line + 1);
    }
    body
}

/// Does this engine error mean "this transaction spends from both shielded pools"?
///
/// Matched on text because that is what crossing a process boundary leaves us: `konclave-signer`
/// reports it as `anyhow!("mixed Orchard+Ironwood spends are not supported by this bridge")`. The
/// match is deliberately on the two pool names rather than the whole sentence, so a reworded
/// refusal still reads as the same refusal - the failure mode of an exact match here is silently
/// going back to the old behaviour, which is the thing being fixed.
///
/// `konclave-wasm` was made to emit this exact sentence too (#364), so the browser and the native
/// bridge tell a member the same thing about one cause.
fn is_mixed_pool(text: &str) -> bool {
    let t = text.to_ascii_lowercase();
    t.contains("mixed") && t.contains("orchard") && t.contains("ironwood")
}

/// Read `available` / `required` out of a wallet error, in either shape the engine emits.
///
/// There are TWO, and shipping a parser that knew only one is what let an unfundable proposal
/// through on the payment path while the payroll path refused it correctly:
///
///   payroll  (konclave-signer, Debug)  InsufficientFunds { available: Zatoshis(20000), required: Zatoshis(24000) }
///   payment  (zcash-devtool, Display)  Insufficient balance (have 501000, need 900010000 including fee)
///
/// The devtool renders the wallet error through `Display` (`Error::Wallet(e) => e.fmt(f)`), and
/// `zcash_client_backend`'s Display for this case is literally
/// "Insufficient balance (have {}, need {} including fee)". Both shapes are read from the crates,
/// not from a sample, and both are pinned by tests.
pub fn parse_insufficient_funds(stderr: &str) -> Option<(u64, u64)> {
    // Shape 1: the Debug rendering.
    if let Some(at) = stderr.find("InsufficientFunds") {
        let rest = &stderr[at..];
        let grab = |key: &str| -> Option<u64> {
            let i = rest.find(key)? + key.len();
            let tail = &rest[i..];
            let open = tail.find('(')? + 1;
            let close = tail[open..].find(')')?;
            tail[open..open + close].trim().parse::<u64>().ok()
        };
        if let (Some(a), Some(r)) = (grab("available:"), grab("required:")) {
            return Some((a, r));
        }
    }
    // Shape 2: the Display rendering.
    if let Some(at) = stderr.find("Insufficient balance") {
        let rest = &stderr[at..];
        let num_after = |key: &str| -> Option<u64> {
            let i = rest.find(key)? + key.len();
            let digits: String = rest[i..]
                .chars()
                .skip_while(|c| !c.is_ascii_digit())
                .take_while(|c| c.is_ascii_digit())
                .collect();
            digits.parse::<u64>().ok()
        };
        if let (Some(a), Some(r)) = (num_after("have"), num_after("need")) {
            return Some((a, r));
        }
    }
    None
}

/// Ask the WALLET whether this plan can be paid, before anyone is asked to approve or sign.
///
/// This is the only honest answer to "does it fit": the fee depends on which notes the wallet
/// selects, so no client-side estimate can be right. `build_within_cap` is what makes it cheap enough
/// to ask - it touches no share, needs no relay, no ceremony and nobody's attention, and it is
/// already step 1 of a real send. Asking it early costs one build; not asking it cost a payroll
/// that was proposed, approved by two people and signed by both before the engine refused it.
///
/// Work happens in a scratch directory that is removed afterwards, so a check never leaves a
/// payroll spec behind (see #297 on the send path's own leftovers).
///
/// `devices` is the most devices this vault's send can be sealed to
/// ([`crate::helper::sealing_devices_upper_bound`]): how large a transaction can still be signed
/// depends on it (#821).
pub fn funding_check(
    sc: &SendConfig,
    plan: &SpendPlan,
    devices: usize,
) -> Result<Funding, ToolError> {
    funding_check_capped(
        sc,
        plan,
        net_send::max_signable_actions_paying(devices, plan.addresses()),
    )
}

/// [`funding_check`] against a given action cap, so the refusal can be driven with the vectors the
/// repo has: none of them carries more actions than the real cap.
fn funding_check_capped(
    sc: &SendConfig,
    plan: &SpendPlan,
    max_actions: usize,
) -> Result<Funding, ToolError> {
    let probe_dir = format!("{}/funding-check", sc.work_dir);
    let _ = std::fs::remove_dir_all(&probe_dir);
    std::fs::create_dir_all(&probe_dir).map_err(ToolError::Io)?;
    // The proof of funds is ALWAYS built at the legacy fee (F3): a proposal that only fits at the
    // ZIP 2009 fee would pass here and come up `Short` after the quorum, the day a permission drops
    // (an old device unlocks, the operator's switch is turned). 5,000 is what it can always pay.
    let probe = SendConfig {
        work_dir: probe_dir.clone(),
        zip2009_permitted: false,
        zip2009_from: None,
        ..sc.clone()
    };
    let outcome = build_within_cap(&probe, plan, max_actions);
    // #427. Building is necessary and not sufficient: the wallet will happily select notes from
    // BOTH shielded pools when neither covers the amount alone, and the signing bridge refuses a
    // transaction that spends from both. Until now that refusal ran at `signer::extract` inside the
    // SEND (send.rs step 2), which is after the proposal exists, after the quorum approved it and
    // after everyone's attention was spent. Asking the same question here costs one more invocation
    // of a binary this function already located, and turns a post-quorum death into a refusal at
    // compose.
    //
    // `extract` is the question, not a new subcommand: it routes through `active_pool` and already
    // refuses a mix. That also means this works against the binary already deployed - nothing in
    // konclave-signer has to change or be rebuilt for it (#522).
    let crossed = match &outcome {
        Ok(bytes) => {
            // The same unproven bytes the builder just kept private: a private file, not the volume.
            // Could not write the probe: say nothing rather than report a refusal we did not
            // measure; the send path asks the same question again, so a miss here costs the old
            // behaviour, not a wrong answer.
            crate::secrets::with_private_file(bytes, |probe_pczt| {
                matches!(
                    signer::extract(&probe.konclave_signer, &probe_pczt.to_string_lossy()),
                    Err(e) if is_mixed_pool(&e.to_string())
                )
            })
            .unwrap_or(false)
        }
        Err(_) => false,
    };
    // #821. The same built transaction says how large its signing request will be. A PCZT that cannot
    // be read gives no answer here rather than a refusal we did not measure: the send counts again and
    // checks the request's exact size before it is published.
    let actions = outcome
        .as_ref()
        .ok()
        .and_then(|bytes| pczt::action_count_of(bytes).ok());
    let _ = std::fs::remove_dir_all(&probe_dir);
    if crossed {
        return Ok(Funding::CrossesPools);
    }
    if let Some(actions) = actions.filter(|a| *a > max_actions) {
        return Ok(Funding::TooLarge {
            actions,
            max: max_actions,
        });
    }
    match outcome {
        Ok(_) => Ok(Funding::Ok),
        Err(e) => {
            if let Some(d) = destination_expired_of(&e) {
                return Ok(Funding::DestinationExpired(d));
            }
            let text = e.to_string();
            match parse_insufficient_funds(&text) {
                Some((available, required)) => Ok(Funding::Short {
                    available,
                    required,
                }),
                // Not a funding problem: let the caller see the real error rather than reporting a
                // shortfall we did not measure.
                None => Err(e),
            }
        }
    }
}

/// The build a proposal and a send both use: the one place a transaction is fitted to the cap.
///
/// The signer takes the fewest notes, the largest first, so smaller notes are not taken while larger
/// ones cover the payment. Its change is split into up to
/// `konclave_seal::proposal::CHANGE_SPLIT_MAX` notes (so the vault keeps notes for parallel
/// spends), and leaving a large note's change can take more outputs; so when that build is
/// larger than the vault can sign, the same notes are asked for again with ONE change output, and the
/// smaller build is kept. Which notes are spent never changes between the two; only how the change is
/// paid. The cap itself is `max_actions`, which every caller reads from
/// [`net_send::max_signable_actions_paying`]: no number goes to the signer.
pub(crate) fn build_within_cap(
    sc: &SendConfig,
    plan: &SpendPlan,
    max_actions: usize,
) -> Result<Vec<u8>, ToolError> {
    let first = build_unproven(sc, plan)?;
    // A PCZT whose actions cannot be read is left to the checks after the build, as before.
    let Ok(first_actions) = pczt::action_count_of(&first) else {
        return Ok(first);
    };
    if first_actions <= max_actions {
        return Ok(first);
    }
    match build_unproven_with(sc, plan, true) {
        Ok(alt) if pczt::action_count_of(&alt).is_ok_and(|a| a < first_actions) => Ok(alt),
        // Not smaller, or the second build failed (a signer without the option, say): the first build
        // stands and the callers refuse it with its own count.
        _ => Ok(first),
    }
}

pub(crate) fn build_unproven(sc: &SendConfig, plan: &SpendPlan) -> Result<Vec<u8>, ToolError> {
    build_unproven_with(sc, plan, false)
}

/// [`build_unproven`], with the change paid to one output when `single_change`. Only
/// [`build_within_cap`] asks for that.
fn build_unproven_with(
    sc: &SendConfig,
    plan: &SpendPlan,
    single_change: bool,
) -> Result<Vec<u8>, ToolError> {
    // One builder for both plans (B3a). A single payment is a payroll of one line, so the same
    // strategy, policies and padding build it and nothing is left to `zcash-devtool pczt create`,
    // which took the address and the memo on its command line (visible to any process on the host).
    let one_line;
    let lines: &[PayrollDest] = match plan {
        SpendPlan::Payment {
            to,
            value_zat,
            memo,
        } => {
            one_line = [PayrollDest {
                address: to.clone(),
                value_zat: *value_zat,
                memo: memo.clone(),
            }];
            &one_line
        }
        SpendPlan::Payroll { lines } => lines,
    };
    // The spec is the most sensitive plaintext this process ever writes: every
    // beneficiary's name, address, amount and payslip memo, for the whole group. It used to
    // be written into `sc.work_dir` and left there - and on the hosted helper that
    // directory is the DURABLE Railway volume, so one payroll's roster outlived the send
    // by however long the vault existed (#297).
    //
    // It now goes through the same guard the unsealed shares use: a 0600 file on tmpfs when
    // /dev/shm exists (so on the helper it never reaches a disk), removed when the guard
    // drops - including on panic and on any error path below.
    let what = match plan {
        SpendPlan::Payment { .. } => "payment spec",
        SpendPlan::Payroll { .. } => "payroll spec",
    };
    let spec = serde_json::to_string(lines).map_err(|e| ToolError::parse(what, e.to_string()))?;
    // The unproven PCZT names the payee and the amount: the signer writes it to private temporary
    // storage, and the guard removes it on every return path, panics included.
    let out = crate::secrets::PrivateOutPath::new()
        .map_err(|e| ToolError::parse("built transaction output", e.to_string()))?;
    let out_path = out.path().to_string_lossy().into_owned();
    let from = sc.zip2009_from.map(|h| h.to_string());
    crate::secrets::with_private_file(spec.as_bytes(), |spec_path| {
        let spec_path = spec_path.to_string_lossy();
        let mut args = vec![
            "build-payroll",
            "--wallet",
            &sc.wallet_dir,
            "--account",
            &sc.account,
            "--spec",
            &spec_path,
            "--out",
            &out_path,
            "--network",
            &sc.network,
        ];
        // The permission, and the height it holds from. Absent, the signer pays 5,000.
        if sc.zip2009_permitted {
            args.push("--zip2009-permitted");
        }
        if let Some(from) = &from {
            args.extend(["--zip2009-from", from]);
        }
        if single_change {
            args.push("--single-change");
        }
        crate::tools::run(&sc.konclave_signer, &args, None)
    })
    .map_err(|e| ToolError::parse(what, e.to_string()))??;
    std::fs::read(&out_path).map_err(ToolError::Io)
}

/// A private place for one of a send's working files (the proven transaction, a signature, the signed
/// transaction): never under the work directory, and removed when the guard drops - on success, on an
/// error return and on panic. The same guard the built transaction uses, not a second mechanism.
fn private_work_file(what: &str) -> Result<crate::secrets::PrivateOutPath, ToolError> {
    #[cfg(test)]
    if what == "signed transaction" && tests::PRIVATE_STORAGE_FULL.with(|f| f.get()) {
        return Err(ToolError::parse(
            "private temporary storage",
            format!("could not create a file for the {what}: no space left on device"),
        ));
    }
    crate::secrets::PrivateOutPath::new().map_err(|e| {
        ToolError::parse(
            "private temporary storage",
            format!("could not create a file for the {what}: {e}"),
        )
    })
}

/// Build, prove and sign with the local shares of `approvers`, and stop: nothing is broadcast. The
/// dry run of the local bridge. Nothing the run wrote stays on disk when it returns, so no signed
/// transaction is left behind.
pub fn rehearse_send(
    sc: &SendConfig,
    plan: &SpendPlan,
    approvers: &[String],
) -> Result<SendOutcome, ToolError> {
    let signed = prepare_local(sc, plan, approvers)?;
    Ok(SendOutcome {
        txid: None,
        sighash: signed.sighash().to_string(),
        signatures: signed.signatures().to_vec(),
    })
}

/// The operator's command line: run the full spend and, unless `dry_run`, broadcast it with NO attempt
/// record (there is no proposal to record it against). A proposal is sent through
/// [`crate::send_record`] instead.
///
/// Handles multi-note spends: a transaction may consume several input notes, each a real
/// Orchard spend needing its own FROST signature (one ceremony round per randomizer).
pub fn orchestrate_send_untracked(
    sc: &SendConfig,
    plan: &SpendPlan,
    approvers: &[String],
    dry_run: bool,
) -> Result<SendOutcome, ToolError> {
    if dry_run {
        return rehearse_send(sc, plan, approvers);
    }
    let signed = prepare_local(sc, plan, approvers)?;
    let txid = broadcast_signed(sc, &signed)?;
    Ok(SendOutcome {
        txid: Some(txid),
        sighash: signed.sighash().to_string(),
        signatures: signed.signatures().to_vec(),
    })
}

/// Build, prove and sign with the local shares of `approvers`, and stop BEFORE the broadcast. The
/// local bridge sends a proposal through [`crate::send_record`] with this as its preparation, so a
/// proposal's transaction leaves only after its attempt is on record.
pub(crate) fn prepare_local(
    sc: &SendConfig,
    plan: &SpendPlan,
    approvers: &[String],
) -> Result<SignedSend, ToolError> {
    std::fs::create_dir_all(&sc.work_dir).map_err(ToolError::Io)?;

    // 5-D.3: the signing set is WHO APPROVED. Resolve the first `threshold` approvers to
    // their configs - the ceremony signs with exactly those members' shares, not a fixed set.
    let mut signers: Vec<&CeremonyMember> = Vec::new();
    for a in approvers {
        if let Some(m) = sc.members.iter().find(|m| m.name.eq_ignore_ascii_case(a)) {
            if !signers.iter().any(|s| s.name == m.name) {
                signers.push(m);
            }
        }
        if signers.len() == sc.threshold {
            break;
        }
    }
    if signers.len() < sc.threshold {
        return Err(ToolError::parse(
            "ceremony",
            format!(
                "need {} approvers with a known key; found {} (approvers: {:?})",
                sc.threshold,
                signers.len(),
                approvers
            ),
        ));
    }
    let signer_pks: Vec<String> = signers.iter().map(|m| m.pubkey.clone()).collect();

    // 5-E: resolve each signer's config path. A `.sealed` config is unsealed to an
    // ephemeral 0600 file (kept alive by `_config_guards` for the whole ceremony, then
    // deleted) - the share is never in cleartext on disk.
    // C2: the sealing key comes from the OS keychain when configured, else the 0600 file.
    let key: Option<Zeroizing<[u8; 32]>> = match (&sc.sealing_keychain_id, &sc.sealing_key_file) {
        (Some(vault_id), _) => {
            use crate::secrets::KeyStore;
            let k = crate::secrets::KeychainStore
                .get_or_create_key(vault_id)
                .map_err(|e| ToolError::parse("keychain", e.to_string()))?;
            Some(Zeroizing::new(k))
        }
        (None, Some(f)) => Some(read_key_file(f)?),
        (None, None) => None,
    };
    let mut _config_guards: Vec<crate::secrets::UnsealedFile> = Vec::new();
    let mut configs: Vec<String> = Vec::with_capacity(signers.len());
    for m in &signers {
        if m.config.ends_with(".sealed") {
            let key: &[u8; 32] = key.as_deref().ok_or_else(|| {
                ToolError::parse(
                    "secrets",
                    "sealed config, but no sealing_key_file in the ceremony",
                )
            })?;
            let sealed = std::fs::read(&m.config).map_err(ToolError::Io)?;
            let uf = crate::secrets::unseal_to_file(&sealed, key)
                .map_err(|e| ToolError::parse("secrets", e.to_string()))?;
            configs.push(uf.path().to_string_lossy().into_owned());
            _config_guards.push(uf);
        } else {
            configs.push(m.config.clone());
        }
    }
    let coordinator_config = configs[0].clone();
    let participant_configs = configs;

    // 1) build the (unproven) PCZT: a payment or a payroll, both by `konclave-signer build-payroll`.
    let tx1 = build_unproven(sc, plan)?;

    // 2) prove it (ZK proofs, local).
    let tx2 = pczt::prove(&sc.devtool, &sc.wallet_dir, &tx1)?;
    let tx2_file = private_work_file("proven transaction")?;
    let tx2_path = tx2_file.path().to_string_lossy().into_owned();
    std::fs::write(&tx2_path, &tx2).map_err(ToolError::Io)?;

    // 3) extract the sighash + the per-spend randomizers the ceremony must sign.
    let input = signer::extract(&sc.konclave_signer, &tx2_path)?;
    if input.randomizers.is_empty() {
        return Err(ToolError::parse("ceremony", "no real spends to sign"));
    }
    let sighash_hex = hex_encode(&input.sighash);

    // 4) start frostd fresh (killed on drop → no stale session survives the call).
    let _frostd = Frostd::start(
        &sc.frostd,
        &sc.frostd_cert,
        &sc.frostd_key,
        &sc.frostd_ip,
        sc.frostd_port,
    )?; // start() now blocks until frostd accepts connections (no magic sleep)

    // 5) one ceremony per real spend → collect every (action_index, signature). The
    //    message is the same sighash; each spend re-randomizes it with its own alpha.
    let mut signatures = Vec::with_capacity(input.randomizers.len());
    for r in input.randomizers.iter() {
        let alpha_hex = hex_encode(&r.alpha);
        let sig_file = private_work_file("signature")?;
        let sig_path = sig_file.path().to_string_lossy().into_owned();
        let sig = run_ceremony(
            sc,
            &coordinator_config,
            &participant_configs,
            &signer_pks,
            &sighash_hex,
            &alpha_hex,
            &sig_path,
        )?;
        signatures.push((r.action_index, sig));
        // Let the completed session settle before the next round's fresh session.
        thread::sleep(Duration::from_millis(300));
    }

    // 6) inject every signature back into the PCZT (inject verifies each).
    let tx3_file = private_work_file("signed transaction")?;
    let tx3_path = tx3_file.path().to_string_lossy().into_owned();
    signer::inject(&sc.konclave_signer, &tx2_path, &tx3_path, &signatures)?;

    // 7) describe it from the signed bytes. The broadcast is the caller's step.
    SignedSend::describe(
        &tx3_path,
        &input.sighash,
        signatures.iter().map(|(_, s)| hex_encode(s)).collect(),
    )
}

/// A transaction that is built, proven and signed by the quorum, and not yet broadcast.
///
/// This is the seam between "signed" and "on the network". Its fields are private and nothing outside
/// this module can build one, so the only way to broadcast a signed transaction is to hold one of
/// these, and the only callers that take one are [`crate::send_record`] (which records the attempt
/// first, for the coordinator and the local bridge) and the operator's command line
/// ([`orchestrate_send_untracked`], [`net_orchestrate_send_untracked`]), which has no proposal.
#[derive(Clone)]
pub struct SignedSend {
    txid: String,
    sighash: String,
    signatures: Vec<String>,
    expiry_height: u32,
    /// The consensus branch the signed PCZT is under, read from the same bytes as the expiry.
    branch_id: u32,
    /// The signed PCZT, held as bytes: the expiry that gets recorded and the transaction that gets
    /// broadcast are read from the SAME bytes, not from a file that could change between the two.
    tx3: Vec<u8>,
}

/// The signed PCZT names the recipients, the amounts and the memos, which must never be logged or
/// persisted (#297): so `Debug` leaves the bytes out, and a stray `{:?}` cannot print them.
impl std::fmt::Debug for SignedSend {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SignedSend")
            .field("txid", &self.txid)
            .field("expiry_height", &self.expiry_height)
            .field("tx3_bytes", &self.tx3.len())
            .finish_non_exhaustive()
    }
}

impl SignedSend {
    /// Describe a signed PCZT: its id from the sighash the devices signed, its expiry from the PCZT.
    /// Failing to read either is an error: a transaction we cannot describe is not one we can record,
    /// and so not one to send.
    fn describe(
        tx3_path: &str,
        sighash: &[u8; 32],
        signatures: Vec<String>,
    ) -> Result<Self, ToolError> {
        let tx3 = std::fs::read(tx3_path).map_err(ToolError::Io)?;
        Self::from_bytes(tx3, sighash, signatures)
    }

    pub(crate) fn from_bytes(
        tx3: Vec<u8>,
        sighash: &[u8; 32],
        signatures: Vec<String>,
    ) -> Result<Self, ToolError> {
        Ok(SignedSend {
            expiry_height: pczt::expiry_height_of(&tx3)?,
            branch_id: pczt::consensus_branch_of(&tx3)?,
            txid: pczt::txid_from_sighash(sighash),
            sighash: hex_encode(sighash),
            signatures,
            tx3,
        })
    }

    /// The transaction's id, derived from the sighash the devices signed (for a transaction with no
    /// transparent input they are the same digest, byte-reversed), so it is known BEFORE the broadcast.
    pub fn txid(&self) -> &str {
        &self.txid
    }
    /// The shielded sighash the quorum signed (hex).
    pub fn sighash(&self) -> &str {
        &self.sighash
    }
    /// The aggregate signatures, one hex per real spend.
    pub fn signatures(&self) -> &[String] {
        &self.signatures
    }
    /// The height the signed transaction itself expires at, read from the PCZT. `0` means none.
    pub fn expiry_height(&self) -> u32 {
        self.expiry_height
    }
    /// The consensus branch the signed transaction is under, read from the PCZT.
    pub fn branch_id(&self) -> u32 {
        self.branch_id
    }

    /// A signed send for tests that never touch the engine. Not available outside `cfg(test)`.
    #[cfg(test)]
    pub(crate) fn for_test(txid: &str, expiry_height: u32) -> Self {
        SignedSend {
            txid: txid.into(),
            sighash: "ab".repeat(32),
            signatures: vec!["cd".repeat(64)],
            expiry_height,
            branch_id: konclave_seal::epochs::NU6_3,
            tx3: Vec::new(),
        }
    }
}

/// Broadcast a signed transaction and return the txid the tool reports. `pub(crate)`: outside this
/// crate a transaction is broadcast only through the send record or through the two `_untracked`
/// functions of the operator's command line, whose names say they keep no record.
pub(crate) fn broadcast_signed(sc: &SendConfig, signed: &SignedSend) -> Result<String, ToolError> {
    broadcast_bytes(sc, &signed.tx3)
}

/// The one call both send paths make to put signed bytes on the network: the config's servers when
/// it has a list (the hosted coordinator), otherwise its one server. It starts on the server the
/// operation has been using, `sc.lightwalletd`.
fn broadcast_bytes(sc: &SendConfig, signed: &[u8]) -> Result<String, ToolError> {
    let servers = broadcast_servers(sc);
    crate::lightclient::broadcast(
        &sc.devtool,
        &sc.wallet_dir,
        &servers,
        &sc.lightwalletd,
        signed,
    )
}

/// The servers a broadcast may use. Without a list (the local bridge, the CLI, a config read from a
/// file) the one string is ONE server, never split: sync and DKG use it whole, so the broadcast does too.
fn broadcast_servers(sc: &SendConfig) -> crate::lightclient::Servers {
    match &sc.servers {
        Some(s) => s.clone(),
        None => crate::lightclient::Servers::single(&sc.lightwalletd, &sc.network),
    }
}

/// Architecture B - build, prove and collect the quorum's signature for a browser-DKG vault, and stop
/// BEFORE the broadcast. The helper builds and proves the PCZT for the vault's own address,
/// publishes the signing request into a relay room, and waits for the browser devices to return
/// the aggregate FROST signature; then it injects it. The devices' shares never reach this process -
/// it sees only public transaction data and the view-only wallet, consistent with "internal
/// transparency, external privacy".
///
/// Broadcasting is a separate step ([`broadcast_signed`]) on purpose: a send that builds and
/// broadcasts inside one call leaves no moment to record that a transaction is about to leave.
///
/// This is live integration glue (real HTTP via `curl`, real binaries); it is not exercised by CI,
/// and is validated end to end on testnet. The pure protocol + handshake it composes ARE unit-tested
/// (see `net_send`, `relay_client`).
#[allow(clippy::too_many_arguments)]
pub fn net_prepare_send(
    sc: &SendConfig,
    plan: &SpendPlan,
    relay_base: &str,
    room: &str,
    // The vault's registered device comms pubkeys (#63): the request is SEALED to these, so the
    // relay carries only ciphertext. Empty = plaintext (compat until every device has registered).
    device_pubs: &[String],
    max_polls: u32,
    poll_delay: Duration,
    // The chain tip for the build hold, the branch check and the fee guard, read once per send (see
    // `EpochGate::chain_tip`). The hosted coordinator passes `helper::settle_wallet`'s (a forced sync, the
    // one reader of the wallet, #637); the operator's command line, which has no vault directory,
    // reads the wallet as it stands.
    tip: &dyn Fn() -> Result<u64, ToolError>,
) -> Result<SignedSend, ToolError> {
    let client = RelayClient::new(
        CurlTransport::default(),
        relay_base.trim_end_matches('/'),
        room,
        "helper",
    );
    net_prepare_send_with(sc, plan, &client, device_pubs, max_polls, poll_delay, tip)
}

/// [`net_prepare_send`] over any relay transport, so a test can drive the whole path with an
/// in-memory relay and stand-in tools.
pub fn net_prepare_send_with<T: Transport>(
    sc: &SendConfig,
    plan: &SpendPlan,
    client: &RelayClient<T>,
    device_pubs: &[String],
    max_polls: u32,
    poll_delay: Duration,
    tip: &dyn Fn() -> Result<u64, ToolError>,
) -> Result<SignedSend, ToolError> {
    // The live gate: mainnet's table, and the caller's tip (read once per send).
    let gate = live_gate(tip);
    net_prepare_send_gated(sc, plan, client, device_pubs, max_polls, poll_delay, &gate)
}

/// The live gate: mainnet's table, the caller's tip and the coordinator's clock.
fn live_gate<'a>(tip: &'a dyn Fn() -> Result<u64, ToolError>) -> EpochGate<'a> {
    EpochGate {
        table: &konclave_seal::epochs::MAINNET,
        tip,
        now: &crate::epoch::system_unix,
    }
}

/// [`net_prepare_send_with`] against a given epoch gate, so the hold and the branch check can be
/// driven with a test table of its own.
pub fn net_prepare_send_gated<T: Transport>(
    sc: &SendConfig,
    plan: &SpendPlan,
    client: &RelayClient<T>,
    device_pubs: &[String],
    max_polls: u32,
    poll_delay: Duration,
    gate: &EpochGate<'_>,
) -> Result<SignedSend, ToolError> {
    prepare_capped(
        sc,
        plan,
        client,
        device_pubs,
        max_polls,
        poll_delay,
        gate,
        // The devices this request is really sealed to (none: it goes out in plaintext).
        net_send::max_signable_actions_paying(device_pubs.len(), plan.addresses()),
    )
}

/// [`net_prepare_send_gated`] against a given action cap (see [`funding_check_capped`]).
#[allow(clippy::too_many_arguments)]
fn prepare_capped<T: Transport>(
    sc: &SendConfig,
    plan: &SpendPlan,
    client: &RelayClient<T>,
    device_pubs: &[String],
    max_polls: u32,
    poll_delay: Duration,
    gate: &EpochGate<'_>,
    max_actions: usize,
) -> Result<SignedSend, ToolError> {
    std::fs::create_dir_all(&sc.work_dir).map_err(ToolError::Io)?;
    let payroll = matches!(plan, SpendPlan::Payroll { .. });

    // 0) the build hold: no new transaction is built for a branch that is about to stop being valid.
    // Both a single payment and a payroll go through `build_within_cap` below, so one gate covers both.
    let tip = gate.tip()?;
    if let Some(text) = crate::epoch::hold_before_build(gate.table, tip) {
        return Err(crate::epoch::refusal(text));
    }
    // The fee guard's tip, read here, before the build, like the hold's (#969): on a one-row table
    // the hold did not read the chain, and the guard refuses a tip of 0.
    let fee_tip = gate.chain_tip(tip)?;

    // 1) build + prove the PCZT for the vault's own address.
    let tx1 = build_within_cap(sc, plan, max_actions)?;
    // The guard: the coordinator reads the fee its own build pays, with the reader the devices judge
    // with, and refuses its own transaction if the rule for this vault at this height does not permit
    // it. The next block is the target the wallet builds for.
    crate::fee::guard_built_fee(
        &tx1,
        fee_tip,
        sc.is_mainnet(),
        sc.zip2009_permitted,
        sc.zip2009_from,
    )?;
    // #821. Notes can change between the proposal and the send, so the count asked at proposal time is
    // asked again, before the prove spends a minute on a transaction nobody can sign. A PCZT this
    // cannot read goes on: the exact size check below is the guard.
    if let Ok(actions) = pczt::action_count_of(&tx1) {
        if actions > max_actions {
            return Err(net_send::TooLarge {
                actions,
                max: max_actions,
                payroll,
            }
            .into_error());
        }
    }
    let tx2 = pczt::prove(&sc.devtool, &sc.wallet_dir, &tx1)?;
    // The engine chooses the target height and the branch. What it built must be on the branch of
    // the epoch the next block belongs to, and a long-lived crossing must not be built close to an
    // upgrade: else the devices would sign a transaction the network refuses (or one that holds the
    // vault's note for weeks). Read from the PCZT's own bytes, and checked before the room opens.
    crate::epoch::check_built(
        gate.table,
        tip,
        (gate.now)(),
        pczt::consensus_branch_of(&tx2)?,
        pczt::expiry_height_of(&tx2)?,
    )?;
    // The proven and the signed transaction name the payees and the amounts: they live in private
    // temporary storage, owned by these guards, and are removed when the step no longer needs them and
    // on every way out of this function. The signer still takes paths.
    let tx2_file = private_work_file("proven transaction")?;
    let tx2_path = tx2_file.path().to_string_lossy().into_owned();
    std::fs::write(&tx2_path, &tx2).map_err(ToolError::Io)?;

    // 2) extract the sighash + per-spend randomizers the devices must sign.
    let input = signer::extract(&sc.konclave_signer, &tx2_path)?;
    if input.randomizers.is_empty() {
        return Err(ToolError::parse("net-send", "no real spends to sign"));
    }

    // 3) publish the signing request into the vault's relay room. What goes in is the published copy
    // of the PCZT (see `pczt::published_copy`); `tx2` stays whole, to apply the signatures to.
    let published = pczt::published_copy(&tx2)?;
    let req = net_send::SignRequest::from_signing_input(&input, &published);
    // #821. The exact answer to "can the devices be asked to sign this": the request's own length
    // against what the relay accepts. The count above rests on a size model; this rests on nothing.
    // Over it, the relay would refuse the post with a 413 after the build and the prove, and the send
    // would die as a relay failure. The count it reports is the real one, and the most that could
    // have fitted is below it (the model said otherwise, which is the case this check exists for).
    let wire =
        net_send::seal_request_wire(&req, device_pubs).map_err(|e| ToolError::parse("relay", e))?;
    if wire.len() > net_send::RELAY_MAX_DATA {
        let actions = pczt::action_count_of(&tx2)?;
        return Err(net_send::TooLarge {
            actions,
            max: max_actions.min(actions.saturating_sub(1)),
            payroll,
        }
        .into_error());
    }
    let posted = client
        .post(&wire)
        .map_err(|e| ToolError::parse("relay", e))?;

    // 4) poll until the devices return the aggregate signatures (or we time out).
    //
    // Start STRICTLY AFTER our own request, which is what `publish_request` returns the sequence
    // for. Starting at 0 read the room from the beginning and found the PREVIOUS payment's
    // response: the signing room is permanent per vault, so an old `net-sign-response` sits in it
    // for as long as the room lives. Those signatures are structurally valid - same real-spend
    // index, same 64 bytes, so `into_sigs` accepts them - and only the cryptography catches it,
    // as `IronwoodSign(InvalidExternalSignature)` at inject time. Every send after the first one
    // in a room failed that way until the room expired (#358).
    // Each candidate is tried into its own private file, which goes at once if the candidate does not
    // verify; the one that does is kept here until its bytes are read.
    let accepted: std::cell::RefCell<Option<crate::secrets::PrivateOutPath>> =
        std::cell::RefCell::new(None);
    let no_file: std::cell::RefCell<Option<ToolError>> = std::cell::RefCell::new(None);
    // The last time the signer's check did not run (it could not start, or could not write its
    // output): said at the end instead of "timed out", which would hide why nothing was accepted.
    let last_inject_error: std::cell::RefCell<Option<ToolError>> = std::cell::RefCell::new(None);
    let mut since = posted;
    let mut collected = None;
    let mut retries = net_send::Retries::default();
    // Asked once per send, so a signer swapped under a running coordinator is read for what it is.
    let speaks = signer::speaks_refusal_status(&sc.konclave_signer);
    for _ in 0..max_polls {
        // Verify each candidate by trial-injecting it: `inject` checks every redpallas signature
        // as it applies it, so a real device's response injects cleanly (and its file is then the
        // signed tx, ready to broadcast) while a bogus response an outsider posted into the public
        // room fails the crypto and is SKIPPED - noise, not a kill (#391). Before this, the send
        // accepted the first structurally-valid message and died at inject, so any outsider could
        // DoS every send by posting one junk response. (Cost: an inject subprocess per structurally
        // -valid candidate. Authenticating room writes, #63, would stop the injection at the
        // source.)
        // A refusal by the signer's check judges the candidate; any other failure (the signer could
        // not start, the PCZT could not be read or written) says nothing about it, and the candidate
        // is read again on a later poll instead of being lost.
        let verify = |sigs: &net_send::SpendSigs| {
            // A file that cannot be made says nothing about the response, and this poll ends the send
            // with that error (below) instead of reading the answer again: keep the error, and say it.
            let out = match private_work_file("signed transaction") {
                Ok(out) => out,
                Err(e) => {
                    *no_file.borrow_mut() = Some(e);
                    return net_send::Verdict::CouldNotRun;
                }
            };
            let out_path = out.path().to_string_lossy().into_owned();
            let result = signer::inject(&sc.konclave_signer, &tx2_path, &out_path, sigs);
            let verdict = signer::inject_verdict(&result, speaks);
            if verdict == net_send::Verdict::Valid {
                *accepted.borrow_mut() = Some(out);
            } else if verdict == net_send::Verdict::CouldNotRun {
                *last_inject_error.borrow_mut() = result.err();
            }
            verdict
        };
        let (found, next) =
            net_send::collect_response_retrying(client, &req, since, verify, &mut retries)
                .map_err(|e| ToolError::parse("relay", e))?;
        since = next;
        if found.is_none() {
            if let Some(e) = no_file.borrow_mut().take() {
                return Err(e);
            }
        }
        if found.is_some() {
            collected = found;
            break;
        }
        thread::sleep(poll_delay);
    }
    // The accepted response was already injected by `verify`; `accepted` holds the signed tx. `sigs`
    // is still used below to record the ceremony's signatures.
    let sigs = match collected {
        Some(sigs) => sigs,
        None => {
            // Compose rather than replace: an old inject error must not stand in for the timeout.
            return Err(match last_inject_error.into_inner() {
                Some(e) => ToolError::parse(
                    "net-send",
                    format!(
                        "timed out waiting for the devices' signatures; the signer's check could not run on an answer: {e}"
                    ),
                ),
                None => ToolError::parse("net-send", "timed out waiting for the devices' signatures"),
            });
        }
    };

    // The build no longer needs the proven transaction.
    drop(tx2_file);

    // 5) read what a later send needs to judge this one - the transaction's own expiry, from the signed
    // PCZT, and its id, from the sighash - out of the very bytes that will be broadcast.
    let tx3_file = accepted
        .into_inner()
        .ok_or_else(|| ToolError::parse("net-send", "no verified signed transaction"))?;
    let tx3_path = tx3_file.path().to_string_lossy().into_owned();
    let described = SignedSend::describe(
        &tx3_path,
        &input.sighash,
        sigs.iter().map(|(_, s)| hex_encode(s)).collect(),
    );
    // Read into memory: the file is not needed, and goes now.
    drop(tx3_file);
    described
}

/// The operator's command line (`konclave net-send`): prepare, and broadcast unless `dry_run`, with NO
/// record of the attempt. It has no proposal and no vault directory, and runs at a terminal with the
/// operator watching, which is not the hosted coordinator's situation. The hosted coordinator must
/// not call this: it goes through [`crate::send_record::send_proposal`], and a test fails the build if
/// `helper-server` names this function.
#[allow(clippy::too_many_arguments)]
pub fn net_orchestrate_send_untracked(
    sc: &SendConfig,
    plan: &SpendPlan,
    relay_base: &str,
    room: &str,
    device_pubs: &[String],
    dry_run: bool,
    max_polls: u32,
    poll_delay: Duration,
) -> Result<SendOutcome, ToolError> {
    // The operator's terminal: no vault directory to sync under, the wallet as it stands.
    let tip = || crate::wallet::balance(&sc.devtool, &sc.wallet_dir).map(|b| b.chain_tip_height);
    let signed = net_prepare_send(
        sc,
        plan,
        relay_base,
        room,
        device_pubs,
        max_polls,
        poll_delay,
        &tip,
    )?;
    let txid = if dry_run {
        None
    } else {
        Some(broadcast_signed(sc, &signed)?)
    };
    Ok(SendOutcome {
        txid,
        sighash: signed.sighash.clone(),
        signatures: signed.signatures.clone(),
    })
}

/// Coordinator + participants run concurrently (they block on each other via frostd), as
/// on separate devices in the product. Here they are threads on one box.
#[allow(clippy::too_many_arguments)]
fn run_ceremony(
    sc: &SendConfig,
    coordinator_config: &str,
    participant_configs: &[String],
    signer_pks: &[String],
    sighash_hex: &str,
    randomizer_hex: &str,
    sig_path: &str,
) -> Result<[u8; 64], ToolError> {
    // Owned copies so each closure is 'static.
    let fc = sc.frost_client.clone();
    let coord_cfg = coordinator_config.to_string();
    let server_url = sc.server_url.clone();
    let group = sc.group.clone();
    let signers = signer_pks.to_vec();
    let sighash = sighash_hex.to_string();
    let randomizer = randomizer_hex.to_string();
    let sig_out = sig_path.to_string();

    // Coordinator: creates the session and collects the aggregate signature.
    let coordinator = thread::spawn(move || {
        let signer_refs: Vec<&str> = signers.iter().map(String::as_str).collect();
        run_coordinator(
            &fc,
            &coord_cfg,
            &server_url,
            &group,
            &signer_refs,
            &sighash,
            Some(&randomizer),
            &sig_out,
        )
    });

    // Let the session register before participants join.
    thread::sleep(Duration::from_millis(700));

    // Participants: each contributes its share (auto-confirming the sign prompt).
    let mut participants = Vec::new();
    for cfg in participant_configs {
        let fc = sc.frost_client.clone();
        let cfg = cfg.clone();
        let server_url = sc.server_url.clone();
        let group = sc.group.clone();
        participants.push(thread::spawn(move || {
            run_participant(&fc, &cfg, &server_url, &group)
        }));
    }
    for p in participants {
        p.join()
            .map_err(|_| ToolError::parse("ceremony", "a participant thread panicked"))??;
    }

    coordinator
        .join()
        .map_err(|_| ToolError::parse("ceremony", "the coordinator thread panicked"))?
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push_str(&format!("{b:02x}"));
    }
    s
}

/// Read the 32-byte sealing key from a file (raw bytes, 0600). The product keeps this in
/// the OS keychain; the file is the local-first stand-in.
fn read_key_file(path: &str) -> Result<Zeroizing<[u8; 32]>, ToolError> {
    // Hold both the raw file bytes and the extracted key in `Zeroizing` (M4): the sealing
    // key never lingers in freed memory after the ceremony.
    let bytes = Zeroizing::new(std::fs::read(path).map_err(ToolError::Io)?);
    if bytes.len() != 32 {
        return Err(ToolError::parse(
            "secrets",
            format!("key file must be 32 bytes, has {} ({path})", bytes.len()),
        ));
    }
    let mut k = Zeroizing::new([0u8; 32]);
    k.copy_from_slice(&bytes);
    Ok(k)
}

#[cfg(test)]
mod tests {
    use super::*;

    // The Ironwood vector the signer's own tests use. Its sighash is `konclave-signer extract`'s, its
    // txid is `zcash-devtool pczt inspect`'s, its expiry was decoded by hand: none of them comes from
    // the code under test.
    const VECTOR: &[u8] =
        include_bytes!("../../konclave-signer/tests/vectors/ironwood_single_spend.proven.pczt");
    // A second PCZT of the same engine, for the bytes `prove` prints in the preparing test below.
    const PROVEN: &[u8] =
        include_bytes!("../../konclave-signer/tests/vectors/ironwood_zero_value_spend.proven.pczt");
    fn vector_sighash() -> [u8; 32] {
        let hex = "332de126200c22131337474ae50367218ec87815c23d297dcdc8278ecb8903b0";
        konclave_seal::hex::decode_exact(hex).unwrap()
    }

    /// The wiring between what the quorum signed and what gets recorded: the id comes from THE
    /// SIGHASH, the expiry from THE PCZT, the signatures are carried, and the transaction that is
    /// held for broadcast is those same bytes.
    #[test]
    fn a_signed_send_describes_the_transaction_it_will_broadcast() {
        let dir = std::env::temp_dir().join(format!("konclave-signed-send-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("net-tx3-signed.pczt");
        std::fs::write(&path, VECTOR).unwrap();

        let s = SignedSend::describe(
            path.to_str().unwrap(),
            &vector_sighash(),
            vec!["cd".repeat(64)],
        )
        .expect("the vector describes");
        assert_eq!(
            s.txid(),
            "b00389cb8e27c8cd7d293dc21578c88e216703e54a47371313220c2026e12d33"
        );
        assert_eq!(s.expiry_height(), 4_203_034);
        assert_eq!(
            s.sighash(),
            "332de126200c22131337474ae50367218ec87815c23d297dcdc8278ecb8903b0"
        );
        assert_eq!(s.signatures(), ["cd".repeat(64)]);
        assert_eq!(s.tx3, VECTOR);
        std::fs::remove_dir_all(&dir).ok();
    }

    /// The device the stand-in relay answers as, when a request is sealed.
    fn room_device() -> konclave_seal::DeviceKey {
        konclave_seal::DeviceKey::from_secret_bytes(&[7; 32])
    }

    /// A relay that plays the devices: when the helper's signing request lands in the room it posts
    /// the quorum's answer (one signature per requested spend) as another party. A real `RelayState`
    /// underneath, no sockets.
    struct DevicesOnTheRelay {
        state: std::sync::Arc<crate::relay::RelayState>,
        /// The `pczt_hex` of every signing request posted into the room, opened if it was sealed to
        /// `room_device`; a post that cannot be read is here as it was sent.
        published: std::sync::Arc<std::sync::Mutex<Vec<String>>>,
        /// How many other responses are posted into the room before the devices' answer.
        extra: usize,
    }
    impl DevicesOnTheRelay {
        fn call(&self, method: &str, url: &str, body: &[u8]) -> Result<Vec<u8>, String> {
            let raw = &url[url.find("/api/relay/").unwrap()..];
            let path = raw.split('?').next().unwrap();
            let r = self.state.handle(method, path, raw, body, 1000);
            (r.status == 200)
                .then_some(r.body)
                .ok_or(format!("relay {}", r.status))
        }
    }
    impl Transport for DevicesOnTheRelay {
        fn post(&self, url: &str, body: &[u8]) -> Result<Vec<u8>, String> {
            let posted = self.call("POST", url, body)?;
            let outer: serde_json::Value = serde_json::from_slice(body).unwrap();
            let data = outer["data"].as_str().unwrap_or_default();
            // Sealed or not, as a device reads it.
            let opened = konclave_seal::envelope::open_envelope(
                &room_device(),
                net_send::SEALED_REQUEST_KIND,
                data,
            )
            .ok();
            let request = opened.as_deref().unwrap_or(data.as_bytes());
            let read = serde_json::from_slice::<net_send::SignRequest>(request);
            // What no device here can read still reached the room, so it is recorded whole.
            self.published.lock().unwrap().push(match &read {
                Ok(req) => req.pczt_hex.clone(),
                Err(_) => data.to_string(),
            });
            if let Ok(req) = read {
                let answer = net_send::SignResponse {
                    kind: net_send::RESPONSE_KIND.to_string(),
                    sigs: req
                        .spends
                        .iter()
                        .map(|s| net_send::SigResp {
                            index: s.index,
                            sig: "ab".repeat(64),
                        })
                        .collect(),
                };
                let mut bogus = answer.clone();
                for s in &mut bogus.sigs {
                    s.sig = "cd".repeat(64);
                }
                for _ in 0..self.extra {
                    let msg = serde_json::json!({ "from": "other_writer",
                        "data": serde_json::to_string(&bogus).unwrap() });
                    self.call("POST", url, msg.to_string().as_bytes())?;
                }
                let msg = serde_json::json!({ "from": "device",
                    "data": serde_json::to_string(&answer).unwrap() });
                self.call("POST", url, msg.to_string().as_bytes())?;
            }
            Ok(posted)
        }
        fn get(&self, url: &str) -> Result<Vec<u8>, String> {
            self.call("GET", url, &[])
        }
    }

    /// `net_prepare_send_with` against stand-ins for the engine's tools and a relay that answers like
    /// the devices, with `proven_bytes` as what the stand-in `prove` prints. Returns what came out and
    /// the `pczt_hex` of every signing request the room was shown.
    #[cfg(unix)]
    fn prepare_against_stand_ins(
        tag: &str,
        proven_bytes: &[u8],
    ) -> (Result<SignedSend, ToolError>, Vec<String>) {
        prepare_against_stand_ins_with_extra(tag, proven_bytes, 0)
    }

    /// The same, with `extra` other responses posted before the devices' answer. The stand-in `inject`
    /// accepts only the devices' signature, as the real one does, so the answer is told from the
    /// others by what it carries.
    #[cfg(unix)]
    fn prepare_against_stand_ins_with_extra(
        tag: &str,
        proven_bytes: &[u8],
        extra: usize,
    ) -> (Result<SignedSend, ToolError>, Vec<String>) {
        let (result, seen, _) =
            prepare_against_stand_ins_as(tag, proven_bytes, extra, None, &[], None, false);
        (result, seen)
    }

    /// The same, with what the stand-in `create` prints (`None`: bytes that are not a PCZT), the
    /// devices the request is sealed to, and the action cap (#821).
    #[cfg(unix)]
    fn prepare_against_stand_ins_as(
        tag: &str,
        proven_bytes: &[u8],
        extra: usize,
        unproven: Option<&[u8]>,
        device_pubs: &[String],
        max_actions: Option<usize>,
        payroll: bool,
    ) -> (Result<SignedSend, ToolError>, Vec<String>, bool) {
        prepare_against_stand_ins_faulty(
            tag,
            proven_bytes,
            extra,
            unproven,
            device_pubs,
            max_actions,
            payroll,
            "utest1x",
            Fault::None,
        )
    }

    /// What the stand-in signer gets wrong, to reach each way out of the send after the proven
    /// transaction was written.
    #[cfg(unix)]
    #[derive(Clone, Copy)]
    enum Fault {
        None,
        /// `extract` fails.
        ExtractFails,
        /// `inject` writes bytes that are not a PCZT, so the signed transaction cannot be described.
        SignedUnreadable,
        /// `inject` exits 1 for every candidate (the check did not run, as when it cannot write).
        InjectFails,
    }

    /// Every path a stand-in signer was handed that lives outside `dir` (the private files), and every
    /// working file left in the work directory: neither may hold a send's transaction once the send
    /// is over. Returns how many private paths were seen, so a test can tell it looked at something.
    #[cfg(unix)]
    fn assert_no_send_files_left(dir: &std::path::Path, log: &std::path::Path) -> usize {
        let work = dir.join("work");
        if let Ok(rd) = std::fs::read_dir(&work) {
            let left: Vec<_> = rd.flatten().map(|e| e.file_name()).collect();
            assert!(left.is_empty(), "left in the work dir: {left:?}");
        }
        let seen = std::fs::read_to_string(log).unwrap_or_default();
        let mut private = std::collections::BTreeSet::new();
        for word in seen.split_whitespace() {
            let p = std::path::Path::new(word);
            if p.is_absolute() && !p.starts_with(dir) {
                private.insert(p.to_path_buf());
            }
        }
        for p in &private {
            assert!(!p.exists(), "a send's file was left at {}", p.display());
        }
        private.len()
    }

    #[cfg(unix)]
    #[allow(clippy::too_many_arguments)]
    fn prepare_against_stand_ins_faulty(
        tag: &str,
        proven_bytes: &[u8],
        extra: usize,
        unproven: Option<&[u8]>,
        device_pubs: &[String],
        max_actions: Option<usize>,
        payroll: bool,
        to: &str,
        fault: Fault,
    ) -> (Result<SignedSend, ToolError>, Vec<String>, bool) {
        let dir =
            std::env::temp_dir().join(format!("konclave-prepare-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let vector = dir.join("signed.pczt");
        let log = dir.join("signer.log");
        match fault {
            Fault::SignedUnreadable => std::fs::write(&vector, b"not a pczt").unwrap(),
            _ => std::fs::write(&vector, VECTOR).unwrap(),
        }
        let script = |name: &str, body: String| {
            let path = dir.join(name);
            crate::test_exec::write_script(&path, &format!("#!/bin/sh\n{body}\n"));
            path
        };
        // `pczt -w <dir> create ...` and `pczt -w <dir> prove`. The proven bytes are a PCZT (what is
        // published is redacted, and a PCZT that cannot be read is not published) but NOT the signed
        // one, so reading the proven bytes where the signed ones belong cannot pass.
        let proven = dir.join("proven.pczt");
        std::fs::write(&proven, proven_bytes).unwrap();
        // Both a payment and a payroll are built by `build-payroll`, which writes the unproven PCZT to
        // its `--out` (found by name, not by position: a new argument must not move it).
        let build_payroll = match unproven {
            Some(bytes) => {
                let path = dir.join("unproven.pczt");
                std::fs::write(&path, bytes).unwrap();
                format!("cp {} \"$out\"", path.display())
            }
            // A PCZT that can be read, because the coordinator reads its fee before anything else.
            None => format!("cp {} \"$out\"", proven.display()),
        };
        let devtool = script(
            "devtool",
            format!(
                "case \"$4\" in prove) touch {}; cat >/dev/null; cat {};; esac",
                dir.join("proved").display(),
                proven.display()
            ),
        );
        // `extract <pczt>` prints the vector's sighash; `inject <pczt> <out> --sig ...` writes the
        // signed PCZT, as the real one does only if every signature verifies, and exits 3 when a
        // signature is refused. A tag starting with `flaky` makes the first inject fail as a check
        // that did not run (exit 1), whatever it was given.
        let flaky = dir.join("fail-once");
        if tag.starts_with("flaky") {
            std::fs::write(&flaky, b"").unwrap();
        }
        let flaky = flaky.display();
        // A tag starting with `older` is a signer that predates the refusal status: it has no
        // `inject-statuses` command, and every inject failure exits 1.
        let older = tag.starts_with("older");
        let statuses = if older {
            "exit 2".to_string()
        } else {
            r#"echo '{"signature_rejected":3}'"#.to_string()
        };
        let refused = if older { 1 } else { 3 };
        let extract_body = match fault {
            Fault::ExtractFails => "exit 1".to_string(),
            _ => format!(
                "echo 'SIGHASH {}'; echo 'RANDOMIZER 0 {}'",
                "332de126200c22131337474ae50367218ec87815c23d297dcdc8278ecb8903b0",
                "11".repeat(32)
            ),
        };
        let inject_fails = match fault {
            Fault::InjectFails => "echo 'No space left on device' >&2; exit 1; ",
            _ => "",
        };
        let signer = script(
            "signer",
            format!(
                "echo \"$@\" >> {}\nout=; prev=; for a in \"$@\"; do [ \"$prev\" = --out ] && out=\"$a\"; prev=\"$a\"; done\ncase \"$1\" in build-payroll) {build_payroll};; extract) {extract_body};; inject-statuses) {statuses};; inject) {inject_fails}[ -e {flaky} ] && {{ rm {flaky}; exit 1; }}; case \"$*\" in *{}*) cp {} \"$3\";; *) exit {refused};; esac;; esac",
                log.display(),
                "ab".repeat(64),
                vector.display()
            ),
        );
        let sc: SendConfig = serde_json::from_value(serde_json::json!({
            "devtool": devtool, "wallet_dir": "/w", "lightwalletd": "zec.rocks:443",
            "account": "acc", "konclave_signer": signer, "frostd": "/x", "frost_client": "/x",
            "members": [], "threshold": 2, "group": "g", "frostd_cert": "c", "frostd_key": "k",
            "server_url": "s", "work_dir": dir.join("work"),
        }))
        .unwrap();
        let plan = if payroll {
            SpendPlan::Payroll {
                lines: vec![PayrollDest {
                    address: to.into(),
                    value_zat: 1000,
                    memo: None,
                }],
            }
        } else {
            SpendPlan::Payment {
                to: to.into(),
                value_zat: 1000,
                memo: None,
            }
        };
        let published = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let relay = RelayClient::new(
            DevicesOnTheRelay {
                state: std::sync::Arc::new(crate::relay::RelayState::new()),
                published: published.clone(),
                extra,
            },
            "",
            "room",
            "helper",
        );

        // Mainnet has a row after NU6.3 (NU7), so the gate asks for the tip: well before the upgrade,
        // far from any hold.
        let no_tip = || -> Result<u64, ToolError> { Ok(3_500_000) };
        // `None`: the cap the send derives itself, from the devices it seals to.
        let gate = fixed_clock_gate(&no_tip);
        let result = match max_actions {
            Some(cap) => prepare_capped(
                &sc,
                &plan,
                &relay,
                device_pubs,
                5,
                Duration::from_millis(1),
                &gate,
                cap,
            ),
            None => net_prepare_send_gated(
                &sc,
                &plan,
                &relay,
                device_pubs,
                5,
                Duration::from_millis(1),
                &gate,
            ),
        };
        let seen = published.lock().unwrap().clone();
        let proved = dir.join("proved").exists();
        // Whatever way the send ended, none of its transactions is left on disk.
        let private = assert_no_send_files_left(&dir, &log);
        if proved {
            assert!(
                private >= 2,
                "the stand-in signer saw {private} private paths"
            );
        }
        std::fs::remove_dir_all(&dir).ok();
        (result, seen, proved)
    }

    /// Mainnet's rows with the NU6.3 activation block as the anchor: the era the fixtures were built
    /// in (NU6.3 transactions). The real table is anchored at NU7, where the next block is NU7's and an
    /// NU6.3 fixture is rightly refused, so the tests that are not about the clock read this one.
    const PRE_NU7: konclave_seal::epochs::Table = konclave_seal::epochs::Table {
        epochs: konclave_seal::epochs::MAINNET.epochs,
        fees: konclave_seal::epochs::MAINNET.fees,
        anchor: konclave_seal::epochs::Anchor {
            height: 3_428_143,
            unix: 1_785_247_643,
            branch_id: konclave_seal::epochs::NU6_3,
        },
        seen_through: u32::MAX,
    };

    /// The clock of every test of the send path that is not about the clock: that table's anchor
    /// second, far before NU7, so what the real clock reads on the day cannot change what a test sees.
    fn anchor_unix() -> i64 {
        PRE_NU7.anchor.unix
    }

    /// Mainnet's rows with the caller's tip and a FIXED clock. Tests call `net_prepare_send_gated` with
    /// it, never `net_prepare_send_with`, which reads the real clock (`live_gate`).
    fn fixed_clock_gate<'a>(tip: &'a dyn Fn() -> Result<u64, ToolError>) -> EpochGate<'a> {
        EpochGate {
            table: &PRE_NU7,
            tip,
            now: &anchor_unix,
        }
    }

    /// A relay nobody answers on: it takes the signing request and counts the polls it is asked, and it
    /// can fail the n-th one the way curl does when a call outlives its limit.
    struct SilentRelay {
        state: std::sync::Arc<crate::relay::RelayState>,
        gets: std::sync::Arc<std::sync::atomic::AtomicUsize>,
        /// The poll (1-based) that fails; 0 for none.
        fail_on: usize,
    }
    impl SilentRelay {
        fn call(&self, method: &str, url: &str, body: &[u8]) -> Result<Vec<u8>, String> {
            let raw = &url[url.find("/api/relay/").unwrap()..];
            let path = raw.split('?').next().unwrap();
            let r = self.state.handle(method, path, raw, body, 1000);
            (r.status == 200)
                .then_some(r.body)
                .ok_or(format!("relay {}", r.status))
        }
    }
    impl Transport for SilentRelay {
        fn post(&self, url: &str, body: &[u8]) -> Result<Vec<u8>, String> {
            self.call("POST", url, body)
        }
        fn get(&self, url: &str) -> Result<Vec<u8>, String> {
            let n = self.gets.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
            if n == self.fail_on {
                return Err("curl GET failed: curl: (28) Operation timed out".into());
            }
            self.call("GET", url, &[])
        }
    }

    /// `net_prepare_send_with` against stand-in tools and a relay on which nobody answers, with
    /// `max_polls` polls of a millisecond. Returns what came out and how many polls were made.
    #[cfg(unix)]
    fn prepare_on_a_silent_relay(
        tag: &str,
        max_polls: u32,
        fail_on: usize,
    ) -> (Result<SignedSend, ToolError>, usize) {
        let dir =
            std::env::temp_dir().join(format!("konclave-silent-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let vector = dir.join("signed.pczt");
        std::fs::write(&vector, VECTOR).unwrap();
        let log = dir.join("signer.log");
        let script = |name: &str, body: String| {
            let path = dir.join(name);
            crate::test_exec::write_script(&path, &format!("#!/bin/sh\n{body}\n"));
            path
        };
        let proven = dir.join("proven.pczt");
        std::fs::write(&proven, PROVEN).unwrap();
        let devtool = script(
            "devtool",
            format!(
                "case \"$4\" in prove) cat >/dev/null; cat {};; esac",
                proven.display()
            ),
        );
        let signer = script(
            "signer",
            format!(
                "echo \"$@\" >> {}\nout=; prev=; for a in \"$@\"; do [ \"$prev\" = --out ] && out=\"$a\"; prev=\"$a\"; done\ncase \"$1\" in build-payroll) cp {} \"$out\";; extract) echo 'SIGHASH {}'; echo 'RANDOMIZER 0 {}';; inject) cp {} \"$3\";; esac",
                log.display(),
                proven.display(),
                "332de126200c22131337474ae50367218ec87815c23d297dcdc8278ecb8903b0",
                "11".repeat(32),
                vector.display()
            ),
        );
        let sc: SendConfig = serde_json::from_value(serde_json::json!({
            "devtool": devtool, "wallet_dir": "/w", "lightwalletd": "zec.rocks:443",
            "account": "acc", "konclave_signer": signer, "frostd": "/x", "frost_client": "/x",
            "members": [], "threshold": 2, "group": "g", "frostd_cert": "c", "frostd_key": "k",
            "server_url": "s", "work_dir": dir.join("work"),
        }))
        .unwrap();
        let plan = SpendPlan::Payment {
            to: "utest1x".into(),
            value_zat: 1000,
            memo: None,
        };
        let gets = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let relay = RelayClient::new(
            SilentRelay {
                state: std::sync::Arc::new(crate::relay::RelayState::new()),
                gets: gets.clone(),
                fail_on,
            },
            "",
            "room",
            "helper",
        );
        // Mainnet has a row after NU6.3 (NU7), so the gate asks for the tip: well before the upgrade,
        // far from any hold.
        let no_tip = || -> Result<u64, ToolError> { Ok(3_500_000) };
        let result = net_prepare_send_gated(
            &sc,
            &plan,
            &relay,
            &[],
            max_polls,
            Duration::from_millis(1),
            &fixed_clock_gate(&no_tip),
        );
        let private = assert_no_send_files_left(&dir, &log);
        assert!(
            private >= 2,
            "the stand-in signer saw {private} private paths"
        );
        std::fs::remove_dir_all(&dir).ok();
        (result, gets.load(std::sync::atomic::Ordering::SeqCst))
    }

    /// The proven and the signed transaction name the payees and the amounts. Whatever way the send
    /// ends, neither is left under the work directory or in private storage: the harness checks it
    /// after every run (`assert_no_send_files_left`), so each of these only has to reach its exit.
    #[cfg(unix)]
    #[test]
    fn a_successful_send_leaves_no_proven_or_signed_file() {
        let (r, _, proved) =
            prepare_against_stand_ins_as("files-ok", PROVEN, 0, None, &[], None, false);
        assert!(r.is_ok() && proved);
    }

    #[cfg(unix)]
    #[test]
    fn a_signer_error_leaves_no_proven_file() {
        let (r, _, _) = prepare_against_stand_ins_faulty(
            "files-extract",
            PROVEN,
            0,
            None,
            &[],
            None,
            false,
            "utest1x",
            Fault::ExtractFails,
        );
        assert!(r.is_err());
    }

    /// The signed transaction is written, accepted, and then cannot be described: it still goes.
    #[cfg(unix)]
    #[test]
    fn an_unreadable_signed_transaction_is_not_left_behind() {
        let (r, _, _) = prepare_against_stand_ins_faulty(
            "files-unreadable",
            PROVEN,
            0,
            None,
            &[],
            None,
            false,
            "utest1x",
            Fault::SignedUnreadable,
        );
        assert!(r.is_err());
    }

    /// The signer's check did not run on any answer (it cannot write the signed transaction): the
    /// send says why next to the timeout, instead of only "timed out".
    #[cfg(unix)]
    #[test]
    fn an_inject_that_cannot_run_is_reported_with_its_own_cause_beside_the_timeout() {
        let (r, _, _) = prepare_against_stand_ins_faulty(
            "files-checkcannotrun",
            PROVEN,
            0,
            None,
            &[],
            None,
            false,
            "utest1x",
            Fault::InjectFails,
        );
        let why = r.expect_err("no answer could be checked").to_string();
        assert!(why.contains("No space left"), "{why}");
        assert!(why.contains("timed out"), "{why}");
    }

    /// A candidate that does not verify is tried into a file of its own, which goes at once.
    #[cfg(unix)]
    #[test]
    fn a_response_that_does_not_verify_leaves_no_signed_file() {
        let (r, _, _) =
            prepare_against_stand_ins_as("files-bogus", PROVEN, 3, None, &[], None, false);
        assert!(r.is_ok());
    }

    /// A send that times out leaves nothing either (checked by the silent-relay harness).
    #[cfg(unix)]
    #[test]
    fn a_send_that_times_out_leaves_no_proven_file() {
        let (r, _) = prepare_on_a_silent_relay("files-timeout", 2, 0);
        assert!(r.is_err());
    }

    thread_local! {
        /// Makes `private_work_file("signed transaction")` fail on this thread, as a full tmpfs does.
        pub(super) static PRIVATE_STORAGE_FULL: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    }

    /// A private file that cannot be created for a response is not "the devices never answered": the
    /// send says so, instead of timing out.
    #[cfg(unix)]
    #[test]
    fn a_full_private_storage_is_not_reported_as_a_timeout() {
        PRIVATE_STORAGE_FULL.with(|f| f.set(true));
        let (r, _, proved) =
            prepare_against_stand_ins_as("files-full", PROVEN, 0, None, &[], None, false);
        PRIVATE_STORAGE_FULL.with(|f| f.set(false));
        let why = r.expect_err("no file for the response").to_string();
        assert!(proved);
        assert!(why.contains("private temporary storage"), "{why}");
        assert!(why.contains("no space left"), "{why}");
        assert!(!why.contains("failed to parse signed transaction"), "{why}");
        assert!(!why.contains("timed out"), "{why}");
    }

    /// The local bridge and the command line: a dry run signs and does not broadcast, and nothing it
    /// wrote (the proven transaction, a signature, the signed transaction) stays on disk.
    #[cfg(unix)]
    #[test]
    fn a_dry_run_leaves_no_transaction_or_signature_on_disk() {
        for fail_inject in [false, true] {
            dry_run_leaves_nothing(fail_inject);
        }
    }

    /// One run of the test above; `fail_inject` makes the signer's `inject` fail (an error exit).
    #[cfg(unix)]
    fn dry_run_leaves_nothing(fail_inject: bool) {
        let dir =
            std::env::temp_dir().join(format!("konclave-dry-{fail_inject}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let _guard = TmpDir(dir.clone());
        let vector = dir.join("signed.pczt");
        std::fs::write(&vector, VECTOR).unwrap();
        let proven = dir.join("proven.pczt");
        std::fs::write(&proven, PROVEN).unwrap();
        let log = dir.join("tools.log");
        let script = |name: &str, body: String| {
            let path = dir.join(name);
            crate::test_exec::write_script(&path, &format!("#!/bin/sh\n{body}\n"));
            path
        };
        let devtool = script(
            "devtool",
            format!(
                "case \"$4\" in prove) cat >/dev/null; cat {};; esac",
                proven.display()
            ),
        );
        let inject = if fail_inject {
            "exit 1".to_string()
        } else {
            format!("cp {} \"$3\"", vector.display())
        };
        let signer = script(
            "signer",
            format!(
                "echo \"$@\" >> {}\nout=; prev=; for a in \"$@\"; do [ \"$prev\" = --out ] && out=\"$a\"; prev=\"$a\"; done\ncase \"$1\" in build-payroll) cp {} \"$out\";; extract) echo 'SIGHASH {}'; echo 'RANDOMIZER 0 {}';; inject) {inject};; esac",
                log.display(),
                proven.display(),
                "332de126200c22131337474ae50367218ec87815c23d297dcdc8278ecb8903b0",
                "11".repeat(32),
            ),
        );
        // `coordinator ... -o <path>` writes a 64-byte signature there; `participant` just returns.
        let frost = script(
            "frost-client",
            format!(
                "cat >/dev/null\necho \"$@\" >> {}\nif [ \"$1\" = coordinator ]; then out=; prev=; for a in \"$@\"; do [ \"$prev\" = -o ] && out=\"$a\"; prev=\"$a\"; done; head -c 64 /dev/zero > \"$out\"; fi",
                log.display()
            ),
        );
        // Started by the send it stays up.
        let frostd = script("frostd", "sleep 30".to_string());
        // Something must answer where frostd is said to listen.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let _ = std::fs::remove_file(&log);
        let sc: SendConfig = serde_json::from_value(serde_json::json!({
            "devtool": devtool, "wallet_dir": "/w", "lightwalletd": "zec.rocks:443",
            "account": "acc", "konclave_signer": signer, "frostd": frostd, "frost_client": frost,
            "members": [{"name": "ana", "pubkey": "pk", "config": "/c"}], "threshold": 1,
            "group": "g", "frostd_cert": "c", "frostd_key": "k", "frostd_ip": "127.0.0.1",
            "frostd_port": port, "server_url": "s", "work_dir": dir.join("work"),
        }))
        .unwrap();
        let plan = SpendPlan::Payment {
            to: "utest1x".into(),
            value_zat: 1000,
            memo: None,
        };
        let out = rehearse_send(&sc, &plan, &["ana".to_string()]);
        assert_eq!(out.is_err(), fail_inject, "{out:?}");
        if let Ok(out) = out {
            assert!(out.txid.is_none(), "a dry run broadcasts nothing");
        }
        let private = assert_no_send_files_left(&dir, &log);
        assert!(private >= 3, "the tools saw {private} private paths");
        drop(listener);
    }

    /// The wait is as many polls as it was given, no more and no fewer: nothing answers, and the
    /// relay is asked exactly `max_polls` times before the send gives up.
    #[cfg(unix)]
    #[test]
    fn the_wait_ends_after_exactly_max_polls_polls() {
        for polls in [1u32, 3, 7] {
            let (r, gets) = prepare_on_a_silent_relay(&format!("exact{polls}"), polls, 0);
            let Err(why) = r else {
                panic!("nobody answered, so the send must have given up");
            };
            let why = why.to_string();
            assert!(why.contains("timed out"), "{why}");
            assert_eq!(gets, polls as usize, "polls made for max_polls={polls}");
        }
    }

    /// A poll that fails ends the wait at once, whatever is left of it: what the call limits of the
    /// relay client turn a stuck call into, and the reason the limits are not set tighter.
    #[cfg(unix)]
    #[test]
    fn a_poll_that_fails_ends_the_wait_at_once() {
        let (r, gets) = prepare_on_a_silent_relay("failed", 50, 2);
        let Err(why) = r else {
            panic!("the second poll failed, so the send must have stopped");
        };
        let why = why.to_string();
        assert!(why.contains("(28)"), "{why}");
        assert_eq!(gets, 2, "no poll after the failed one");
    }

    /// `net_prepare_send_gated` against the same stand-ins, with a table that has a later upgrade and
    /// a tip, for either kind of plan. Returns what came out, the `pczt_hex` of every signing request
    /// the room was shown, and which of the engine's steps ran.
    #[cfg(unix)]
    fn prepare_gated(
        tag: &str,
        proven_bytes: &[u8],
        plan: SpendPlan,
        tip: u64,
    ) -> (Result<SignedSend, ToolError>, Vec<String>, String) {
        prepare_gated_at(tag, proven_bytes, plan, tip, tip)
    }

    /// [`prepare_gated`] with the coordinator's clock at `clock_height`.
    #[cfg(unix)]
    fn prepare_gated_at(
        tag: &str,
        proven_bytes: &[u8],
        plan: SpendPlan,
        tip: u64,
        clock_height: u64,
    ) -> (Result<SignedSend, ToolError>, Vec<String>, String) {
        let table = &crate::epoch::test_table::WITH_NEXT;
        prepare_gated_on(tag, proven_bytes, plan, table, tip, clock_height)
    }

    /// [`prepare_gated_at`] over a given epoch table.
    #[cfg(unix)]
    fn prepare_gated_on(
        tag: &str,
        proven_bytes: &[u8],
        plan: SpendPlan,
        table: &'static konclave_seal::epochs::Table,
        tip: u64,
        clock_height: u64,
    ) -> (Result<SignedSend, ToolError>, Vec<String>, String) {
        let dir = std::env::temp_dir().join(format!("konclave-gated-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let vector = dir.join("signed.pczt");
        std::fs::write(&vector, VECTOR).unwrap();
        let proven = dir.join("proven.pczt");
        std::fs::write(&proven, proven_bytes).unwrap();
        let ran = dir.join("ran.log");
        let script = |name: &str, body: String| {
            let path = dir.join(name);
            crate::test_exec::write_script(&path, &format!("#!/bin/sh\n{body}\n"));
            path
        };
        // `prove` is the devtool's; `build-payroll` (a payment or a payroll) is the signer's. Every one of them leaves a line in the log, so a refusal can be shown to have run
        // none of the ones that matter.
        let devtool = script(
            "devtool",
            format!(
                "echo \"devtool $4\" >> {}\ncase \"$4\" in prove) cat >/dev/null; cat {};; esac",
                ran.display(),
                proven.display()
            ),
        );
        let signer = script(
            "signer",
            format!(
                "echo \"signer $@\" >> {}\nout=; prev=; for a in \"$@\"; do [ \"$prev\" = --out ] && out=\"$a\"; prev=\"$a\"; done\ncase \"$1\" in build-payroll) cp {} \"$out\";; extract) echo 'SIGHASH {}'; echo 'RANDOMIZER 0 {}';; inject) cp {} \"$3\";; esac",
                ran.display(),
                proven.display(),
                "332de126200c22131337474ae50367218ec87815c23d297dcdc8278ecb8903b0",
                "11".repeat(32),
                vector.display()
            ),
        );
        let sc: SendConfig = serde_json::from_value(serde_json::json!({
            "devtool": devtool, "wallet_dir": "/w", "lightwalletd": "zec.rocks:443",
            "account": "acc", "konclave_signer": signer, "frostd": "/x", "frost_client": "/x",
            "members": [], "threshold": 2, "group": "g", "frostd_cert": "c", "frostd_key": "k",
            "server_url": "s", "work_dir": dir.join("work"),
        }))
        .unwrap();
        let published = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let relay = RelayClient::new(
            DevicesOnTheRelay {
                state: std::sync::Arc::new(crate::relay::RelayState::new()),
                published: published.clone(),
                extra: 0,
            },
            "",
            "room",
            "helper",
        );
        let read_tip = move || -> Result<u64, ToolError> { Ok(tip) };
        let clock = crate::epoch::test_table::clock_at(table, clock_height);
        let read_clock = move || clock;
        let gate = EpochGate {
            table,
            tip: &read_tip,
            now: &read_clock,
        };
        let result =
            net_prepare_send_gated(&sc, &plan, &relay, &[], 5, Duration::from_millis(1), &gate);
        let seen = published.lock().unwrap().clone();
        let log = std::fs::read_to_string(&ran).unwrap_or_default();
        std::fs::remove_dir_all(&dir).ok();
        (result, seen, log)
    }

    fn a_payment() -> SpendPlan {
        SpendPlan::Payment {
            to: "utest1x".into(),
            value_zat: 1000,
            memo: None,
        }
    }

    fn a_payroll() -> SpendPlan {
        SpendPlan::Payroll {
            lines: vec![PayrollDest {
                address: "utest1x".into(),
                value_zat: 1000,
                memo: None,
            }],
        }
    }

    /// The build hold, on both paths: inside `A - delta - K` no new transaction is built at all, so
    /// neither the engine's build step nor the room is reached; one block before it, the build runs.
    #[cfg(unix)]
    #[test]
    fn the_build_hold_covers_a_single_payment_and_a_payroll() {
        use crate::epoch::test_table::A;
        use crate::epoch::{k_blocks, Refusal};
        let edge = u64::from(A - 40 - k_blocks(75));
        for (name, plan) in [
            ("payment", a_payment as fn() -> SpendPlan),
            ("payroll", a_payroll),
        ] {
            let (held, seen, log) = prepare_gated(&format!("hold-{name}"), PROVEN, plan(), edge);
            let e = held.expect_err(name);
            assert_eq!(crate::epoch::refusal_of(&e), Some(Refusal::Hold), "{name}");
            assert!(seen.is_empty(), "{name}: nothing reached the room");
            assert!(log.is_empty(), "{name}: the engine built nothing: {log}");
            // One block earlier it is built, proven and signed as ever. (The vector's expiry is far
            // beyond an ordinary one, so the tip is also far from the crossing hold.)
            let (open, _, log) =
                prepare_gated(&format!("open-{name}"), PROVEN, plan(), edge - 1_000);
            open.unwrap_or_else(|e| panic!("{name}: {e}"));
            assert!(log.contains("prove"), "{name}: built and proven: {log}");
        }
    }

    /// #847, behaviourally: a send whose chain tip reads 0 (the coordinator does not know the chain) is
    /// refused by the fee guard before the proof, the extraction or the room, for a payment and a
    /// payroll alike. Removing the guard from `prepare_capped` makes this fail.
    #[cfg(unix)]
    #[test]
    fn a_send_with_an_unknown_tip_is_refused_before_it_is_proven() {
        for (name, plan) in [
            ("payment", a_payment as fn() -> SpendPlan),
            ("payroll", a_payroll),
        ] {
            let (r, seen, log) = prepare_gated(&format!("tip0-{name}"), PROVEN, plan(), 0);
            let e = r
                .err()
                .unwrap_or_else(|| panic!("{name}: tip 0 must be refused"));
            assert!(
                e.to_string().contains("chain tip is unknown"),
                "{name}: {e}"
            );
            assert!(seen.is_empty(), "{name}: nothing reached the room");
            assert!(!log.contains("prove"), "{name}: nothing was proven: {log}");
        }
    }

    /// #969: on a table with one row, `EpochGate::tip()` skips the chain read (nothing to be near), but
    /// the fee guard still needs the real tip. A known tip builds; a closure that answers 0 is still
    /// refused by the guard, so the one-row table does not open a way around it.
    #[cfg(unix)]
    #[test]
    fn a_one_row_table_still_gives_the_fee_guard_the_real_tip() {
        let table = &crate::epoch::test_table::ONE_ROW;
        for (name, plan) in [
            ("payment", a_payment as fn() -> SpendPlan),
            ("payroll", a_payroll),
        ] {
            let tip = 3_500_000;
            let (r, _, log) =
                prepare_gated_on(&format!("onerow-{name}"), PROVEN, plan(), table, tip, tip);
            r.unwrap_or_else(|e| panic!("{name}: a known tip on a one-row table builds: {e}"));
            assert!(log.contains("prove"), "{name}: built and proven: {log}");

            let (r, seen, log) =
                prepare_gated_on(&format!("onerow0-{name}"), PROVEN, plan(), table, 0, 0);
            let e = r
                .err()
                .unwrap_or_else(|| panic!("{name}: tip 0 must still be refused"));
            assert!(
                e.to_string().contains("chain tip is unknown"),
                "{name}: {e}"
            );
            assert!(seen.is_empty(), "{name}: nothing reached the room");
            assert!(!log.contains("prove"), "{name}: nothing was proven: {log}");
        }
    }

    /// The post-build check, on both paths: an engine that is not on the new line builds the old
    /// branch after the upgrade; the PCZT's own branch is read and the send is refused before the room.
    #[cfg(unix)]
    #[test]
    fn a_transaction_built_on_the_wrong_branch_is_refused_before_the_room() {
        use crate::epoch::test_table::A;
        use crate::epoch::Refusal;
        for (name, plan) in [
            ("payment", a_payment as fn() -> SpendPlan),
            ("payroll", a_payroll),
        ] {
            // The stand-in engine always builds the vector's branch, NU6.3: at a tip where the next
            // block is under the later upgrade, that is the engine not having been updated.
            let (r, seen, log) =
                prepare_gated(&format!("branch-{name}"), PROVEN, plan(), u64::from(A));
            let e = r.expect_err(name);
            assert_eq!(
                crate::epoch::refusal_of(&e),
                Some(Refusal::NotUpdated),
                "{name}"
            );
            assert!(seen.is_empty(), "{name}: nothing reached the room");
            assert!(
                !log.contains("extract"),
                "{name}: nobody was asked to sign: {log}"
            );
        }
    }

    /// A crossing (a long expiry) is held further out than an ordinary payment.
    #[cfg(unix)]
    #[test]
    fn a_crossing_is_not_built_close_to_the_upgrade() {
        use crate::epoch::test_table::A;
        use crate::epoch::Refusal;
        // 100 blocks before A: past the ordinary hold's edge? no (edge is A - 64), inside K_c (288).
        let (r, seen, _) = prepare_gated("crossing", PROVEN, a_payment(), u64::from(A) - 100);
        let e = r.expect_err("a crossing this close to the upgrade");
        assert_eq!(crate::epoch::refusal_of(&e), Some(Refusal::CrossingHold));
        assert!(seen.is_empty());
    }

    /// The gate's inputs are fixed by the test; see the assertions.
    /// A test that reaches the live gate reads the real clock, and from 2026-11-05 09:24:53 UTC (block
    /// 3,543,117, the start of the crossing refusal) every test whose transaction lasts long refuses.
    /// So no test of this module calls `net_prepare_send_with`; they call `net_prepare_send_gated` with
    /// `fixed_clock_gate`. Read from the source on purpose: a rule that only a convention keeps is how a
    /// second copy of the call appears.
    #[test]
    fn no_test_reaches_the_live_gate_and_so_the_real_clock() {
        let src = include_str!("send.rs");
        let tests = src
            .split("#[cfg(test)]\nmod tests")
            .nth(1)
            .expect("the tests module");
        let (_, after_guard) = tests
            .split_once("fn no_test_reaches_the_live_gate_and_so_the_real_clock")
            .expect("this test");
        let before_guard = tests
            .split("fn no_test_reaches_the_live_gate_and_so_the_real_clock")
            .next()
            .unwrap();
        let needle = ["net_prepare_send_with", "("].concat();
        assert!(
            !before_guard.contains(&needle) && !after_guard.contains(&needle),
            "a test calls net_prepare_send_with, which reads the real clock: use net_prepare_send_gated with fixed_clock_gate"
        );
    }

    /// The production gate is wired to mainnet's table and the real clock, not a constant.
    #[test]
    fn the_live_gate_reads_mainnets_table_and_the_real_clock() {
        let tip = || -> Result<u64, ToolError> { Ok(0) };
        let gate = live_gate(&tip);
        let real = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;
        assert!(
            ((gate.now)() - real).abs() < 5,
            "the gate's clock is the system clock"
        );
        assert_eq!(gate.table.anchor.height, 3_543_405);
        assert!(
            gate.table.epochs.len() >= 2,
            "mainnet's table has the later row"
        );
    }

    #[cfg(unix)]
    #[test]
    fn the_build_gate_in_a_send_takes_a_second_height_input() {
        use crate::epoch::test_table::A;
        use crate::epoch::{Refusal, K_CROSSING};
        let outside_tip = u64::from(A - K_CROSSING) - 1;
        let (r, seen, log) = prepare_gated_at(
            "clock-ahead",
            PROVEN,
            a_payment(),
            outside_tip,
            u64::from(A) - 24,
        );
        let e = r.expect_err("the crossing is held");
        assert_eq!(crate::epoch::refusal_of(&e), Some(Refusal::CrossingHold));
        assert!(seen.is_empty(), "nothing reached the room");
        let _ = log;
        // With the clock at the tip the crossing is built.
        let (r, _, log) = prepare_gated_at(
            "clock-agrees",
            PROVEN,
            a_payment(),
            outside_tip,
            outside_tip,
        );
        r.expect("a tip the clock agrees with is not held");
        assert!(log.contains("prove"), "built and proven: {log}");
    }

    /// The send loop reads on from where the previous poll stopped, so the answer is reached within
    /// the polls given even when it is not in the first poll's reading. `collect_response`'s own tests
    /// run a copy of the loop; this one runs the real consumer.
    #[cfg(unix)]
    #[test]
    fn the_send_loop_keeps_reading_past_one_poll() {
        let extra = net_send::MAX_CANDIDATES_PER_POLL + 4;
        let (result, _) = prepare_against_stand_ins_with_extra("behind", PROVEN, extra);
        let signed = result.expect("the devices' answer was reached");
        assert_eq!(
            signed.signatures(),
            ["ab".repeat(64)],
            "the signature that was taken is the devices', not a junk one"
        );
    }

    /// A check that did not run, at the moment the devices' answer is read, does not lose the answer:
    /// it is read again on the next poll and the send goes through.
    #[cfg(unix)]
    #[test]
    fn the_send_survives_a_check_that_did_not_run_on_the_devices_answer() {
        let (result, _) = prepare_against_stand_ins("flaky-answer", PROVEN);
        let signed = result.expect("the devices' answer was read again");
        assert_eq!(signed.signatures(), ["ab".repeat(64)]);
    }

    /// With a signer that predates the refusal status, a refused answer is still passed over at once
    /// (as before), so junk ahead of the devices' answer cannot hold the cursor.
    #[cfg(unix)]
    #[test]
    fn with_an_older_signer_a_refused_answer_is_passed_over_at_once() {
        let extra = net_send::MAX_CANDIDATES_PER_POLL + 4;
        let (result, _) = prepare_against_stand_ins_with_extra("older-behind", PROVEN, extra);
        assert_eq!(result.expect("reached").signatures(), ["ab".repeat(64)]);
    }

    /// The whole of `net_prepare_send_with`, against stand-ins for the engine's tools and a relay
    /// that answers like the devices: what comes out is described from THE SIGHASH THE SIGNER
    /// PRINTED and THE PCZT THAT WAS INJECTED (not the proven one), carries the devices' signatures,
    /// and holds the injected bytes for the broadcast. The tests of `describe` alone cannot see a
    /// call that passes it the wrong arguments.
    #[cfg(unix)]
    #[test]
    fn preparing_a_send_ties_the_record_to_what_the_devices_signed() {
        let (result, seen) = prepare_against_stand_ins("ties", PROVEN);
        let signed = result.expect("prepares");
        // The room saw the published copy, not the PCZT the signatures are applied to and not the
        // one the engine proved.
        assert_eq!(seen.len(), 1, "one signing request was published");
        let in_the_room: Vec<u8> = konclave_seal::hex::decode(&seen[0]).unwrap();
        assert!(
            in_the_room.len() < PROVEN.len(),
            "the room saw the full PCZT"
        );
        assert_eq!(in_the_room, pczt::published_copy(PROVEN).unwrap());
        assert_eq!(
            signed.txid(),
            "b00389cb8e27c8cd7d293dc21578c88e216703e54a47371313220c2026e12d33",
            "the id comes from the sighash the signer printed"
        );
        assert_eq!(
            signed.sighash(),
            "332de126200c22131337474ae50367218ec87815c23d297dcdc8278ecb8903b0"
        );
        assert_eq!(
            signed.expiry_height(),
            4_203_034,
            "the expiry comes from the injected PCZT"
        );
        assert_eq!(
            signed.signatures(),
            ["ab".repeat(64)],
            "the devices' signatures are carried"
        );
        assert_eq!(
            signed.tx3, VECTOR,
            "what will be broadcast is what was injected"
        );
    }

    /// Fail closed: when the PCZT the engine proved cannot be read, nothing is published and the
    /// send fails. Publishing "what we could not check" is the fail-open this refuses.
    #[cfg(unix)]
    #[test]
    fn a_proven_pczt_that_cannot_be_redacted_is_not_published() {
        let (result, seen) = prepare_against_stand_ins("junk", b"proven-not-a-pczt");
        assert!(result.is_err(), "the send must fail");
        assert!(seen.is_empty(), "nothing reached the room: {seen:?}");
    }

    // #821. No vector in the repo carries more actions than the real cap, so these drive the cap down
    // to below the vector's four. What they pin is the wiring: the refusal is typed, says which plan it
    // was, and comes before anything reaches the room.
    #[cfg(unix)]
    #[test]
    fn a_transaction_with_more_actions_than_the_cap_is_refused_before_it_is_proved() {
        // Both plans, so the refusal cannot name the wrong remedy.
        for payroll in [false, true] {
            let tag = if payroll { "count-payroll" } else { "count" };
            let (result, seen, proved) =
                prepare_against_stand_ins_as(tag, PROVEN, 0, Some(VECTOR), &[], Some(3), payroll);
            let e = result.expect_err("refused");
            assert_eq!(
                net_send::TooLarge::of(&e),
                Some(net_send::TooLarge {
                    actions: 4,
                    max: 3,
                    payroll
                })
            );
            assert!(seen.is_empty(), "nothing reached the room: {seen:?}");
            assert!(!proved, "refused before the prove");
        }
        // At the cap it goes on, and the send completes as before.
        let (result, _, proved) =
            prepare_against_stand_ins_as("count-ok", PROVEN, 0, Some(VECTOR), &[], Some(4), false);
        assert!(result.is_ok(), "{:?}", result.err());
        assert!(proved);
    }

    /// The device counts on either side of the point where the cap drops below the vector's four
    /// actions: a request sealed to `LAST_FOR_FOUR` devices may carry four, one more device and it may
    /// not. More than any vault holds, because the vector is small. `the_device_counts_straddle_the_cap`
    /// fails when a new size model moves the point, so the tests below cannot leave it unnoticed.
    const LAST_FOR_FOUR: usize = 372;
    const FIRST_BELOW_FOUR: usize = LAST_FOR_FOUR + 1;

    #[test]
    fn the_device_counts_straddle_the_cap() {
        assert_eq!(net_send::max_signable_actions(LAST_FOR_FOUR), 4);
        assert_eq!(net_send::max_signable_actions(FIRST_BELOW_FOUR), 3);
    }

    /// `n` device public keys, in hex: the stand-in relay's device and `n - 1` others.
    #[cfg(unix)]
    fn device_pubs(n: usize) -> Vec<String> {
        std::iter::once(room_device())
            .chain(std::iter::repeat_with(konclave_seal::DeviceKey::generate))
            .take(n)
            .map(|device| {
                device
                    .public_bytes()
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect()
            })
            .collect()
    }

    /// The send's own cap is the one for the devices it seals to: the four-action transaction is sent
    /// at the last device count that allows four, and refused before the prove with one device more.
    #[cfg(unix)]
    #[test]
    fn the_send_derives_its_cap_from_the_devices_it_seals_to() {
        let send = |tag: &str, devices: usize| {
            let pubs = device_pubs(devices);
            prepare_against_stand_ins_as(tag, PROVEN, 0, Some(VECTOR), &pubs, None, false)
        };
        let (result, seen, proved) = send("derived-at", LAST_FOR_FOUR);
        assert!(result.is_ok(), "{:?}", result.err());
        assert!(proved);
        assert_eq!(seen.len(), 1, "the sealed request reached the room");

        let (result, seen, proved) = send("derived-over", FIRST_BELOW_FOUR);
        let e = result.expect_err("refused");
        assert_eq!(
            net_send::TooLarge::of(&e),
            Some(net_send::TooLarge {
                actions: 4,
                max: 3,
                payroll: false
            }),
            "{e}"
        );
        assert!(!proved, "the count refused it, before the prove");
        assert!(seen.is_empty());
    }

    /// The length of each address is counted in the send's own cap too, before the prove.
    #[cfg(unix)]
    #[test]
    fn the_send_counts_the_length_of_the_address() {
        let send = |tag: &str, chars: usize| {
            prepare_against_stand_ins_faulty(
                tag,
                PROVEN,
                0,
                Some(VECTOR),
                &device_pubs(3),
                None,
                false,
                &"u".repeat(chars),
                Fault::None,
            )
        };
        let (result, seen, proved) = send("addr-covered", net_send::PCZT_ADDRESS_CHARS);
        assert!(result.is_ok(), "{:?}", result.err());
        assert!(proved);
        assert_eq!(seen.len(), 1);

        let (result, seen, proved) = send("addr-long", 40_227);
        let e = result.expect_err("refused");
        assert_eq!(
            net_send::TooLarge::of(&e),
            Some(net_send::TooLarge {
                actions: 4,
                max: 0,
                payroll: false
            }),
            "{e}"
        );
        assert!(!proved, "the count refused it, before the prove");
        assert!(seen.is_empty());
    }

    /// The exact check: a request that does not fit the relay is refused before it is posted, whatever
    /// the count said. Here the cap handed to the send says four actions fit, so the count
    /// passes and the transaction is proved, and the real four-action request is sealed to more devices
    /// than the relay's message has room for. The most it reports is below the four that did not fit,
    /// whatever the cap said. A payroll, so the refusal carries the plan from this site too.
    #[cfg(unix)]
    #[test]
    fn a_signing_request_larger_than_the_relay_accepts_is_never_posted() {
        let pubs = device_pubs(440);
        let (result, seen, proved) =
            prepare_against_stand_ins_as("oversize", PROVEN, 0, None, &pubs, Some(4), true);
        assert!(
            proved,
            "the count let it through, so the exact check answers"
        );
        let e = result.expect_err("refused");
        assert_eq!(
            net_send::TooLarge::of(&e),
            Some(net_send::TooLarge {
                actions: 4,
                max: 3,
                payroll: true
            }),
            "{e}"
        );
        assert!(seen.is_empty(), "nothing reached the room: {seen:?}");
    }

    /// `funding_check` against stand-ins: `build-payroll` writes the four-action vector, `extract` accepts it.
    #[cfg(unix)]
    fn funding_with_cap(tag: &str, max_actions: usize) -> Result<Funding, ToolError> {
        funding_with(tag, |sc, plan| funding_check_capped(sc, plan, max_actions))
    }

    /// The same stand-ins, asked through `check`.
    #[cfg(unix)]
    fn funding_with(
        tag: &str,
        check: impl FnOnce(&SendConfig, &SpendPlan) -> Result<Funding, ToolError>,
    ) -> Result<Funding, ToolError> {
        let dir =
            std::env::temp_dir().join(format!("konclave-funding-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let unproven = dir.join("unproven.pczt");
        std::fs::write(&unproven, VECTOR).unwrap();
        let script = |name: &str, body: String| {
            let path = dir.join(name);
            crate::test_exec::write_script(&path, &format!("#!/bin/sh\n{body}\n"));
            path
        };
        let devtool = script("devtool", "exit 0".to_string());
        let signer = script(
            "signer",
            format!(
                "out=; prev=; for a in \"$@\"; do [ \"$prev\" = --out ] && out=\"$a\"; prev=\"$a\"; done\nif [ \"$1\" = build-payroll ]; then cp {} \"$out\"; exit 0; fi\necho 'SIGHASH {}'; echo 'RANDOMIZER 0 {}'",
                unproven.display(),
                "332de126200c22131337474ae50367218ec87815c23d297dcdc8278ecb8903b0",
                "11".repeat(32)
            ),
        );
        let sc: SendConfig = serde_json::from_value(serde_json::json!({
            "devtool": devtool, "wallet_dir": "/w", "lightwalletd": "zec.rocks:443",
            "account": "acc", "konclave_signer": signer, "frostd": "/x", "frost_client": "/x",
            "members": [], "threshold": 2, "group": "g", "frostd_cert": "c", "frostd_key": "k",
            "server_url": "s", "work_dir": dir.join("work"),
        }))
        .unwrap();
        let plan = SpendPlan::Payment {
            to: "utest1x".into(),
            value_zat: 1000,
            memo: None,
        };
        let out = check(&sc, &plan);
        std::fs::remove_dir_all(&dir).ok();
        out
    }

    /// What `build_unproven` did for `plan` against stand-in tools: the signer's argument line, the
    /// spec file it was handed (copied while it existed), whether the devtool ran, and whether the
    /// unproven PCZT was left in the work directory.
    #[cfg(unix)]
    struct BuildSeen {
        built: Vec<u8>,
        argv: String,
        spec: serde_json::Value,
        devtool_ran: bool,
        pczt_left: bool,
    }

    #[cfg(unix)]
    fn build_seen(tag: &str, plan: &SpendPlan, network: Option<&str>) -> BuildSeen {
        build_seen_with(tag, plan, network, |_| {})
    }

    /// `build_seen` with a change to the configuration's JSON (the fee permission, for one).
    #[cfg(unix)]
    fn build_seen_with(
        tag: &str,
        plan: &SpendPlan,
        network: Option<&str>,
        tweak: impl FnOnce(&mut SendConfig),
    ) -> BuildSeen {
        let dir = std::env::temp_dir().join(format!("konclave-b3a-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let script = |name: &str, body: String| {
            let path = dir.join(name);
            crate::test_exec::write_script(&path, &format!("#!/bin/sh\n{body}\n"));
            path
        };
        let argv = dir.join("argv.log");
        let spec_seen = dir.join("spec.json");
        let devtool_ran = dir.join("devtool.log");
        let devtool = script(
            "devtool",
            format!("echo \"$@\" >> {}", devtool_ran.display()),
        );
        // Records the arguments, copies the spec file while it still exists, writes the PCZT.
        let signer = script(
            "signer",
            format!(
                "echo \"$@\" >> {}\nout=; spec=; prev=; for a in \"$@\"; do [ \"$prev\" = --out ] && out=\"$a\"; [ \"$prev\" = --spec ] && spec=\"$a\"; prev=\"$a\"; done\ncp \"$spec\" {}\nprintf built > \"$out\"",
                argv.display(),
                spec_seen.display()
            ),
        );
        let _ = std::fs::remove_file(&argv);
        let _ = std::fs::remove_file(&devtool_ran);
        let mut cfg = serde_json::json!({
            "devtool": devtool, "wallet_dir": "/w", "lightwalletd": "zec.rocks:443",
            "account": "acc", "konclave_signer": signer, "frostd": "/x", "frost_client": "/x",
            "members": [], "threshold": 2, "group": "g", "frostd_cert": "c", "frostd_key": "k",
            "server_url": "s", "work_dir": dir.join("work"),
        });
        if let Some(n) = network {
            cfg["network"] = n.into();
        }
        let mut sc: SendConfig = serde_json::from_value(cfg).unwrap();
        tweak(&mut sc);
        std::fs::create_dir_all(&sc.work_dir).unwrap();
        let built = build_unproven(&sc, plan).unwrap();
        let seen = BuildSeen {
            built,
            argv: std::fs::read_to_string(&argv).unwrap(),
            spec: serde_json::from_str(&std::fs::read_to_string(&spec_seen).unwrap()).unwrap(),
            devtool_ran: devtool_ran.exists(),
            pczt_left: std::path::Path::new(&sc.work_dir)
                .join("payroll.pczt")
                .exists(),
        };
        std::fs::remove_dir_all(&dir).ok();
        seen
    }

    /// B3a. A single payment is built by `konclave-signer build-payroll` as a payroll of ONE line, and
    /// the payee's address and the memo reach it through the spec file, never the command line (which
    /// any process on the host can read). `zcash-devtool` is not asked to build anything.
    #[cfg(unix)]
    #[test]
    fn a_single_payment_is_a_one_line_payroll_and_its_text_stays_off_the_command_line() {
        let plan = SpendPlan::Payment {
            to: "u1payeeaddress".into(),
            value_zat: 12_345,
            memo: Some("rent for march".into()),
        };
        let seen = build_seen("payment", &plan, None);
        assert_eq!(seen.built, b"built");
        assert!(
            seen.argv.starts_with("build-payroll "),
            "the signer builds it: {}",
            seen.argv
        );
        // Per-run temp paths are masked first: a random file name can contain "12345" by chance.
        let masked: String = seen
            .argv
            .split_whitespace()
            .map(|w| if w.starts_with('/') { "<path>" } else { w })
            .collect::<Vec<_>>()
            .join(" ");
        for secret in ["u1payeeaddress", "12345", "rent for march"] {
            assert!(!masked.contains(secret), "{secret} is on the command line");
        }
        assert_eq!(
            seen.spec,
            serde_json::json!([{"address": "u1payeeaddress", "value_zat": 12_345, "memo": "rent for march"}]),
            "one line, as the approved payment says"
        );
        assert!(!seen.devtool_ran, "the devtool built nothing");
        assert!(
            !seen.pczt_left,
            "the unproven PCZT, which names the payee, is not left behind"
        );
    }

    /// B3b. The permission reaches the builder as two flags and nothing else: without it the signer is
    /// not told anything about fees (so it pays 5,000), with it the signer is told the permission and
    /// the height it holds from. A fee number is never passed.
    #[cfg(unix)]
    #[test]
    fn the_fee_permission_reaches_the_builder_as_flags_and_never_as_a_number() {
        let plan = SpendPlan::Payment {
            to: "a".into(),
            value_zat: 1,
            memo: None,
        };
        let argv = |tag: &str, permitted: bool, from: Option<u32>| {
            build_seen_with(tag, &plan, None, |c| {
                c.zip2009_permitted = permitted;
                c.zip2009_from = from;
            })
            .argv
        };
        let none = build_seen("fee-none", &plan, None).argv;
        assert!(!none.contains("zip2009"), "{none}");
        let off = argv("fee-off", false, None);
        assert!(!off.contains("zip2009"), "{off}");
        let on = argv("fee-on", true, Some(3_590_000));
        assert!(
            on.trim_end()
                .ends_with("--zip2009-permitted --zip2009-from 3590000"),
            "{on}"
        );
        let no_height = argv("fee-noheight", true, None);
        assert!(
            no_height.trim_end().ends_with("--zip2009-permitted"),
            "{no_height}"
        );
        // A height without a permission is passed as it is: the signer decides, and says legacy.
        assert!(argv("fee-from-only", false, Some(7)).contains("--zip2009-from 7"));
    }

    /// Removes its directory when dropped, panics included.
    #[cfg(unix)]
    struct TmpDir(std::path::PathBuf);
    #[cfg(unix)]
    impl Drop for TmpDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// A signer that records where it was told to write, writes there, and exits with `code`.
    /// Returns (config, recorded-out-path file, dir).
    #[cfg(unix)]
    fn out_recording_signer(tag: &str, code: i32) -> (SendConfig, std::path::PathBuf, TmpDir) {
        let dir = std::env::temp_dir().join(format!("konclave-l4-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let recorded = dir.join("out.path");
        let signer = dir.join("signer");
        crate::test_exec::write_script(
            &signer,
            &format!(
                "#!/bin/sh\nout=; prev=; for a in \"$@\"; do [ \"$prev\" = --out ] && out=\"$a\"; prev=\"$a\"; done\necho \"$out\" > {}\nprintf built > \"$out\"\nexit {code}\n",
                recorded.display()
            ),
        );
        let cfg = serde_json::json!({
            "devtool": "/x", "wallet_dir": "/w", "lightwalletd": "zec.rocks:443",
            "account": "acc", "konclave_signer": signer, "frostd": "/x", "frost_client": "/x",
            "members": [], "threshold": 2, "group": "g", "frostd_cert": "c", "frostd_key": "k",
            "server_url": "s", "work_dir": dir.join("work"),
        });
        let sc: SendConfig = serde_json::from_value(cfg).unwrap();
        std::fs::create_dir_all(&sc.work_dir).unwrap();
        (sc, recorded, TmpDir(dir))
    }

    fn l4_plans() -> [SpendPlan; 2] {
        [
            SpendPlan::Payment {
                to: "u1payee".into(),
                value_zat: 1,
                memo: None,
            },
            SpendPlan::Payroll {
                lines: vec![PayrollDest {
                    address: "u1payee".into(),
                    value_zat: 1,
                    memo: None,
                }],
            },
        ]
    }

    /// The built transaction names the payee and the amount: it is written to private temporary
    /// storage, never under the durable work directory, and nothing is left where it was written.
    #[cfg(unix)]
    #[test]
    fn the_built_transaction_is_written_outside_the_work_dir_and_removed() {
        for (i, plan) in l4_plans().iter().enumerate() {
            let (sc, recorded, _dir) = out_recording_signer(&format!("ok{i}"), 0);
            let built = build_unproven(&sc, plan).unwrap();
            assert_eq!(built, b"built");
            let out = std::path::PathBuf::from(
                std::fs::read_to_string(&recorded)
                    .unwrap()
                    .trim()
                    .to_string(),
            );
            assert!(
                !out.starts_with(&sc.work_dir),
                "the output is under the work dir: {}",
                out.display()
            );
            assert!(!out.exists(), "the output was left at {}", out.display());
            assert_eq!(std::fs::read_dir(&sc.work_dir).unwrap().count(), 0);
        }
    }

    /// A signer that writes its output and then fails must not leave the output behind.
    #[cfg(unix)]
    #[test]
    fn a_failed_build_leaves_no_output_behind() {
        for (i, plan) in l4_plans().iter().enumerate() {
            let (sc, recorded, _dir) = out_recording_signer(&format!("fail{i}"), 1);
            assert!(build_unproven(&sc, plan).is_err());
            let out = std::path::PathBuf::from(
                std::fs::read_to_string(&recorded)
                    .unwrap()
                    .trim()
                    .to_string(),
            );
            assert!(!out.exists(), "the output was left at {}", out.display());
            assert_eq!(std::fs::read_dir(&sc.work_dir).unwrap().count(), 0);
        }
    }

    /// F3. The proof of funds is ALWAYS built at the legacy fee, whatever the vault permits: a
    /// proposal that only fits at the ZIP 2009 fee must not pass at creation.
    #[cfg(unix)]
    #[test]
    fn the_funding_check_always_builds_at_the_legacy_fee() {
        let dir = std::env::temp_dir().join(format!("konclave-f3-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let _guard = TmpDir(dir.clone());
        let unproven = dir.join("unproven.pczt");
        std::fs::write(&unproven, VECTOR).unwrap();
        let log = dir.join("argv.log");
        let path = dir.join("signer");
        crate::test_exec::write_script(
            &path,
            &format!(
                "#!/bin/sh\necho \"$@\" >> {}\nout=; prev=; for a in \"$@\"; do [ \"$prev\" = --out ] && out=\"$a\"; prev=\"$a\"; done\nif [ \"$1\" = build-payroll ]; then cp {} \"$out\"; exit 0; fi\necho 'SIGHASH {}'; echo 'RANDOMIZER 0 {}'\n",
                log.display(),
                unproven.display(),
                "332de126200c22131337474ae50367218ec87815c23d297dcdc8278ecb8903b0",
                "11".repeat(32)
            ),
        );
        let _ = std::fs::remove_file(&log);
        let mut sc: SendConfig = serde_json::from_value(serde_json::json!({
            "devtool": "/x", "wallet_dir": "/w", "lightwalletd": "zec.rocks:443",
            "account": "acc", "konclave_signer": path, "frostd": "/x", "frost_client": "/x",
            "members": [], "threshold": 2, "group": "g", "frostd_cert": "c", "frostd_key": "k",
            "server_url": "s", "work_dir": dir.join("work"),
        }))
        .unwrap();
        sc.zip2009_permitted = true;
        sc.zip2009_from = Some(3_590_000);
        let plan = SpendPlan::Payment {
            to: "utest1x".into(),
            value_zat: 1000,
            memo: None,
        };
        assert!(matches!(funding_check(&sc, &plan, 1), Ok(Funding::Ok)));
        // The copy the check hands to `extract` is private too: not under the work directory, and
        // gone afterwards.
        let seen0 = std::fs::read_to_string(&log).unwrap();
        let extract = seen0
            .lines()
            .find(|l| !l.starts_with("build-payroll"))
            .expect("extract ran");
        let copy = extract.split_whitespace().last().unwrap();
        assert!(
            !copy.starts_with(&sc.work_dir),
            "the funding check's copy is under the work dir: {copy}"
        );
        assert!(!std::path::Path::new(copy).exists(), "left at {copy}");
        let seen = std::fs::read_to_string(&log).unwrap();
        let builds: Vec<&str> = seen
            .lines()
            .filter(|l| l.starts_with("build-payroll"))
            .collect();
        assert_eq!(builds.len(), 1, "{seen}");
        assert!(!builds[0].contains("zip2009"), "{}", builds[0]);
        // And the send's own build does carry the permission, so the test above is not vacuous.
        std::fs::create_dir_all(&sc.work_dir).unwrap();
        build_unproven(&sc, &plan).unwrap();
        let seen = std::fs::read_to_string(&log).unwrap();
        assert!(
            seen.contains("--zip2009-permitted --zip2009-from 3590000"),
            "{seen}"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    /// A ceremony file cannot turn the fee permission on: the fields are not read from JSON. So
    /// `orchestrate_send_untracked` (no tip, no guard) can only ever build at the legacy fee, and nothing in
    /// production code but the coordinator's own `send_config_for` assigns them.
    #[test]
    fn a_ceremony_file_cannot_grant_the_fee_permission() {
        let sc: SendConfig = serde_json::from_value(serde_json::json!({
            "devtool": "/x", "wallet_dir": "/w", "lightwalletd": "z:443", "account": "a",
            "konclave_signer": "/ks", "frostd": "/fd", "frost_client": "/fc", "members": [],
            "threshold": 2, "group": "g", "frostd_cert": "c", "frostd_key": "k",
            "server_url": "s", "work_dir": "/w",
            "zip2009_permitted": true, "zip2009_from": 3_590_000,
        }))
        .unwrap();
        assert!(!sc.zip2009_permitted && sc.zip2009_from.is_none());
        // Nothing else in production code assigns them.
        for (name, text) in [
            ("server.rs", include_str!("server.rs")),
            ("main.rs", include_str!("main.rs")),
            ("net_send.rs", include_str!("net_send.rs")),
            ("send_record.rs", include_str!("send_record.rs")),
        ] {
            let code = text.split("#[cfg(test)]").next().unwrap();
            assert!(
                !code.contains("zip2009_permitted"),
                "{name} sets the fee permission"
            );
        }
    }

    /// The guard sits between the build and everything after it: the coordinator reads the fee of its
    /// own transaction before the proof is made, the room opens or anyone is asked to sign.
    #[test]
    fn the_guard_runs_on_the_built_transaction_before_it_is_proven() {
        let src = include_str!("send.rs");
        let body = &src[src.find("fn prepare_capped<T").unwrap()..];
        let build = body
            .find("build_within_cap(sc, plan, max_actions)?")
            .unwrap();
        let guard = body.find("guard_built_fee(").unwrap();
        let prove = body.find("pczt::prove(").unwrap();
        assert!(build < guard && guard < prove);
        // And the guard is told the vault's permission, not a constant.
        assert!(body[guard..prove].contains("sc.zip2009_permitted"));
        assert!(body[guard..prove].contains("sc.zip2009_from"));
        assert!(body[guard..prove].contains("sc.is_mainnet()"));
    }

    /// The builder is told which network the wallet is on: a testnet coordinator builds with testnet
    /// parameters, and the default is mainnet. A payment and a payroll alike.
    #[cfg(unix)]
    #[test]
    fn the_builder_is_told_the_configured_network_for_a_payment_and_a_payroll() {
        let payment = SpendPlan::Payment {
            to: "a".into(),
            value_zat: 1,
            memo: None,
        };
        let payroll = SpendPlan::Payroll {
            lines: vec![PayrollDest {
                address: "a".into(),
                value_zat: 1,
                memo: None,
            }],
        };
        for (tag, plan) in [("net-pay", &payment), ("net-roll", &payroll)] {
            let on_test = build_seen(&format!("{tag}-t"), plan, Some("test")).argv;
            let on_test = on_test.trim_end();
            assert!(on_test.ends_with("--network test"), "{on_test}");
            let default = build_seen(&format!("{tag}-d"), plan, None).argv;
            let default = default.trim_end();
            assert!(default.ends_with("--network main"), "{default}");
        }
    }

    /// A payment and a payroll of one line are the SAME build: one argument shape, one spec, the memo
    /// carried, nothing left behind. Two plans that reach one arm by construction are not a promise
    /// that stays true, so this pins it from the outside.
    #[cfg(unix)]
    #[test]
    fn a_payment_and_a_one_line_payroll_make_the_same_signer_call() {
        let line = |memo: Option<&str>| PayrollDest {
            address: "u1same".into(),
            value_zat: 777,
            memo: memo.map(str::to_string),
        };
        for memo in [Some("with memo"), None] {
            let tag = if memo.is_some() { "memo" } else { "nomemo" };
            let pay = build_seen(
                &format!("same-pay-{tag}"),
                &SpendPlan::Payment {
                    to: "u1same".into(),
                    value_zat: 777,
                    memo: memo.map(str::to_string),
                },
                None,
            );
            let roll = build_seen(
                &format!("same-roll-{tag}"),
                &SpendPlan::Payroll {
                    lines: vec![line(memo)],
                },
                None,
            );
            // The argument line carries per-run temp paths: compare its shape, flag by flag.
            let shape = |argv: &str| {
                argv.split_whitespace()
                    .map(|w| if w.starts_with('/') { "<path>" } else { w })
                    .collect::<Vec<_>>()
                    .join(" ")
            };
            assert_eq!(shape(&pay.argv), shape(&roll.argv));
            assert_eq!(pay.spec, roll.spec, "memo {memo:?}");
            assert_eq!(pay.spec[0]["memo"], serde_json::json!(memo));
            assert_eq!(pay.built, roll.built);
            assert_eq!((pay.devtool_ran, pay.pczt_left), (false, false));
            assert_eq!((roll.devtool_ran, roll.pczt_left), (false, false));
            // Read the argument line with its per-run temp paths masked: a random file name can
            // contain "777" by chance, which is not the amount leaking.
            for secret in ["u1same", "777", "with memo"] {
                assert!(!shape(&pay.argv).contains(secret) && !shape(&roll.argv).contains(secret));
            }
        }
    }

    /// B3a, part F2.4 of the fee drift test. No payment path asks `zcash-devtool` to BUILD a
    /// transaction: no source file names its `create` or `create-max` subcommand as an argument, or the
    /// wrapper that was removed. Two builders is how the two eras of the fee would disagree.
    ///
    /// WHOLE files are read, test modules included: a file can carry production code after its first
    /// test module (`helper.rs` does, thousands of lines of it), and a scan that stops at the first
    /// `cfg(test)` module never sees it. The needles are assembled from parts, so this file does not
    /// match its own scan, and no stand-in in a test names the subcommand as a quoted literal either.
    #[test]
    fn no_payment_path_builds_with_pczt_create() {
        fn walk(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
            for e in std::fs::read_dir(dir).unwrap().flatten() {
                let p = e.path();
                if p.is_dir() {
                    walk(&p, out);
                } else if p.extension().is_some_and(|x| x == "rs") {
                    out.push(p);
                }
            }
        }
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        let needles = [
            ["\"", "cre", "ate", "\""].concat(),
            ["\"", "cre", "ate-max", "\""].concat(),
            ["pczt", "::cre", "ate"].concat(),
        ];
        let mut files = Vec::new();
        for crate_src in ["orchestrator/src", "helper-server/src", "src-tauri/src"] {
            let d = root.join(crate_src);
            // Each root must be there and hold sources: a scan of a vanished root passes vacuously.
            let before = files.len();
            walk(&d, &mut files);
            assert!(
                files.len() > before,
                "the scan found sources under {crate_src}"
            );
        }
        let mut found = Vec::new();
        for f in files {
            let text = std::fs::read_to_string(&f).unwrap();
            for needle in &needles {
                if text.contains(needle.as_str()) {
                    found.push((f.display().to_string(), needle.clone()));
                }
            }
        }
        assert!(
            found.is_empty(),
            "a payment path builds with the devtool: {found:?}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_proposal_whose_transaction_cannot_be_signed_is_refused_at_the_funding_check() {
        assert_eq!(
            funding_with_cap("over", 3).unwrap(),
            Funding::TooLarge { actions: 4, max: 3 }
        );
        assert_eq!(funding_with_cap("at", 4).unwrap(), Funding::Ok);
    }

    /// The cap the funding check applies is the one for the vault's devices: the four-action
    /// transaction is signable up to the last device count that allows four, and not with one more.
    #[cfg(unix)]
    #[test]
    fn the_funding_check_sizes_the_cap_for_the_vaults_devices() {
        assert_eq!(
            funding_with("three", |sc, plan| funding_check(sc, plan, 3)).unwrap(),
            Funding::Ok
        );
        assert_eq!(
            funding_with("at", |sc, plan| funding_check(sc, plan, LAST_FOR_FOUR)).unwrap(),
            Funding::Ok
        );
        assert_eq!(
            funding_with("over", |sc, plan| funding_check(sc, plan, FIRST_BELOW_FOUR)).unwrap(),
            Funding::TooLarge { actions: 4, max: 3 }
        );
    }

    /// The length of each address is counted when a plan is proposed: one long address in a payment, or
    /// many longer ones in a payroll, lower the cap below the four actions; ordinary ones do not.
    #[cfg(unix)]
    #[test]
    fn the_funding_check_counts_the_length_of_each_address() {
        let payroll = |lines: usize, chars: usize| SpendPlan::Payroll {
            lines: vec![
                PayrollDest {
                    address: "u".repeat(chars),
                    value_zat: 1000,
                    memo: None,
                };
                lines
            ],
        };
        let ask = |tag: &str, plan: SpendPlan| {
            funding_with(tag, |sc, _| funding_check(sc, &plan, 3)).unwrap()
        };
        assert_eq!(
            ask("addr-covered", payroll(20, net_send::PCZT_ADDRESS_CHARS)),
            Funding::Ok
        );
        assert_eq!(
            ask("addr-payroll", payroll(20, 1_500)),
            Funding::TooLarge { actions: 4, max: 3 }
        );
        assert_eq!(
            ask(
                "addr-payment",
                SpendPlan::Payment {
                    to: "u".repeat(40_227),
                    value_zat: 1000,
                    memo: None,
                }
            ),
            Funding::TooLarge { actions: 4, max: 0 }
        );
    }

    /// What reaches the broadcast tool is the signed PCZT the record was made from, byte for byte, on
    /// its standard input, and what comes back is the id the tool printed.
    #[cfg(unix)]
    #[test]
    fn the_broadcast_hands_the_tool_the_signed_bytes_and_returns_its_txid() {
        let dir = std::env::temp_dir().join(format!("konclave-broadcast-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let captured = dir.join("stdin.bin");
        let devtool = dir.join("devtool");
        crate::test_exec::write_script(
            &devtool,
            &format!(
                "#!/bin/sh\ncat > {}\necho 'Sending transaction...'\necho {}\n",
                captured.display(),
                "cd".repeat(32)
            ),
        );
        let sc: SendConfig = serde_json::from_value(serde_json::json!({
            "devtool": devtool, "wallet_dir": "/w", "lightwalletd": "zec.rocks:443",
            "account": "acc", "konclave_signer": "/x", "frostd": "/x", "frost_client": "/x",
            "members": [], "threshold": 2, "group": "g", "frostd_cert": "c", "frostd_key": "k",
            "server_url": "s", "work_dir": dir.join("work"),
        }))
        .unwrap();
        let signed = SignedSend::from_bytes(VECTOR.to_vec(), &vector_sighash(), vec![]).unwrap();

        let txid = broadcast_signed(&sc, &signed).expect("broadcasts");
        assert_eq!(txid, "cd".repeat(32));
        assert_eq!(std::fs::read(&captured).unwrap(), VECTOR);
        std::fs::remove_dir_all(&dir).ok();
    }

    /// The signed PCZT names recipients, amounts and memos and must never be logged (#297): a derived
    /// `Debug` would print every byte of it.
    #[test]
    fn debug_printing_a_signed_send_never_shows_the_pczt() {
        let signed = SignedSend::from_bytes(VECTOR.to_vec(), &vector_sighash(), vec![]).unwrap();
        let shown = format!("{signed:?}");
        assert!(shown.contains(signed.txid()), "{shown}");
        // The PCZT's first bytes are "PCZT" = 80, 67, 90, 84.
        assert!(!shown.contains("80, 67, 90, 84"), "{shown}");
        assert!(shown.len() < 400, "{} bytes of debug output", shown.len());
    }

    #[test]
    fn a_transaction_that_cannot_be_described_cannot_be_sent() {
        // No PCZT, no expiry, no record, no broadcast: never a silent zero.
        let r = SignedSend::from_bytes(b"not a pczt".to_vec(), &[0u8; 32], vec![]);
        assert!(r.is_err());
        let missing = SignedSend::describe("/nonexistent/net-tx3-signed.pczt", &[0u8; 32], vec![]);
        assert!(missing.is_err());
    }

    #[test]
    fn config_parses_from_json() {
        let json = r#"{
            "devtool":"/bin/devtool","wallet_dir":"/w","lightwalletd":"zec.rocks:443",
            "account":"acc-1","konclave_signer":"/bin/ks","frostd":"/bin/frostd",
            "frost_client":"/bin/fc",
            "members":[
              {"name":"Alice","pubkey":"aa","config":"alice.toml"},
              {"name":"Bob","pubkey":"bb","config":"bob.toml"},
              {"name":"Carol","pubkey":"cc","config":"carol.toml"}
            ],
            "threshold":2,
            "group":"deadbeef",
            "frostd_cert":"c.pem","frostd_key":"k.pem","server_url":"127.0.0.1:2744",
            "work_dir":"/tmp/x"
        }"#;
        let sc: SendConfig = serde_json::from_str(json).unwrap();
        assert_eq!(sc.frostd_port, 2744); // default
        assert_eq!(sc.frostd_ip, "127.0.0.1"); // default
        assert_eq!(sc.threshold, 2);
        assert_eq!(sc.members.len(), 3);
        assert_eq!(sc.members[1].name, "Bob");
    }

    #[test]
    fn hex_encode_is_lowercase_padded() {
        assert_eq!(hex_encode(&[0x00, 0x0f, 0xff]), "000fff");
    }

    /// Two committed PCZTs with different action counts, (smaller, larger), from the repo's vectors.
    fn two_sizes() -> (&'static [u8], usize, &'static [u8], usize) {
        let vs: [&'static [u8]; 4] = [
            VECTOR,
            PROVEN,
            include_bytes!("../../konclave-wasm/tests/vectors/orchard_v5_two_spend.proven.pczt"),
            include_bytes!("../../konclave-wasm/tests/vectors/nu7_testnet.proven.pczt"),
        ];
        let mut sized: Vec<(usize, &'static [u8])> = vs
            .iter()
            .map(|v| (pczt::action_count_of(v).unwrap(), *v))
            .collect();
        sized.sort_by_key(|(a, _)| *a);
        let (small_a, small) = sized[0];
        let (big_a, big) = *sized.last().unwrap();
        assert!(small_a < big_a, "the vectors must differ in size");
        (small, small_a, big, big_a)
    }

    /// A stand-in signer writing `split` for the default build and `single` for `--single-change`
    /// (`None`: that build fails), logging every call; and a configuration that uses it.
    #[cfg(unix)]
    fn cap_stand_in(dir: &std::path::Path, split: &[u8], single: Option<&[u8]>) -> SendConfig {
        let (l, o, log) = (
            dir.join("split.pczt"),
            dir.join("single.pczt"),
            dir.join("log"),
        );
        std::fs::write(&l, split).unwrap();
        let single_arm = match single {
            Some(b) => {
                std::fs::write(&o, b).unwrap();
                format!("cp {} \"$out\"", o.display())
            }
            None => "exit 1".to_string(),
        };
        let signer = dir.join("signer");
        crate::test_exec::write_script(
            &signer,
            &format!(
                "#!/bin/sh\necho \"$*\" >> {}\nout=; prev=; for a in \"$@\"; do [ \"$prev\" = --out ] && out=\"$a\"; prev=\"$a\"; done\ncase \"$1\" in build-payroll) case \"$*\" in *--single-change*) {single_arm};; *) cp {} \"$out\";; esac;; *) echo 'SIGHASH {}'; echo 'RANDOMIZER 0 {}';; esac\n",
                log.display(),
                l.display(),
                "332de126200c22131337474ae50367218ec87815c23d297dcdc8278ecb8903b0",
                "11".repeat(32)
            ),
        );
        std::fs::create_dir_all(dir.join("work")).unwrap();
        serde_json::from_value(serde_json::json!({
            "devtool": "/x", "wallet_dir": "/w", "lightwalletd": "zec.rocks:443",
            "account": "acc", "konclave_signer": signer, "frostd": "/x", "frost_client": "/x",
            "members": [], "threshold": 2, "group": "g", "frostd_cert": "c", "frostd_key": "k",
            "server_url": "s", "work_dir": dir.join("work"),
        }))
        .unwrap()
    }

    #[cfg(unix)]
    fn build_calls(dir: &std::path::Path) -> Vec<String> {
        std::fs::read_to_string(dir.join("log"))
            .unwrap_or_default()
            .lines()
            .filter(|l| l.starts_with("build-payroll"))
            .map(str::to_string)
            .collect()
    }

    #[cfg(unix)]
    fn cap_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("konclave-cap-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// What `build_within_cap` returned and how the signer was asked to build.
    #[cfg(unix)]
    fn within_cap(
        tag: &str,
        split: &[u8],
        single: Option<&[u8]>,
        max: usize,
    ) -> (Vec<u8>, Vec<String>) {
        let dir = cap_dir(tag);
        let sc = cap_stand_in(&dir, split, single);
        let plan = SpendPlan::Payment {
            to: "utest1x".into(),
            value_zat: 1000,
            memo: None,
        };
        let built = build_within_cap(&sc, &plan, max).unwrap();
        let calls = build_calls(&dir);
        std::fs::remove_dir_all(&dir).ok();
        (built, calls)
    }

    /// A build that fits is the build: the signer is asked once, with no change mode named.
    #[cfg(unix)]
    #[test]
    fn a_build_that_fits_is_kept_and_asked_once() {
        let (small, _, big, big_a) = two_sizes();
        let (built, calls) = within_cap("fits", big, Some(small), big_a);
        assert_eq!(built, big);
        assert_eq!(calls.len(), 1, "{calls:?}");
        assert!(!calls[0].contains("--single-change"), "{calls:?}");
    }

    /// The payroll case: leaving a large note's change can take more outputs, so a build over the
    /// cap is asked for again with one change output, and the smaller one is kept.
    #[cfg(unix)]
    #[test]
    fn a_build_over_the_cap_is_rebuilt_with_one_change_output_and_the_smaller_kept() {
        let (small, small_a, big, _) = two_sizes();
        let (built, calls) = within_cap("fallback", big, Some(small), small_a);
        assert_eq!(built, small);
        assert_eq!(calls.len(), 2, "{calls:?}");
        assert!(calls[1].contains("--single-change"), "{calls:?}");
        assert!(
            !calls[1].contains("--selection"),
            "the notes chosen never change: {calls:?}"
        );
    }

    /// The second build never makes a build larger: one that is not smaller leaves the first, which
    /// the callers refuse with its own count.
    #[cfg(unix)]
    #[test]
    fn a_second_build_that_is_not_smaller_leaves_the_first() {
        let (small, small_a, big, _) = two_sizes();
        let (built, calls) = within_cap("not-smaller", small, Some(big), small_a - 1);
        assert_eq!(built, small);
        assert_eq!(calls.len(), 2, "{calls:?}");
    }

    /// A second build that fails (a signer without the option) leaves the first.
    #[cfg(unix)]
    #[test]
    fn a_second_build_that_fails_leaves_the_first() {
        let (small, small_a, _, _) = two_sizes();
        let (built, calls) = within_cap("fails", small, None, small_a - 1);
        assert_eq!(built, small);
        assert_eq!(calls.len(), 2, "{calls:?}");
    }

    /// The proposal's check goes through the same fitting: a build over the cap that fits with one
    /// change output is a payment the vault can make, not a refusal.
    #[cfg(unix)]
    #[test]
    fn funding_check_fits_through_the_one_change_output_build() {
        let (small, small_a, big, big_a) = two_sizes();
        let dir = cap_dir("funding");
        let sc = cap_stand_in(&dir, big, Some(small));
        let plan = SpendPlan::Payment {
            to: "utest1x".into(),
            value_zat: 1000,
            memo: None,
        };
        let out = funding_check_capped(&sc, &plan, small_a);
        let calls = build_calls(&dir);
        std::fs::remove_dir_all(&dir).ok();
        assert!(
            matches!(out, Ok(Funding::Ok)),
            "{out:?} (big {big_a}, small {small_a})"
        );
        assert_eq!(calls.len(), 2, "{calls:?}");
    }
}

#[cfg(test)]
mod funding_tests {
    use super::*;

    // The exact string a real refusal produced on mainnet, wrapped the way the tool reports it.
    const REAL: &str = "/usr/local/bin/konclave-signer exited with 1: Error: propose_transfer: \
                        InsufficientFunds { available: Zatoshis(20000), required: Zatoshis(24000) }";

    /// The OTHER shape, and the one that got through: `zcash-devtool` renders the wallet error via
    /// Display, and the backend's Display for this case is
    /// "Insufficient balance (have {}, need {} including fee)".
    const REAL_DISPLAY: &str =
        "Error: Insufficient balance (have 501000, need 900010000 including fee)";

    #[test]
    fn reads_both_figures_from_a_real_refusal() {
        assert_eq!(parse_insufficient_funds(REAL), Some((20_000, 24_000)));
    }

    #[test]
    fn reads_the_display_shape_too() {
        // A parser that knew only the Debug shape let an unfundable payment through in production
        // while refusing the equivalent payroll. Same question, two binaries, two wordings.
        assert_eq!(
            parse_insufficient_funds(REAL_DISPLAY),
            Some((501_000, 900_010_000))
        );
    }

    #[test]
    fn the_two_shapes_answer_the_same_question() {
        let (a1, r1) = parse_insufficient_funds(REAL).expect("debug shape");
        let (a2, r2) = parse_insufficient_funds(REAL_DISPLAY).expect("display shape");
        assert!(
            r1 > a1 && r2 > a2,
            "a refusal always needs more than it has"
        );
    }

    #[test]
    fn the_gap_is_the_fee_plus_what_is_missing() {
        let (available, required) = parse_insufficient_funds(REAL).expect("parsed");
        assert!(
            required > available,
            "a refusal always needs more than it has"
        );
        assert_eq!(required - available, 4_000);
    }

    #[test]
    fn ignores_an_error_that_is_not_about_funds() {
        assert_eq!(parse_insufficient_funds("Error: no such wallet"), None);
        assert_eq!(parse_insufficient_funds(""), None);
    }

    #[test]
    fn survives_a_truncated_or_reordered_report() {
        // Half a message must not yield half an answer.
        assert_eq!(
            parse_insufficient_funds("InsufficientFunds { available: Zatoshis(1) }"),
            None
        );
        assert_eq!(
            parse_insufficient_funds(
                "InsufficientFunds { available: Zatoshis(7), required: Zatoshis(9) } trailing"
            ),
            Some((7, 9))
        );
    }

    #[test]
    fn a_zero_balance_is_a_number_like_any_other() {
        assert_eq!(
            parse_insufficient_funds(
                "InsufficientFunds { available: Zatoshis(0), required: Zatoshis(10000) }"
            ),
            Some((0, 10_000))
        );
    }

    // #427. The refusal that used to arrive AFTER the quorum approved.
    //
    // `funding_check` needs the real binaries, so what is pinned here is the decision it rests on:
    // recognising the bridge's refusal in the text that crosses the process boundary. Getting this
    // wrong in the FALSE direction is silent - the check simply goes back to the old behaviour and
    // the payment dies at signing again - which is why the match is on the two pool names rather
    // than on the exact sentence.
    #[test]
    fn the_bridges_mixed_pool_refusal_is_recognised() {
        assert!(is_mixed_pool(
            "mixed Orchard+Ironwood spends are not supported by this bridge"
        ));
        // As it arrives through ToolError, wrapped in the runner's own formatting.
        assert!(is_mixed_pool(
            "/usr/local/bin/konclave-signer exited with 1: Error: mixed Orchard+Ironwood spends are not supported by this bridge"
        ));
        // Reworded upstream, same cause. An exact match would fail open here.
        assert!(is_mixed_pool(
            "refusing a mixed transaction: it spends Orchard and Ironwood notes together"
        ));
    }

    #[test]
    fn and_other_engine_failures_are_not_mistaken_for_it() {
        // These must reach the caller as themselves. Reporting a pool problem for any of them would
        // tell a member to split a payment that has a different thing wrong with it.
        assert!(!is_mixed_pool(
            "no real shielded spends to sign in this PCZT"
        ));
        assert!(!is_mixed_pool(
            "Insufficient balance (have 501000, need 900010000 including fee)"
        ));
        assert!(!is_mixed_pool("failed to parse PCZT: Io(Custom)"));
        // Names one pool only: an Orchard-only or Ironwood-only failure is not a crossing.
        assert!(!is_mixed_pool("orchard parse: MissingSpendAuthSig"));
        assert!(!is_mixed_pool(""));
    }

    /// The local path keeps its one server string whole: a comma in it does not make a list, so the
    /// broadcast goes to the same server the sync and the ceremony use.
    #[test]
    fn without_a_list_the_broadcast_keeps_the_one_server_string_whole() {
        let sc: SendConfig = serde_json::from_value(serde_json::json!({
            "devtool": "/x", "wallet_dir": "/w", "lightwalletd": "a.example:443,b.example:443",
            "account": "acc", "konclave_signer": "/x", "frostd": "/x", "frost_client": "/x",
            "members": [], "threshold": 2, "group": "g", "frostd_cert": "c", "frostd_key": "k",
            "server_url": "s", "work_dir": "/tmp",
        }))
        .unwrap();
        assert!(sc.servers.is_none());
        assert_eq!(
            broadcast_servers(&sc).list(),
            &["a.example:443,b.example:443".to_string()]
        );
    }
}

#[cfg(test)]
mod destination_expiry_tests {
    use super::*;

    /// The line the signer prints, from the seal, so the input is the signer's own output.
    fn line(n: usize, expiry: Expiry) -> String {
        DestinationExpired { line: n, expiry }.to_line()
    }

    fn non_zero(code: i32, stdout: &str) -> ToolError {
        ToolError::NonZero {
            program: "konclave-signer".into(),
            code: Some(code),
            stderr: "Error: the address of line 1 has expired".into(),
            stdout: stdout.into(),
        }
    }

    #[test]
    fn the_signers_refusal_reads_as_an_expired_destination() {
        assert_eq!(
            destination_expired_of(&non_zero(4, &line(2, Expiry::Expired))),
            Some(DestinationExpired {
                line: 2,
                expiry: Expiry::Expired
            })
        );
    }

    #[test]
    fn the_status_without_the_line_or_the_line_without_the_status_is_not_it() {
        // An older signer exits 1 with a debug string; a status 4 for any other reason prints no
        // line. Neither may be read as an expired address.
        assert_eq!(destination_expired_of(&non_zero(4, "")), None);
        assert_eq!(
            destination_expired_of(&non_zero(1, &line(0, Expiry::Expired))),
            None
        );
        assert_eq!(
            destination_expired_of(&non_zero(
                1,
                "create_pczt_from_proposal: RecipientAddressExpiry { payment_index: 0, .. }"
            )),
            None
        );
        assert_eq!(
            destination_expired_of(&ToolError::parse("x", line(0, Expiry::Expired))),
            None
        );
    }

    #[test]
    fn a_payment_and_a_payroll_line_are_named_apart() {
        let pay = destination_expired_body(
            DestinationExpired {
                line: 0,
                expiry: Expiry::Expired,
            },
            false,
        );
        assert_eq!(pay["reason"], "destination_expired");
        assert_eq!(pay["expiry"], "expired");
        assert!(pay.get("line").is_none(), "{pay}");
        assert_eq!(
            pay["error"],
            "the address you are paying has expired; ask the recipient for a current one"
        );
        let roll = destination_expired_body(
            DestinationExpired {
                line: 2,
                expiry: Expiry::ExpiresTooSoon,
            },
            true,
        );
        assert_eq!(
            roll["line"], 3,
            "counted from 1, as the screen numbers lines"
        );
        assert_eq!(roll["expiry"], "expires_too_soon");
        assert_eq!(
            roll["error"],
            "the address on line 3 expires before this payment could be mined; ask the recipient for a current one"
        );
    }

    /// The proposal's check, against a stand-in signer that refuses the way the real one does.
    #[cfg(unix)]
    fn check_with(build_payroll: &str) -> Result<Funding, ToolError> {
        use std::sync::atomic::{AtomicU64, Ordering};
        static N: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "konclave-expiry-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("work")).unwrap();
        let signer = dir.join("signer");
        crate::test_exec::write_script(
            &signer,
            &format!(
                "#!/bin/sh\nif [ \"$1\" = build-payroll ]; then {build_payroll}; fi\nexit 1\n"
            ),
        );
        let sc: SendConfig = serde_json::from_value(serde_json::json!({
            "devtool": "/x", "wallet_dir": "/w", "lightwalletd": "zec.rocks:443",
            "account": "acc", "konclave_signer": signer, "frostd": "/x", "frost_client": "/x",
            "members": [], "threshold": 2, "group": "g", "frostd_cert": "c", "frostd_key": "k",
            "server_url": "s", "work_dir": dir.join("work"),
        }))
        .unwrap();
        let plan = SpendPlan::Payment {
            to: "utest1x".into(),
            value_zat: 1000,
            memo: None,
        };
        let out = funding_check_capped(&sc, &plan, 100);
        std::fs::remove_dir_all(&dir).ok();
        out
    }

    #[cfg(unix)]
    #[test]
    fn the_proposal_check_refuses_an_expired_destination() {
        let out = check_with(&format!(
            "echo '{}'; echo 'Error: the address of line 2 has expired' >&2; exit 4",
            line(1, Expiry::Expired)
        ));
        assert!(
            matches!(
                out,
                Ok(Funding::DestinationExpired(DestinationExpired {
                    line: 1,
                    expiry: Expiry::Expired
                }))
            ),
            "{out:?}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn an_older_signers_failure_stays_an_error() {
        let out = check_with(
            "echo 'Error: create_pczt_from_proposal: RecipientAddressExpiry { payment_index: 0 }' >&2; exit 1",
        );
        assert!(matches!(out, Err(ToolError::NonZero { .. })), "{out:?}");
    }
}
