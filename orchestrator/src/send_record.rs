//! The record of a send, written BEFORE the transaction can leave.
//!
//! A real send used to broadcast first and record `sent` after, and the record's write errors were
//! dropped. A process that died, a disk that failed or a write that errored between those two steps left
//! the proposal `ready` with no txid, and the next Send built a second payment for the same approved
//! lines. Here the order is the other way round and the rule lives in ONE place:
//!
//! 1. the quorum's signature is in and verified (`prepare`), and the transaction's id and expiry are read;
//! 2. a record of the attempt is written durably - and if that write fails, nothing is broadcast;
//! 3. only then is the transaction broadcast;
//! 4. then the proposal is marked `sent`. A failure of THIS write can no longer cause a second payment,
//!    because the record already says the first one may be on the network, and it is never silent.
//!
//! A later send for the same proposal is refused until the earlier attempt is SETTLED against the chain:
//! the transaction is mined (the proposal becomes `sent`), or it can no longer be mined (the attempt is
//! archived and the vault may send again). "Can no longer be mined" is judged against the expiry the
//! signed transaction itself carries, never against an assumed number of blocks. A transaction found
//! mined is also promoted to `sent` when the vault's proposals are READ ([`promote_mined_attempts`]),
//! because a held proposal can outlive its own deadline and then nobody presses Send again.
//!
//! The record is a file per proposal under `<vaults_dir>/<vault>/send-attempts/`, separate from the
//! proposal's own file: no proposal state or wire shape changes, an older coordinator ignores the
//! directory, and the record holds public data only - never a share, a memo or a payroll line.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::helper::inside_window;
use crate::helper::{
    append_ceremony, load_ceremonies, load_proposal, loggable, proposal_file_stem, replace_file,
    save_proposal, short_id, sync_dir, unique_tmp, write_synced, CeremonyRecord, HelperProposal,
    WalletView, SYNC_THROTTLE_SECS,
};
use crate::send::{broadcast_signed, net_prepare_send, SendConfig, SignedSend, SpendPlan};
use crate::tools::ToolError;

use konclave_seal::epochs::{self, Table, MAINNET, SCAN_MARGIN};

fn record_version() -> u8 {
    1
}

/// What a send leaves behind when it is about to broadcast: enough for a later request to ask the chain
/// what became of it. Public data only. Every field added after the first is `serde(default)`, so a
/// record an older build wrote still reads: an unreadable record is a hold with no way out.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Attempt {
    #[serde(default = "record_version")]
    pub version: u8,
    pub proposal_id: String,
    pub vault_id: String,
    /// The transaction id (hex, as wallets print it), derived before the broadcast.
    pub txid: String,
    /// The id the broadcast tool reported, written only when it differs from `txid`. The chain shows
    /// whichever one is real, so a transaction is found mined under either.
    #[serde(default)]
    pub reported_txid: Option<String>,
    /// The shielded sighash the quorum signed (hex).
    pub sighash: String,
    /// The aggregate signatures (hex, one per real spend), so settling a send as mined can write the
    /// same ceremony record a normal send writes.
    pub signatures: Vec<String>,
    /// The height the signed transaction expires at, from the PCZT. `0` = it never expires.
    pub expiry_height: u32,
    /// The consensus branch the signed transaction is under, read from the PCZT beside its expiry.
    /// ABSENT means UNKNOWN, not NU6.3: a record without it was written by a build that did not keep
    /// the branch, and after the next upgrade such a build can be running again (a rollback, a stale
    /// binary: #522 happened) with an engine that builds the new branch. Calling that record NU6.3
    /// would cap it at the old upgrade and declare a transaction that can still be mined dead. So the
    /// epoch cap applies to a known branch only, and an unknown one keeps the rule it always had:
    /// its expiry plus the reorg margin. An unreadable record is never the price of adding the field.
    #[serde(default)]
    pub branch_id: Option<u32>,
    pub recorded_at_unix: u64,
}

/// Why a record could not be written.
#[derive(Debug, PartialEq, Eq)]
pub enum RecordError {
    /// A record for this proposal already exists: another attempt owns it.
    Exists,
    Io(String),
}

/// `<vaults_dir>/<vault>/send-attempts`.
pub fn attempts_dir(vaults_dir: &Path, vault: &str) -> PathBuf {
    vaults_dir.join(vault).join("send-attempts")
}

/// Where a proposal's record lives. Keyed by the id through the SAME sanitizer as the proposal's own
/// file, so an id spelled another way in a URL still reaches the same record.
pub fn attempt_path(vaults_dir: &Path, vault: &str, proposal_id: &str) -> PathBuf {
    attempts_dir(vaults_dir, vault).join(format!("{}.json", proposal_file_stem(proposal_id)))
}

/// The device that holds a directory (`0` where the platform has no device id). Read from the
/// directory's metadata, which needs no permission on the directory itself.
fn device_of(dir: &Path) -> std::io::Result<u64> {
    let meta = std::fs::metadata(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(meta.dev())
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        Ok(0)
    }
}

/// Open a directory for reading, to learn whether it can be reached. A directory cannot be opened as
/// a file where the platform has no directory sync, so there its existence is the check.
fn open_dir(dir: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        std::fs::File::open(dir).map(drop)
    }
    #[cfg(not(unix))]
    {
        std::fs::metadata(dir).map(|_| ())
    }
}

/// Whether the error of a write-permission probe says the directory cannot be written by this
/// process. Only a refusal for lack of permission (EACCES) or a read-only volume (EROFS) does; any
/// other error, a sandbox filter answering EPERM or ENOSYS for example, says nothing about the
/// directory, so the walk refuses rather than end.
#[cfg(unix)]
fn errno_means_unwritable(errno: Option<i32>) -> bool {
    matches!(errno, Some(libc::EACCES) | Some(libc::EROFS))
}

/// Make a vault's record directory exist, and make its name durable at every level, on EVERY call:
/// the record directory in the vault's, the vault's in the records root, the root in its own parent
/// (a relative root with no directory part, `konclave.db.sends`, has the current directory as its
/// parent), and then every directory on the canonical path of the root in ITS parent, the root's own
/// entry included, up to the top of the volume that holds the root. Each level is synced whatever
/// made it. The walk upward reads the device of each parent, then opens it. It ends at the first
/// parent on another device than the root's, opened or not, because a mount point exists before the
/// volume is mounted and nothing here can create it or anything above it; when the root is itself a
/// mount point, nothing outside the volume is synced. It also ends at a parent that cannot be opened for lack of
/// permission and the probe of write permission fails with EACCES or EROFS (or the platform has no such
/// probe), since no entry in it can have been made by this process. A parent that cannot be opened but can be written, any other failure to open, and
/// any failure to sync, refuses the call, naming the directory; so does a parent or root whose
/// metadata cannot be read, and a probe of write permission that fails with any other error. The ONE way the record directory is
/// made, for the record and for the probe that runs before the devices sign.
fn ensure_record_dir(
    vaults_dir: &Path,
    vault: &str,
    sync: &impl Fn(&Path) -> std::io::Result<()>,
    dev_of: &impl Fn(&Path) -> std::io::Result<u64>,
    open: &impl Fn(&Path) -> std::io::Result<()>,
) -> std::io::Result<PathBuf> {
    let named = |dir: &Path, e: std::io::Error| {
        std::io::Error::new(e.kind(), format!("{}: {e}", dir.display()))
    };
    let dir = attempts_dir(vaults_dir, vault);
    std::fs::create_dir_all(&dir).map_err(|e| named(&dir, e))?;
    let absolute = vaults_dir
        .canonicalize()
        .map_err(|e| named(vaults_dir, e))?;
    let root_device = dev_of(&absolute).map_err(|e| named(&absolute, e))?;
    open(&absolute).map_err(|e| named(&absolute, e))?;
    let mut above_root: Vec<PathBuf> = Vec::new();
    for level in absolute.ancestors() {
        let Some(parent) = level.parent() else { break };
        match dev_of(parent) {
            Ok(device) if device != root_device => break,
            Ok(_) => {}
            Err(e) => return Err(named(parent, e)),
        }
        match open(parent) {
            Ok(()) => above_root.push(parent.to_path_buf()),
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
                #[cfg(unix)]
                {
                    let c = std::ffi::CString::new(parent.as_os_str().as_encoded_bytes())
                        .map_err(|_| named(parent, std::io::Error::from(e.kind())))?;
                    // SAFETY: the pointer is a valid NUL-terminated string for the whole call.
                    let r = unsafe {
                        libc::faccessat(libc::AT_FDCWD, c.as_ptr(), libc::W_OK, libc::AT_EACCESS)
                    };
                    let errno = std::io::Error::last_os_error().raw_os_error();
                    if r == 0 || !errno_means_unwritable(errno) {
                        return Err(named(parent, e));
                    }
                }
                #[cfg(not(unix))]
                let _ = &e;
                break;
            }
            Err(e) => return Err(named(parent, e)),
        }
    }
    for parent in above_root.iter().rev() {
        sync(parent).map_err(|e| named(parent, e))?;
    }
    let parent_of = |p: &Path| match p.parent() {
        Some(q) if q.as_os_str().is_empty() => Some(PathBuf::from(".")),
        q => q.map(Path::to_path_buf),
    };
    // The root's own entry was synced by the walk, in its real parent and only when that parent is on
    // the root's device, so the root is not a level here.
    let levels = [vaults_dir.join(vault), dir.clone()];
    for made in &levels {
        if let Some(parent) = parent_of(made) {
            sync(&parent).map_err(|e| named(&parent, e))?;
        }
    }
    Ok(dir)
}

/// Write the record durably and atomically, and only if none exists. The content is written to a
/// temporary file and synced BEFORE it takes the final name, by a hard link that fails if the name is
/// taken, so the final path is never seen empty or half written and two attempts cannot both own it.
/// If the directory entry cannot be made durable the record is taken back: a send that is refused for
/// that must not also leave a hold behind.
pub fn record_attempt(vaults_dir: &Path, a: &Attempt) -> Result<(), RecordError> {
    record_attempt_with(vaults_dir, a, sync_dir)
}

/// [`record_attempt`] with the directory sync as a parameter, so its failure can be tested.
fn record_attempt_with(
    vaults_dir: &Path,
    a: &Attempt,
    sync: impl Fn(&Path) -> std::io::Result<()>,
) -> Result<(), RecordError> {
    let stem = proposal_file_stem(&a.proposal_id);
    if stem.is_empty() {
        return Err(RecordError::Io("the proposal id names no file".into()));
    }
    let dir = ensure_record_dir(vaults_dir, &a.vault_id, &sync, &device_of, &open_dir)
        .map_err(|e| RecordError::Io(e.to_string()))?;
    let json = serde_json::to_vec(a).map_err(|e| RecordError::Io(e.to_string()))?;

    let tmp = unique_tmp(&dir, &stem, "tmp");
    if let Err(e) = write_synced(&tmp, &json) {
        let _ = std::fs::remove_file(&tmp);
        return Err(RecordError::Io(e.to_string()));
    }
    let final_path = attempt_path(vaults_dir, &a.vault_id, &a.proposal_id);
    let linked = std::fs::hard_link(&tmp, &final_path);
    let _ = std::fs::remove_file(&tmp);
    match linked {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return Err(RecordError::Exists),
        Err(e) => return Err(RecordError::Io(e.to_string())),
    }
    if let Err(e) = sync(&dir) {
        let _ = std::fs::remove_file(&final_path);
        return Err(RecordError::Io(e.to_string()));
    }
    Ok(())
}

/// Replace an existing record atomically (temporary file, sync, rename over it). Used once, to add the
/// id the broadcast tool reported when it differs from the derived one.
fn rewrite_attempt(vaults_dir: &Path, a: &Attempt) -> std::io::Result<()> {
    let dir = attempts_dir(vaults_dir, &a.vault_id);
    let json = serde_json::to_vec(a).map_err(std::io::Error::other)?;
    replace_file(
        &attempt_path(vaults_dir, &a.vault_id, &a.proposal_id),
        &dir,
        &json,
        write_synced,
    )?;
    sync_dir(&dir)
}

/// Whether a directory can hold a record: write a temporary file, give it a second name by hard link,
/// make the directory durable, clean up. Run at boot on the vaults directory, so an operator sees a
/// volume that cannot hold records in the log rather than at the first payment.
pub fn probe_volume(dir: &Path) -> Result<(), String> {
    let tmp = unique_tmp(dir, "probe", "tmp");
    let lnk = unique_tmp(dir, "probe", "lnk");
    let result = (|| -> Result<(), String> {
        write_synced(&tmp, b"probe").map_err(|e| format!("cannot write a file: {e}"))?;
        std::fs::hard_link(&tmp, &lnk).map_err(|e| format!("cannot make a hard link: {e}"))?;
        sync_dir(dir).map_err(|e| format!("cannot sync the directory: {e}"))
    })();
    let _ = std::fs::remove_file(&tmp);
    let _ = std::fs::remove_file(&lnk);
    result
}

/// [`probe_volume`] on a vault's own record directory, created if need be. Run BEFORE the devices are
/// asked to sign, so a volume that cannot hold the record refuses at no cost to anyone.
pub fn probe_record_dir(vaults_dir: &Path, vault: &str) -> Result<(), String> {
    probe_record_dir_with(vaults_dir, vault, sync_dir)
}

fn probe_record_dir_with(
    vaults_dir: &Path,
    vault: &str,
    sync: impl Fn(&Path) -> std::io::Result<()>,
) -> Result<(), String> {
    let dir = ensure_record_dir(vaults_dir, vault, &sync, &device_of, &open_dir)
        .map_err(|e| format!("cannot make the directory durable: {e}"))?;
    probe_volume(&dir)
}

/// The walk of [`ensure_record_dir`] on the records root itself, for the boot check: a scratch vault
/// directory is made through the one function and taken away again.
pub fn probe_records_root(vaults_dir: &Path) -> Result<(), String> {
    const SCRATCH: &str = "_boot-probe";
    let made = ensure_record_dir(vaults_dir, SCRATCH, &sync_dir, &device_of, &open_dir);
    let _ = std::fs::remove_dir_all(vaults_dir.join(SCRATCH));
    made.map(drop)
        .map_err(|e| format!("cannot make the directory durable: {e}"))
}

/// Read a record's text: the shape, and a txid that is a txid.
fn parse_attempt(text: &str) -> Result<Attempt, String> {
    let a: Attempt =
        serde_json::from_str(text).map_err(|e| format!("the record is unreadable: {e}"))?;
    let valid = |t: &str| t.len() == 64 && t.bytes().all(|b| b.is_ascii_hexdigit());
    if !valid(&a.txid) || a.reported_txid.as_deref().is_some_and(|t| !valid(t)) {
        return Err("the record holds no valid txid".into());
    }
    Ok(a)
}

/// The record for a proposal, if any. A record that is there but cannot be read is an error, not "no
/// record": the send is then refused rather than assumed safe.
pub fn load_attempt(
    vaults_dir: &Path,
    vault: &str,
    proposal_id: &str,
) -> Result<Option<Attempt>, String> {
    let path = attempt_path(vaults_dir, vault, proposal_id);
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("cannot read the record: {e}")),
    };
    parse_attempt(&text).map(Some)
}

/// Move a dead attempt aside (kept as a trail) so the proposal can be sent again.
pub(crate) fn archive_attempt(
    vaults_dir: &Path,
    vault: &str,
    proposal_id: &str,
    now: u64,
) -> std::io::Result<()> {
    let from = attempt_path(vaults_dir, vault, proposal_id);
    let to = attempts_dir(vaults_dir, vault).join(format!(
        "{}.expired-{now}.json",
        proposal_file_stem(proposal_id)
    ));
    std::fs::rename(from, to)
}

/// What the chain says about an earlier attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Settlement {
    /// The transaction is mined.
    Mined,
    /// Not mined, and it still can be: keep refusing.
    StillPossible,
    /// Not mined, and it can never be: past its expiry plus the reorg margin, or (`by_epoch`) past
    /// the block before the network upgrade it was not signed for, whichever came first. The screen
    /// words the two differently: one is a payment that lapsed, the other a payment the upgrade
    /// overtook, which needs a new signature.
    Dead { by_epoch: bool },
}

/// The id the wallet lists this attempt's transaction under, if it is mined: the derived one or, when
/// the broadcast tool reported a different one, that. Compared without regard to case.
fn mined_txid<'a>(a: &'a Attempt, mined: &[String]) -> Option<&'a str> {
    let listed = |t: &str| mined.iter().any(|m| m.eq_ignore_ascii_case(t));
    if listed(&a.txid) {
        return Some(&a.txid);
    }
    a.reported_txid.as_deref().filter(|t| listed(t))
}

/// Decide an attempt against what a freshly synced wallet reports. Pure.
///
/// `Dead` needs a real expiry (`0` means the transaction never expires, so it is never dead BY
/// EXPIRY) and a tip past it plus the reorg margin; a wallet that reports no tip (`0`) cannot be past
/// anything. Anything unclear is `StillPossible`, because the cost of waiting is a held proposal and
/// the cost of guessing wrong is a second payment.
///
/// With the epoch cap on (the boot check showed the table's next-upgrade height is the engine's) a
/// transaction is also dead once it is past the block before that upgrade by the margin, if the
/// table has seen that upgrade activate (`seen_through`; a scheduled one ends nothing), and that
/// verdict needs a SCANNED height, not the tip: the wallet reports the tip it knows, and a scan
/// behind it could still have the transaction mined in a block it has not read. Until the engine
/// exposes a scanned height it is the tip less [`SCAN_MARGIN`].
pub fn settle(a: &Attempt, view: &WalletView) -> Settlement {
    settle_with(a, view, &MAINNET, crate::epoch::cap_is_on())
}

/// [`settle`] against a given table and cap switch, so a rule that only acts across an upgrade can be
/// tested without one on mainnet.
pub fn settle_with(a: &Attempt, view: &WalletView, table: &Table, cap_on: bool) -> Settlement {
    if mined_txid(a, &view.mined).is_some() {
        return Settlement::Mined;
    }
    let tip = view.tip;
    if a.expiry_height != 0 && !epochs::within_margin(a.expiry_height, tip) {
        return Settlement::Dead { by_epoch: false };
    }
    // Only a record that knows its branch can be capped by an upgrade, and only one that HAS an expiry:
    // the wallet keeps the note of a transaction with none reserved for ever (zcash_client_sqlite
    // 0.22, `tx_unexpired_condition`), so declaring it dead would invite a resend that can only fail on
    // balance. It stays held, as `expiry 0 is never dead` always did.
    if let (true, Some(branch), true) = (cap_on, a.branch_id, a.expiry_height != 0) {
        // Capped only when a LATER upgrade exists and the transaction outlives the block before it.
        let capped = table.capped_by_next(branch, a.expiry_height);
        if let (true, Some(last)) = (capped, table.minable_until(branch, a.expiry_height)) {
            let scanned = match view.scanned {
                Some(s) => s.min(tip),
                None => tip.saturating_sub(u64::from(SCAN_MARGIN)),
            };
            if !epochs::within_margin(last, scanned) {
                return Settlement::Dead { by_epoch: true };
            }
        }
    }
    Settlement::StillPossible
}

/// The steps a send needs from the engine, behind one trait so the rule can be tested without it.
/// Crate-private on purpose: the only way to drive a send from outside is [`send_proposal`] with a
/// [`LiveSend`], so nothing outside can call `broadcast` on its own.
pub(crate) trait SendSteps {
    /// Build, prove and collect the quorum's signature. Nothing is broadcast.
    fn prepare(&self) -> Result<SignedSend, ToolError>;
    /// Broadcast a signed transaction. Called only by [`send_with`], after the record exists.
    fn broadcast(&self, signed: &SignedSend) -> Result<String, ToolError>;
    /// Sync the wallet and read its tip and mined txids.
    fn settle_wallet(&self) -> Result<WalletView, ToolError>;
    /// The table and the cap switch `settle` reads: the live ones, unless a test says otherwise.
    fn epoch_rules(&self) -> (Table, bool) {
        (MAINNET, crate::epoch::cap_is_on())
    }
    /// The clock a payment's expiry is read against, in unix seconds: the wall clock, unless a test
    /// says otherwise.
    fn clock_unix(&self) -> i64 {
        i64::try_from(now_unix()).unwrap_or(i64::MAX)
    }
}

// What a screen shows when a send did not finish cleanly. The web app turns any error it reads into
// a message by keywords (`humanError`, ui/src/api.ts), and several keywords - "connection", "refused",
// "timed out", "expired", "share", "signature" - become "nothing was sent". These cases are exactly
// where the sender cannot say that, so the wording avoids every one of them and stays under the 140
// characters the screen shows verbatim. The coordinator and the local bridge both answer with these.
pub const UNSETTLED_TEXT: &str =
    "an earlier attempt to send this payment is not settled; it may already be on the network, do not retry yet";
pub const BROADCAST_TEXT: &str =
    "the payment may or may not have reached the network; do not retry yet, check the vault's history first";
pub const RECORD_TEXT: &str =
    "this send could not be recorded, so nothing was sent; ask the operator to check its storage";

/// The proposal a send is for, as [`send_with`] needs it: which vault and proposal its record is
/// filed under, the state it reads now, and how a payment is recorded as made. The hosted
/// coordinator's proposal and the local bridge's are two of these, so both go through one order.
pub(crate) trait SendTarget {
    fn vault_id(&self) -> &str;
    fn proposal_id(&self) -> &str;
    /// `"ready"`, `"sent"`, or any other state's name.
    fn state(&self) -> String;
    /// The unix second after which the approval no longer stands, when this proposal carries one.
    /// Read when the send starts and again once the devices have signed, through
    /// [`crate::proposal::past_deadline`].
    fn expiry_unix(&self) -> Option<i64> {
        None
    }
    /// Record the payment as made with `txid`. Returns what could not be written.
    fn mark_sent(self, vaults_dir: &Path, a: &Attempt, txid: &str) -> Vec<String>;
}

impl SendTarget for HelperProposal {
    fn vault_id(&self) -> &str {
        &self.vault_id
    }
    fn proposal_id(&self) -> &str {
        &self.id
    }
    fn state(&self) -> String {
        self.state.clone()
    }
    fn expiry_unix(&self) -> Option<i64> {
        self.deadline()
    }
    fn mark_sent(self, vaults_dir: &Path, a: &Attempt, txid: &str) -> Vec<String> {
        mark_mined(vaults_dir, self, a, txid)
    }
}

/// Whether `p`'s deadline has passed on the send's clock.
fn deadline_passed<S: SendSteps, P: SendTarget>(p: &P, steps: &S) -> bool {
    p.expiry_unix()
        .is_some_and(|e| crate::proposal::past_deadline(e, steps.clock_unix()))
}

/// What a send ended in. The coordinator maps this to a status and a text in one place.
#[derive(Debug)]
pub enum SendResult<R> {
    /// Broadcast. `record_error` is set when the proposal's own record could not be written; the send
    /// itself went out and the attempt record guards against a repeat.
    Sent {
        txid: String,
        sighash: String,
        record_error: Option<String>,
    },
    /// An earlier attempt was found mined; the proposal is now `sent`. `record_error` as for `Sent`.
    AlreadySent {
        txid: String,
        record_error: Option<String>,
    },
    /// The proposal is not `ready` (and no earlier attempt explains it).
    NotReady { state: String },
    /// An earlier attempt is not settled: it may be on the network. Nothing was built.
    Unsettled { why: String },
    /// A gate before the room (the caller's own) refused.
    Refused(R),
    /// Building or signing failed. Nothing was broadcast.
    PrepareFailed(ToolError),
    /// The record could not be written, so nothing was broadcast.
    RecordFailed(String),
    /// An earlier attempt was overtaken by a network upgrade: it can never be mined. It is archived
    /// and nothing new was built; pressing Send again builds a new transaction under the new rules, so
    /// the new signature is asked for knowingly. `held_until` is the height the wallet keeps the
    /// earlier transaction's funds reserved until, when that is still ahead (a crossing's expiry is
    /// weeks away, and the funds are not spendable until it passes).
    NeedsNewSignature { held_until: Option<u32> },
    /// The broadcast errored. The attempt stays: the transaction may or may not be on the network.
    BroadcastFailed { txid: String, error: ToolError },
}

fn now_unix() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// What a log line says. One function, the only way text reaches the log from here, and tested
/// itself: the vault's whole id and line breaks never get through.
fn log_line(vault: &str, proposal: &str, what: &str) -> String {
    format!(
        "vault {} proposal {}: {}",
        short_id(vault),
        loggable(vault, proposal),
        loggable(vault, what)
    )
}

pub(crate) fn log(vault: &str, proposal: &str, what: &str) {
    eprintln!("{}", log_line(vault, proposal, what));
}

/// What a request asked for, once it asked for the send itself. The only way to get one is
/// [`Broadcast::asked`], and [`send_proposal`] takes one, so a caller cannot reach the send without
/// having decided what its request meant: taking the refusal out of a caller leaves nothing to pass.
#[derive(Debug, Clone, Copy)]
pub struct Broadcast(());

impl Broadcast {
    /// `Some(false)` is a request for the send itself. A request that asks for anything else, or
    /// does not say, gets nothing.
    pub fn asked(dry_run: Option<bool>) -> Option<Broadcast> {
        (dry_run == Some(false)).then_some(Broadcast(()))
    }
}

/// Send an approved proposal: the one place that decides whether a transaction may leave.
///
/// The hosted coordinator's whole entry point; the work is [`send_with`], which tests drive with a
/// stand-in for the engine.
pub fn send_proposal<R>(
    vaults_dir: &Path,
    p: HelperProposal,
    _asked: Broadcast,
    steps: &LiveSend<'_>,
    preflight: impl FnOnce(&HelperProposal) -> Result<(), R>,
) -> SendResult<R> {
    send_with(vaults_dir, p, steps, preflight)
}

/// Order, and why it is this order:
/// 1. A proposal already `sent` is done.
/// 2. A send first SETTLES any earlier attempt against the chain, BEFORE the state check: a
///    payment that went out can read `expired` or `pending` by now (the state is recomputed on every
///    load), and checking state first would leave it out of the ledger for good.
/// 3. Only a `ready` proposal inside its expiry goes on, through the caller's own gates (`preflight`: plan, capacity,
///    funding), which run before any room opens.
/// 4. The volume is checked able to hold a record, then `prepare`, then the deadline once more on
///    the send's clock, then the record, then the broadcast. If the record cannot be written,
///    nothing is broadcast.
pub(crate) fn send_with<S: SendSteps, P: SendTarget, R>(
    vaults_dir: &Path,
    p: P,
    steps: &S,
    preflight: impl FnOnce(&P) -> Result<(), R>,
) -> SendResult<R> {
    let vault = p.vault_id().to_string();
    let id = p.proposal_id().to_string();

    // Any earlier attempt is settled against the chain before anything else, by the one function that
    // does it (the bridge's settle route calls the same one).
    let p = match settle_attempt(vaults_dir, p, steps) {
        Settled::Left(state) => return SendResult::NotReady { state },
        Settled::NoAttempt(p) => p,
        Settled::Mined { txid, record_error } => {
            return SendResult::AlreadySent { txid, record_error }
        }
        Settled::StillPossible { until } => {
            return SendResult::Unsettled {
                why: format!("transaction not mined yet; it can be until height {until}"),
            }
        }
        Settled::Unreadable(why) | Settled::WalletUnread(why) | Settled::ArchiveFailed(why) => {
            return SendResult::Unsettled { why }
        }
        // Told "your approval stands" only while the proposal is still ready and inside its
        // deadline: one past it falls to the checks below and reads expired.
        Settled::Archived {
            p,
            by_epoch,
            held_until,
        } => {
            if by_epoch && p.state() == "ready" && !deadline_passed(&p, steps) {
                return SendResult::NeedsNewSignature { held_until };
            }
            p
        }
    };

    if p.state() != "ready" {
        return SendResult::NotReady { state: p.state() };
    }
    // A ready payment past its deadline reads expired. Settling above has already answered for any
    // send on record, so this only meets a payment with none, or whose record was just archived.
    if deadline_passed(&p, steps) {
        return SendResult::NotReady {
            state: "expired".into(),
        };
    }
    if let Err(r) = preflight(&p) {
        return SendResult::Refused(r);
    }
    // Before any device is asked to sign: a volume that cannot hold the record refuses here.
    if let Err(why) = probe_record_dir(vaults_dir, &vault) {
        log(
            &vault,
            &id,
            &format!("no record possible, nothing built: {why}"),
        );
        return SendResult::RecordFailed(why);
    }

    let signed = match steps.prepare() {
        Ok(s) => s,
        Err(e) => return SendResult::PrepareFailed(e),
    };
    // The deadline is read on the send's clock before anything is built and again before anything
    // is recorded. Past it, nothing is recorded and nothing leaves; the proposal can be proposed
    // again.
    if deadline_passed(&p, steps) {
        log(
            &vault,
            &id,
            "the deadline passed while the devices signed; nothing broadcast",
        );
        return SendResult::NotReady {
            state: "expired".into(),
        };
    }
    // The record comes first. From here on a later request can ask the chain what became of this.
    let mut attempt = Attempt {
        version: record_version(),
        proposal_id: id.clone(),
        vault_id: vault.clone(),
        txid: signed.txid().to_string(),
        reported_txid: None,
        sighash: signed.sighash().to_string(),
        signatures: signed.signatures().to_vec(),
        expiry_height: signed.expiry_height(),
        branch_id: Some(signed.branch_id()),
        recorded_at_unix: now_unix(),
    };
    match record_attempt(vaults_dir, &attempt) {
        Ok(()) => {}
        // Another attempt owns the name and may have broadcast: that is a hold, not a failure to retry.
        Err(RecordError::Exists) => {
            let why = "another attempt already holds this proposal".to_string();
            log(&vault, &id, &format!("{why}; nothing broadcast"));
            return SendResult::Unsettled { why };
        }
        Err(RecordError::Io(why)) => {
            log(
                &vault,
                &id,
                &format!("send record not written, nothing broadcast: {why}"),
            );
            return SendResult::RecordFailed(why);
        }
    }

    let reported = match steps.broadcast(&signed) {
        Ok(t) => t,
        Err(error) => {
            log(
                &vault,
                &id,
                &format!("broadcast errored, the attempt stays on record: {error}"),
            );
            return SendResult::BroadcastFailed {
                txid: attempt.txid,
                error,
            };
        }
    };

    let mut problems: Vec<String> = Vec::new();
    // The id the tool reports is the one on the chain. If it is not the one derived from what the
    // devices signed, say so loudly, keep BOTH on record so the transaction is found either way, and
    // show the reported one.
    let txid = if reported.eq_ignore_ascii_case(&attempt.txid) {
        attempt.txid.clone()
    } else {
        log(
            &vault,
            &id,
            &format!(
                "ALERT: the tool reported txid {reported}, the signed transaction derives {}",
                attempt.txid
            ),
        );
        attempt.reported_txid = Some(reported.clone());
        if let Err(e) = rewrite_attempt(vaults_dir, &attempt) {
            problems.push(format!("send record: {e}"));
        }
        reported
    };

    // The same function that settles a payment found mined: trail first, then the proposal.
    problems.extend(p.mark_sent(vaults_dir, &attempt, &txid));
    let record_error = if problems.is_empty() {
        None
    } else {
        let joined = problems.join("; ");
        log(
            &vault,
            &id,
            &format!("SENT, but a record was not written: {joined}"),
        );
        Some(joined)
    };
    SendResult::Sent {
        txid,
        sighash: attempt.sighash,
        record_error,
    }
}

/// Record a payment as made: the ceremony record a normal send writes (once per txid), THEN the
/// proposal as `sent`. The one function for both ways a payment gets here - a send that has just
/// broadcast, and a transaction found mined later - so there is one order and one set of failures.
/// The trail comes first and the proposal only if it was written: a proposal marked `sent` leaves
/// the held list for good, so a trail entry that failed would never be written again; left `ready`,
/// the record stays held and the next settling tries both. Returns what could not be written.
fn mark_mined(vaults_dir: &Path, mut p: HelperProposal, a: &Attempt, txid: &str) -> Vec<String> {
    let mut problems: Vec<String> = Vec::new();
    let trail = load_ceremonies(vaults_dir, &a.vault_id);
    let listed = trail.iter().any(|c| {
        c.txid
            .as_deref()
            .is_some_and(|t| t.eq_ignore_ascii_case(txid))
    });
    if !listed {
        let rec = CeremonyRecord {
            vault_id: a.vault_id.clone(),
            sighash: a.sighash.clone(),
            signatures: a.signatures.clone(),
            txid: Some(txid.to_string()),
            dry_run: false,
            created_at_unix: now_unix(),
        };
        if let Err(e) = append_ceremony(vaults_dir, &rec) {
            problems.push(format!("ceremony record: {e}"));
        }
    }
    if problems.is_empty() {
        p.state = "sent".into();
        p.txid = Some(txid.to_string());
        if let Err(e) = save_proposal(vaults_dir, &p) {
            problems.push(format!("proposal record: {e}"));
        }
    }
    if !problems.is_empty() {
        log(
            &a.vault_id,
            &a.proposal_id,
            &format!(
                "a record of this payment was not written: {}",
                problems.join("; ")
            ),
        );
    }
    problems
}

/// A record of a send whose payment is not yet `sent`.
#[derive(Debug)]
pub(crate) enum Held {
    Record(Attempt),
    /// A record that cannot be read: the file's stem. It refuses every Send for its proposal and
    /// nothing settles it by itself, so it is counted and named, never skipped.
    Unreadable(String),
    /// The vault's record directory itself cannot be read (anything but "it does not exist"), so no
    /// record can be told from another: every payment of the vault is held, as Send already holds it
    /// ([`load_attempt`] answers an error for any failure but `NotFound`).
    Directory,
}

/// Every record of a vault whose proposal is not yet `sent`. A record of a FINISHED send stays on disk
/// for good, so the directory's contents are not the list of held payments: this crosses each record
/// with the proposal's own state. Reads each record and its proposal, every time it is called.
fn held_in(vaults_dir: &Path, vault: &str) -> Vec<Held> {
    let now = now_unix();
    held_in_with(vaults_dir, vault, |n| {
        hosted_sent(vaults_dir, vault, n.as_str(), now)
    })
}

/// Whether the coordinator's proposal `id` of `vault` already reads `sent`: the one reading of that
/// for [`held_in`] and [`unsettled_attempts`].
fn hosted_sent(vaults_dir: &Path, vault: &str, id: &str, now: u64) -> bool {
    load_proposal(vaults_dir, vault, id, now).is_some_and(|p| p.state == "sent")
}

/// What a record names its payment by: the exact proposal id when the record can be read, only the
/// file's stem when it cannot (several ids can file under one stem). The caller's `sent` is told which,
/// so an unreadable record is judged by every proposal under its stem and never by a proposal whose
/// id merely equals the stem.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Named<'a> {
    Id(&'a str),
    Stem(&'a str),
}

impl Named<'_> {
    pub fn as_str(&self) -> &str {
        match self {
            Named::Id(s) | Named::Stem(s) => s,
        }
    }
}

/// [`held_in`] with the proposal's state read by the caller: `sent` is asked how the record names
/// its payment ([`Named`]) and answers whether that payment is already `sent`. The hosted coordinator
/// reads its proposal files, the local bridge its database; what counts as held is decided here for
/// both.
pub(crate) fn held_in_with(
    vaults_dir: &Path,
    vault: &str,
    sent: impl Fn(Named<'_>) -> bool,
) -> Vec<Held> {
    let entries = match std::fs::read_dir(attempts_dir(vaults_dir, vault)) {
        Ok(e) => e,
        // No record directory: nothing was ever put on record for this vault.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Vec::new(),
        // Anything else is not "nothing held": a directory that cannot be read may hold the record of
        // a payment that went out. Send refuses on the same failure, so this reader says the same.
        Err(e) => {
            log(vault, "-", &format!("the send records cannot be read: {e}"));
            // `sent` cannot judge a record nobody could read: whoever maps this to payments asks it
            // for each payment ([`held_by_proposal`]).
            return vec![Held::Directory];
        }
    };
    held_from_entries(
        vault,
        entries.map(|e| e.map(|e| (e.file_name().to_string_lossy().into_owned(), e.path()))),
        sent,
    )
}

/// Whether the vault's record directory cannot be listed (or one of its entries cannot): the one
/// state in which no record can be said to exist or not to exist.
pub(crate) fn record_directory_unreadable(vaults_dir: &Path, vault: &str) -> bool {
    held_in_with(vaults_dir, vault, |_| false)
        .iter()
        .any(|h| matches!(h, Held::Directory))
}

/// [`held_in_with`] over the directory's entries as read: `(file name, path)`, or the error that
/// stopped the read. An entry that cannot be read is a record that may exist, so it holds the vault
/// exactly as a directory that cannot be listed does, rather than dropping out of the list.
fn held_from_entries(
    vault: &str,
    entries: impl Iterator<Item = std::io::Result<(String, PathBuf)>>,
    sent: impl Fn(Named<'_>) -> bool,
) -> Vec<Held> {
    let mut out = Vec::new();
    for entry in entries {
        let (name, path) = match entry {
            Ok(e) => e,
            Err(e) => {
                log(vault, "-", &format!("a send record cannot be listed: {e}"));
                return vec![Held::Directory];
            }
        };
        // `<stem>.json` only: temporaries start with a dot, archives carry `.expired-`.
        if name.starts_with('.') || name.contains(".expired-") {
            continue;
        }
        let Some(stem) = name.strip_suffix(".json").map(str::to_string) else {
            continue;
        };
        match std::fs::read_to_string(path)
            .map_err(|e| e.to_string())
            .and_then(|t| parse_attempt(&t))
        {
            Ok(a) => {
                if !sent(Named::Id(&a.proposal_id)) {
                    out.push(Held::Record(a));
                }
            }
            Err(_) => {
                if !sent(Named::Stem(&stem)) {
                    out.push(Held::Unreadable(stem));
                }
            }
        }
    }
    out
}

/// What the screen is told about a payment whose send is on record and not settled.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingSend {
    /// The transaction to look for. `None` when the record cannot be read.
    pub txid: Option<String>,
    /// The record (or the directory it is in) cannot be read: nothing says what was sent.
    pub unreadable: bool,
    /// It is the directory of records that cannot be read, not one record: this device does not know
    /// that a send of THIS payment exists, only that it cannot rule one out.
    pub directory: bool,
}

impl PendingSend {
    fn unreadable() -> Self {
        PendingSend {
            txid: None,
            unreadable: true,
            directory: false,
        }
    }
}

/// Payment id -> what is on record for it.
pub(crate) type HeldMap = std::collections::HashMap<String, PendingSend>;

/// The ONE mapping from a held record to the payments it names, for the reconcile pass and the
/// screen's read alike. `ids` are the vault's payments, `sent` says whether one has left the wallet.
///
/// A readable record names the payment by its exact id, and only when the vault lists one; an
/// unreadable one names every payment that files under its stem, and a record directory that cannot be
/// read names every payment the vault lists that has not left. (Send reads a record by the stem and
/// does not compare ids: two ids that file under one stem would read here as two payments and in Send
/// as one record. Ids are hex, so they do not collide.)
pub(crate) fn held_by_proposal(
    records: &Path,
    dir: &str,
    ids: &[&str],
    sent: impl Fn(Named<'_>) -> bool,
) -> HeldMap {
    let mut out = HeldMap::new();
    for h in held_in_with(records, dir, &sent) {
        match h {
            Held::Record(a) => {
                if ids.contains(&a.proposal_id.as_str()) {
                    out.insert(
                        a.proposal_id,
                        PendingSend {
                            txid: Some(a.txid),
                            unreadable: false,
                            directory: false,
                        },
                    );
                }
            }
            Held::Unreadable(stem) => {
                for id in ids.iter().filter(|id| proposal_file_stem(id) == stem) {
                    out.insert(id.to_string(), PendingSend::unreadable());
                }
            }
            Held::Directory => {
                for id in ids.iter().filter(|id| !sent(Named::Id(id))) {
                    out.insert(
                        id.to_string(),
                        PendingSend {
                            directory: true,
                            ..PendingSend::unreadable()
                        },
                    );
                }
            }
        }
    }
    out
}

/// The readable records of `dir` whose payment is held.
pub(crate) fn held_records(
    records: &Path,
    dir: &str,
    sent: impl Fn(Named<'_>) -> bool,
) -> Vec<Attempt> {
    held_in_with(records, dir, sent)
        .into_iter()
        .filter_map(|h| match h {
            Held::Record(a) => Some(a),
            Held::Unreadable(_) | Held::Directory => None,
        })
        .collect()
}

/// What settling an earlier attempt came to. `P` is handed back when the payment goes on.
pub(crate) enum Settled<P> {
    /// The payment is already `sent`.
    Left(String),
    /// No earlier attempt is on record.
    NoAttempt(P),
    /// The attempt was found mined; the payment is now `sent`. `record_error` as for [`SendResult::Sent`].
    Mined {
        txid: String,
        record_error: Option<String>,
    },
    /// Not mined, and it can still be, until this height.
    StillPossible { until: u32 },
    /// Not mined and it never can be: archived, so the payment may be sent again.
    Archived {
        p: P,
        by_epoch: bool,
        held_until: Option<u32>,
    },
    /// The record is there and cannot be read.
    Unreadable(String),
    /// The wallet could not be read, so the chain was not asked.
    WalletUnread(String),
    /// A dead attempt could not be archived.
    ArchiveFailed(String),
}

/// What settling needs from the engine: the wallet as it stands and the epoch rules. Every
/// [`SendSteps`] is one; the bridge's settle route is one that cannot build or broadcast.
pub(crate) trait SettleSteps {
    fn read_wallet(&self) -> Result<WalletView, ToolError>;
    fn rules(&self) -> (Table, bool);
}

impl<T: SendSteps + ?Sized> SettleSteps for T {
    fn read_wallet(&self) -> Result<WalletView, ToolError> {
        self.settle_wallet()
    }
    fn rules(&self) -> (Table, bool) {
        self.epoch_rules()
    }
}

/// Settle an earlier attempt of `p` against the chain, and nothing more: it builds, proves and
/// broadcasts nothing. [`send_with`] goes through it before anything is built, and so does the
/// bridge's settle route.
pub(crate) fn settle_attempt<S: SettleSteps + ?Sized, P: SendTarget>(
    vaults_dir: &Path,
    p: P,
    steps: &S,
) -> Settled<P> {
    let vault = p.vault_id().to_string();
    let id = p.proposal_id().to_string();

    if p.state() == "sent" {
        return Settled::Left(p.state());
    }

    let a = match load_attempt(vaults_dir, &vault, &id) {
        Err(why) => {
            log(
                &vault,
                &id,
                &format!("earlier send record: {why}; refusing"),
            );
            return Settled::Unreadable(why);
        }
        Ok(None) => return Settled::NoAttempt(p),
        Ok(Some(a)) => a,
    };
    let view = match steps.read_wallet() {
        Ok(v) => v,
        Err(e) => {
            let why = format!("the wallet could not be read: {e}");
            log(&vault, &id, &format!("earlier send unsettled, {why}"));
            return Settled::WalletUnread(why);
        }
    };
    let (table, cap_on) = steps.rules();
    match settle_with(&a, &view, &table, cap_on) {
        Settlement::Mined => {
            let txid = mined_txid(&a, &view.mined).unwrap_or(&a.txid).to_string();
            let problems = p.mark_sent(vaults_dir, &a, &txid);
            Settled::Mined {
                txid,
                record_error: if problems.is_empty() {
                    None
                } else {
                    Some(problems.join("; "))
                },
            }
        }
        Settlement::StillPossible => {
            // The last height it can be in a block: its expiry, or the block before the upgrade that
            // ends it when the cap is on and the branch is known.
            let until = match (cap_on, a.branch_id) {
                (true, Some(b)) => table.minable_until(b, a.expiry_height),
                _ => None,
            }
            .filter(|last| *last != u32::MAX)
            .unwrap_or(a.expiry_height);
            Settled::StillPossible { until }
        }
        Settlement::Dead { by_epoch } => {
            if let Err(e) = archive_attempt(vaults_dir, &vault, &id, now_unix()) {
                let why = format!("the dead attempt could not be archived: {e}");
                log(&vault, &id, &why);
                return Settled::ArchiveFailed(why);
            }
            // What the log says is the same whatever state the proposal reads now.
            if by_epoch {
                log(
                    &vault,
                    &id,
                    "earlier attempt overtaken by a network upgrade; archived",
                );
            } else {
                log(&vault, &id, "earlier attempt expired unmined; archived");
            }
            Settled::Archived {
                p,
                by_epoch,
                // The wallet keeps the note reserved while `expiry >= tip + 1` (the target height of
                // its next selection): at the tip itself it is free. (No expiry never reaches here:
                // it is not dead by an upgrade.)
                held_until: (u64::from(a.expiry_height) > view.tip).then_some(a.expiry_height),
            }
        }
    }
}

fn last_promote_path(vaults_dir: &Path, vault: &str) -> PathBuf {
    vaults_dir.join(vault).join("last_promote")
}

/// Promote to `sent` every proposal of this vault whose attempt's transaction is mined, WITHOUT a send
/// request. Called when the vault's proposals or ledger are read: a held proposal can pass its own
/// deadline and read `expired`, the screen then offers no Send, and without this a payment that is on
/// the chain would stay out of the ledger for good. It only promotes: whether an attempt is dead is
/// decided by a Send alone.
///
/// It reads the wallet AS IT STANDS, without syncing: a payment is seen once the wallet has synced
/// past it, which a balance read, a history read or a Send does. `read_mined` is called only when
/// something is held, and at most once per [`SYNC_THROTTLE_SECS`] per vault whether it succeeds or
/// fails, so neither the subprocess nor a log line repeats per request. That is the same DURATION the
/// balance and history reads sync under, with its own stamp (`last_promote`) and the same predicate
/// (`inside_window`). No record is skipped for its age: a payment the wallet only learns of late (a
/// wallet restored from a backup, rescanned) is still recorded, and the window is what bounds the
/// cost of a record that is never mined. Returns how many proposals it promoted.
pub fn promote_mined_attempts(
    vaults_dir: &Path,
    vault: &str,
    read_mined: impl FnOnce() -> Result<Vec<String>, ToolError>,
) -> usize {
    promote_at(vaults_dir, vault, now_unix(), read_mined)
}

fn promote_at(
    vaults_dir: &Path,
    vault: &str,
    now: u64,
    read_mined: impl FnOnce() -> Result<Vec<String>, ToolError>,
) -> usize {
    let held: Vec<Attempt> = held_in(vaults_dir, vault)
        .into_iter()
        .filter_map(|h| match h {
            Held::Record(a) => Some(a),
            // Nothing to promote from a record that cannot be read; it stays held.
            Held::Unreadable(_) | Held::Directory => None,
        })
        .collect();
    if held.is_empty() {
        return 0;
    }
    let path = last_promote_path(vaults_dir, vault);
    let last = std::fs::read_to_string(&path)
        .ok()
        .and_then(|t| t.trim().parse::<u64>().ok());
    // A stamp from the future (a clock that went back) is not a recent read: ignored, so it cannot
    // keep a payment from being recorded until the clock catches up.
    if last.is_some_and(|l| inside_window(l, now, SYNC_THROTTLE_SECS)) {
        return 0;
    }
    let _ = std::fs::write(&path, now.to_string());

    let mined = match read_mined() {
        Ok(m) => m,
        Err(e) => {
            log(
                vault,
                "-",
                &format!("could not read the wallet to settle sends: {e}"),
            );
            return 0;
        }
    };
    promote_from(vaults_dir, &mined, held, |id| {
        load_proposal(vaults_dir, vault, id, now)
    })
}

/// The decider "held and mined -> sent" for a payment found on the chain, for the hosted coordinator
/// and the local bridge alike (a send that finds its own earlier attempt mined settles it through
/// [`settle_attempt`]): each held attempt whose transaction is in `mined` has its proposal (`find`,
/// by the attempt's exact proposal id) recorded as made, whatever state it reads now, unless it
/// already reads `sent`. Which proposals `find` offers is the caller's rule: the hosted coordinator
/// offers every proposal of the vault (its states are `pending`, `ready`, `refused`, `expired` and
/// `sent`, and a payment that went out is sent whatever the vote reads now), the local bridge only
/// those that read ready, superseded or expired. `find` returns the target by
/// value and each one is consumed before the next is asked for, so a caller that holds a store
/// behind a cell never has two borrows at once. Returns how many it recorded.
pub(crate) fn promote_from<P: SendTarget>(
    vaults_dir: &Path,
    mined: &[String],
    held: Vec<Attempt>,
    mut find: impl FnMut(&str) -> Option<P>,
) -> usize {
    let mut promoted = 0;
    for a in held {
        let Some(txid) = mined_txid(&a, mined).map(str::to_string) else {
            continue;
        };
        let Some(p) = find(&a.proposal_id) else {
            continue;
        };
        if p.state() == "sent" {
            continue;
        }
        if p.mark_sent(vaults_dir, &a, &txid).is_empty() {
            promoted += 1;
        }
    }
    promoted
}

/// One held payment, for the boot log.
#[derive(Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct HeldPayment {
    /// The vault's 8-character prefix.
    pub vault: String,
    /// The proposal id (for an unreadable record, the file's name).
    pub proposal: String,
    /// The record cannot be read: it refuses every Send for the proposal and nothing clears it.
    pub unreadable: bool,
}

/// Held payments across every vault, for the boot log. Reads files only.
pub fn unsettled_attempts(vaults_dir: &Path) -> Vec<HeldPayment> {
    let now = now_unix();
    unsettled_attempts_with(vaults_dir, |vault, n| {
        hosted_sent(vaults_dir, vault, n.as_str(), now)
    })
}

/// [`unsettled_attempts`] with the proposal's state read by the caller: `sent` is asked with the
/// vault's directory name and how the record names its payment ([`Named`]).
pub fn unsettled_attempts_with(
    vaults_dir: &Path,
    sent: impl Fn(&str, Named<'_>) -> bool,
) -> Vec<HeldPayment> {
    let vaults = match std::fs::read_dir(vaults_dir) {
        Ok(v) => v,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Vec::new(),
        // The vaults cannot be listed, so none can be said to hold nothing.
        Err(e) => {
            log(
                "-",
                "-",
                &format!("the vaults directory cannot be read: {e}"),
            );
            return vec![HeldPayment {
                vault: "(all)".into(),
                proposal: "(the vaults directory cannot be read)".into(),
                unreadable: true,
            }];
        }
    };
    unsettled_from_entries(
        vaults_dir,
        vaults.map(|v| v.map(|e| (e.file_name().to_string_lossy().into_owned(), e.path()))),
        sent,
    )
}

/// [`unsettled_attempts_with`] over the entries of the vaults directory as read: `(name, path)`, or
/// the error that stopped one. An entry that cannot be read may have been a vault, so it is counted
/// and the walk goes on; it never drops out of the list.
fn unsettled_from_entries(
    vaults_dir: &Path,
    entries: impl Iterator<Item = std::io::Result<(String, PathBuf)>>,
    sent: impl Fn(&str, Named<'_>) -> bool,
) -> Vec<HeldPayment> {
    let mut out = Vec::new();
    for v in entries {
        let (name, path) = match v {
            Ok(v) => v,
            Err(e) => {
                log("-", "-", &format!("a vault entry cannot be listed: {e}"));
                out.push(HeldPayment {
                    vault: "(all)".into(),
                    proposal: "(a vault directory cannot be read)".into(),
                    unreadable: true,
                });
                continue;
            }
        };
        // `metadata` follows a link, so a vault directory that is one is still walked; an entry that
        // cannot be looked at may have been a vault, so it is counted, not skipped. A stray file among
        // the vaults is not a vault.
        match std::fs::metadata(&path) {
            Ok(m) if m.is_dir() => {}
            Ok(_) => continue,
            Err(e) => {
                log(
                    &name,
                    "-",
                    &format!("the vault entry cannot be looked at: {e}"),
                );
                out.push(HeldPayment {
                    vault: short_id(&name).to_string(),
                    proposal: "(the vault directory cannot be read)".into(),
                    unreadable: true,
                });
                continue;
            }
        }
        let vault = name;
        for h in held_in_with(vaults_dir, &vault, |n| sent(&vault, n)) {
            let (proposal, unreadable) = match h {
                Held::Record(a) => (a.proposal_id, false),
                Held::Unreadable(stem) => (stem, true),
                Held::Directory => ("(the record directory cannot be read)".into(), true),
            };
            out.push(HeldPayment {
                vault: short_id(&vault).to_string(),
                proposal,
                unreadable,
            });
        }
    }
    out.sort();
    out
}

/// The live steps: the real engine, the real relay, the real wallet. `plan` is `None` when the
/// proposal's lines did not validate; the caller's gate refuses first, and `prepare` refuses too.
pub struct LiveSend<'a> {
    pub sc: &'a SendConfig,
    pub plan: Option<&'a SpendPlan>,
    pub relay_base: &'a str,
    pub room: &'a str,
    /// Who the request is sealed to, or why it may not go out at all
    /// ([`crate::helper::request_recipients`]). Held as that answer, so that an unsealed send nobody
    /// signed cannot be turned into "an empty list" on the way here.
    pub recipients: &'a Result<Vec<String>, crate::helper::UnsealedRefused>,
    pub max_polls: u32,
    pub vault_id: &'a str,
    pub vaults_dir: &'a Path,
    /// The clock the sync window reads, the same one the coordinator's reads use
    /// ([`crate::helper::HelperConfig::clock`]).
    pub clock: fn() -> u64,
}

impl SendSteps for LiveSend<'_> {
    fn prepare(&self) -> Result<SignedSend, ToolError> {
        let plan = self
            .plan
            .ok_or_else(|| ToolError::parse("send", "the proposal has no valid plan"))?;
        let device_pubs = self.recipients.as_ref().map_err(|_| {
            ToolError::parse(
                "send",
                "this send would be published unsealed and no seat signed it",
            )
        })?;
        // The tip for the build hold and the fee guard comes from the one forced sync of the wallet
        // (#637), read once per send.
        let tip = || self.settle_wallet().map(|v| v.tip);
        net_prepare_send(
            self.sc,
            plan,
            self.relay_base,
            self.room,
            device_pubs,
            self.max_polls,
            Duration::from_secs(crate::epoch::CEREMONY_POLL_SECS as u64),
            &tip,
        )
    }
    fn broadcast(&self, signed: &SignedSend) -> Result<String, ToolError> {
        broadcast_signed(self.sc, signed)
    }
    fn clock_unix(&self) -> i64 {
        i64::try_from((self.clock)()).unwrap_or(i64::MAX)
    }
    fn settle_wallet(&self) -> Result<WalletView, ToolError> {
        crate::helper::settle_wallet(
            &self.sc.devtool,
            &self.sc.wallet_dir,
            &self.sc.lightwalletd,
            self.vaults_dir,
            self.vault_id,
            self.clock,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    const TXID: &str = "11111111111111111111111111111111111111111111111111111111111111aa";
    const TXID2: &str = "22222222222222222222222222222222222222222222222222222222222222bb";
    const VAULT: &str = "0123456789abcdef";

    fn vaults() -> PathBuf {
        use std::sync::atomic::{AtomicU64, Ordering};
        static N: AtomicU64 = AtomicU64::new(0);
        let d = std::env::temp_dir().join(format!(
            "konclave-send-record-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join(VAULT)).unwrap();
        d
    }

    fn proposal(state: &str) -> HelperProposal {
        HelperProposal {
            id: "p1".into(),
            vault_id: VAULT.into(),
            kind: "payment".into(),
            to: "utest1x".into(),
            amount_zat: 1000,
            memo: None,
            title: None,
            lines: vec![],
            proposer: "alice".into(),
            state: state.into(),
            approvals: vec!["alice".into(), "bob".into()],
            refusals: vec![],
            votes: vec![],
            threshold: 2,
            total: 3,
            created_at_unix: 1_000,
            expiry_unix: 0,
            txid: None,
        }
    }

    fn attempt(txid: &str, expiry: u32) -> Attempt {
        Attempt {
            version: record_version(),
            proposal_id: "p1".into(),
            vault_id: VAULT.into(),
            txid: txid.into(),
            reported_txid: None,
            sighash: "ab".repeat(32),
            signatures: vec!["cd".repeat(64)],
            expiry_height: expiry,
            branch_id: Some(konclave_seal::epochs::NU6_3),
            recorded_at_unix: 1_000,
        }
    }

    fn view(tip: u64, mined: &[&str]) -> WalletView {
        WalletView {
            tip,
            mined: mined.iter().map(|s| s.to_string()).collect(),
            scanned: None,
        }
    }

    /// Stand-in engine. Records which steps ran, so a refusal can be shown to have run NONE of them,
    /// and whether the record existed at the moment the transaction was handed to the broadcast.
    struct Fake {
        txid: &'static str,
        /// What the broadcast tool prints. `None`: the derived txid, as it does today.
        reported: Option<&'static str>,
        expiry: u32,
        broadcast_fails: bool,
        prepare_fails: bool,
        /// A record another attempt writes while this one is being prepared.
        rival: Option<Attempt>,
        /// The records' directory is replaced by a file after the volume was probed and before the
        /// record is written: the write fails for a reason the probe could not see.
        sabotage_records: bool,
        /// The clock reads this once the devices have signed: signing took that long.
        now_after_prepare: Option<i64>,
        view: Result<WalletView, ()>,
        /// The table and cap switch `settle` reads; `None` = the live ones.
        rules: Option<(Table, bool)>,
        now: Cell<i64>,
        dir: RefCell<Option<PathBuf>>,
        calls: RefCell<Vec<&'static str>>,
    }

    impl Fake {
        fn new() -> Self {
            Fake {
                txid: TXID,
                reported: None,
                expiry: 5_000,
                broadcast_fails: false,
                prepare_fails: false,
                rival: None,
                sabotage_records: false,
                now_after_prepare: None,
                view: Ok(view(4_000, &[])),
                rules: None,
                now: Cell::new(2_000),
                dir: RefCell::new(None),
                calls: RefCell::new(vec![]),
            }
        }
        fn ran(&self, step: &'static str) -> bool {
            self.calls.borrow().contains(&step)
        }
    }

    impl SendSteps for Fake {
        fn prepare(&self) -> Result<SignedSend, ToolError> {
            self.calls.borrow_mut().push("prepare");
            if self.prepare_fails {
                return Err(ToolError::parse("ceremony", "a device refused"));
            }
            if let (Some(r), Some(dir)) = (&self.rival, self.dir.borrow().as_ref()) {
                record_attempt(dir, r).unwrap();
            }
            if let (true, Some(dir)) = (self.sabotage_records, self.dir.borrow().as_ref()) {
                let at = attempts_dir(dir, VAULT);
                std::fs::remove_dir_all(&at).unwrap();
                std::fs::write(&at, b"not a directory").unwrap();
            }
            if let Some(t) = self.now_after_prepare {
                self.now.set(t);
            }
            Ok(SignedSend::for_test(self.txid, self.expiry))
        }
        fn broadcast(&self, signed: &SignedSend) -> Result<String, ToolError> {
            self.calls.borrow_mut().push("broadcast");
            let had_record = self
                .dir
                .borrow()
                .as_ref()
                .is_some_and(|d| matches!(load_attempt(d, VAULT, "p1"), Ok(Some(_))));
            self.calls.borrow_mut().push(if had_record {
                "broadcast_with_record"
            } else {
                "broadcast_without_record"
            });
            if self.broadcast_fails {
                Err(ToolError::parse("broadcast", "connection reset"))
            } else {
                Ok(self.reported.unwrap_or(signed.txid()).to_string())
            }
        }
        fn settle_wallet(&self) -> Result<WalletView, ToolError> {
            self.calls.borrow_mut().push("settle_wallet");
            self.view
                .clone()
                .map_err(|_| ToolError::parse("wallet", "sync failed"))
        }
        fn epoch_rules(&self) -> (Table, bool) {
            self.rules.unwrap_or((MAINNET, crate::epoch::cap_is_on()))
        }
        fn clock_unix(&self) -> i64 {
            self.now.get()
        }
    }

    fn go(dir: &Path, p: HelperProposal, f: &Fake) -> SendResult<()> {
        f.dir.replace(Some(dir.to_path_buf()));
        send_with(dir, p, f, |_| Ok::<(), ()>(()))
    }

    fn load(dir: &Path) -> HelperProposal {
        crate::helper::load_proposal(dir, VAULT, "p1", 2_000).expect("the proposal is saved")
    }

    /// Make the proposals directory a FILE, so every `save_proposal` fails even for root.
    fn break_proposal_writes(dir: &Path) {
        let _ = std::fs::remove_dir_all(dir.join(VAULT).join("proposals"));
        std::fs::write(dir.join(VAULT).join("proposals"), b"not a directory").unwrap();
    }

    // ---- the order: the record first -------------------------------------------------------

    #[test]
    fn the_record_exists_at_the_moment_of_the_broadcast() {
        // Not only "a record exists afterwards": at the instant the transaction is handed to the
        // broadcast, the record is already on disk. Holds on every platform.
        let dir = vaults();
        let f = Fake::new();
        let _ = go(&dir, proposal("ready"), &f);
        assert!(f.ran("broadcast_with_record"), "{:?}", f.calls.borrow());
        assert!(!f.ran("broadcast_without_record"));
    }

    #[test]
    fn a_send_whose_final_save_fails_still_leaves_a_record_with_the_txid() {
        let dir = vaults();
        break_proposal_writes(&dir);
        let f = Fake::new();
        let r = go(&dir, proposal("ready"), &f);
        match r {
            SendResult::Sent {
                txid, record_error, ..
            } => {
                assert_eq!(txid, TXID);
                assert!(
                    record_error.is_some(),
                    "a failed save must be reported, not dropped"
                );
            }
            other => panic!("expected Sent, got {other:?}"),
        }
        let a = load_attempt(&dir, VAULT, "p1")
            .unwrap()
            .expect("the attempt must be recorded");
        assert_eq!(a.txid, TXID);
        assert_eq!(
            a.expiry_height, 5_000,
            "the expiry comes from the transaction"
        );
    }

    #[test]
    fn a_second_send_after_a_lost_record_is_refused_before_anything_is_built() {
        let dir = vaults();
        break_proposal_writes(&dir);
        let first = Fake::new();
        let _ = go(&dir, proposal("ready"), &first);

        // The save was lost, so the proposal still reads `ready`. The wallet has not mined it yet.
        let second = Fake::new();
        let r = go(&dir, proposal("ready"), &second);
        assert!(matches!(r, SendResult::Unsettled { .. }), "{r:?}");
        assert!(!second.ran("prepare"), "no room, no build");
        assert!(!second.ran("broadcast"), "no second transaction");
    }

    #[cfg(unix)]
    #[test]
    fn a_volume_that_cannot_hold_a_record_refuses_before_any_device_is_asked_to_sign() {
        let dir = vaults();
        // A dangling link in place of `send-attempts`: reading a record finds nothing, and creating
        // the directory fails - the one way "no record yet" and "no record possible" come apart.
        std::os::unix::fs::symlink("/nonexistent/elsewhere", attempts_dir(&dir, VAULT)).unwrap();
        let f = Fake::new();
        let r = go(&dir, proposal("ready"), &f);
        assert!(matches!(r, SendResult::RecordFailed(_)), "{r:?}");
        assert!(
            !f.ran("prepare"),
            "the devices are not asked to sign for nothing"
        );
        assert!(!f.ran("broadcast"));
    }

    #[test]
    fn a_record_that_fails_to_write_after_the_probe_still_stops_the_broadcast() {
        // The probe passed and the write failed anyway (a disk that fills, a directory that changes):
        // the one arm that says "no record, no broadcast" for an I/O error.
        let dir = vaults();
        let mut f = Fake::new();
        f.sabotage_records = true;
        let r = go(&dir, proposal("ready"), &f);
        assert!(matches!(r, SendResult::RecordFailed(_)), "{r:?}");
        assert!(f.ran("prepare"));
        assert!(!f.ran("broadcast"), "no record, no broadcast");
    }

    #[test]
    fn a_rival_that_takes_the_record_during_preparation_is_a_hold_not_a_retry() {
        // Another attempt wrote the record between this one's check and its write. It may have
        // broadcast, so this is "held", never "nothing was sent, try again".
        let dir = vaults();
        let mut f = Fake::new();
        f.rival = Some(attempt(TXID2, 5_000));
        let r = go(&dir, proposal("ready"), &f);
        assert!(matches!(r, SendResult::Unsettled { .. }), "{r:?}");
        assert!(!f.ran("broadcast"));
        assert_eq!(
            load_attempt(&dir, VAULT, "p1").unwrap().unwrap().txid,
            TXID2
        );
    }

    #[test]
    fn a_failed_preparation_leaves_no_record_and_no_broadcast() {
        let dir = vaults();
        let mut f = Fake::new();
        f.prepare_fails = true;
        let r = go(&dir, proposal("ready"), &f);
        assert!(matches!(r, SendResult::PrepareFailed(_)), "{r:?}");
        assert!(!f.ran("broadcast"));
        assert!(load_attempt(&dir, VAULT, "p1").unwrap().is_none());
    }

    /// A payment the book took back (its funds went elsewhere) is not sent: nothing is built, nothing
    /// is recorded, nothing is broadcast.
    #[test]
    fn a_superseded_proposal_is_not_sent() {
        let dir = vaults();
        let f = Fake::new();
        let r = go(&dir, proposal("superseded"), &f);
        assert!(
            matches!(&r, SendResult::NotReady { state } if state == "superseded"),
            "{r:?}"
        );
        assert!(!f.ran("prepare") && !f.ran("broadcast"));
        assert!(load_attempt(&dir, VAULT, "p1").unwrap().is_none());
    }

    // ---- settling against the chain --------------------------------------------------------

    #[test]
    fn an_attempt_found_mined_settles_the_proposal_as_sent() {
        let dir = vaults();
        record_attempt(&dir, &attempt(TXID, 5_000)).unwrap();
        let mut f = Fake::new();
        f.view = Ok(view(4_100, &[TXID]));
        let r = go(&dir, proposal("ready"), &f);
        match r {
            SendResult::AlreadySent { txid, .. } => assert_eq!(txid, TXID),
            other => panic!("expected AlreadySent, got {other:?}"),
        }
        assert!(!f.ran("prepare") && !f.ran("broadcast"));
        let saved = load(&dir);
        assert_eq!(saved.state, "sent");
        assert_eq!(saved.txid.as_deref(), Some(TXID));
        // The trail gets the same record a normal send writes, once.
        let trail = load_ceremonies(&dir, VAULT);
        assert_eq!(trail.len(), 1, "{trail:?}");
        assert_eq!(trail[0].txid.as_deref(), Some(TXID));
        assert!(!trail[0].dry_run);
    }

    #[test]
    fn a_paid_proposal_that_now_reads_expired_is_still_settled_as_sent() {
        // `recompute` turns a `ready` proposal past its deadline into `expired`. The state check must
        // not come before the settling, or a payment that went out never reaches the ledger.
        let dir = vaults();
        record_attempt(&dir, &attempt(TXID, 5_000)).unwrap();
        let mut f = Fake::new();
        f.view = Ok(view(4_100, &[TXID]));
        let r = go(&dir, proposal("expired"), &f);
        assert!(matches!(r, SendResult::AlreadySent { .. }), "{r:?}");
        assert_eq!(load(&dir).state, "sent");
    }

    #[test]
    fn settling_comes_before_the_callers_own_gates() {
        // A payment already made must be recorded even when a gate (funding, capacity, a plan that
        // no longer validates) would refuse a new send.
        let dir = vaults();
        record_attempt(&dir, &attempt(TXID, 5_000)).unwrap();
        let mut f = Fake::new();
        f.view = Ok(view(4_100, &[TXID]));
        f.dir.replace(Some(dir.clone()));
        let asked = Cell::new(false);
        let r = send_with(&dir, proposal("ready"), &f, |_| {
            asked.set(true);
            Err("refused")
        });
        assert!(matches!(r, SendResult::AlreadySent { .. }), "{r:?}");
        assert!(!asked.get(), "the gate is not even asked");
    }

    /// A proposal that carries its expiry, as the bridge's does.
    struct Dated(HelperProposal, Option<i64>);

    impl SendTarget for Dated {
        fn vault_id(&self) -> &str {
            self.0.vault_id()
        }
        fn proposal_id(&self) -> &str {
            self.0.proposal_id()
        }
        fn state(&self) -> String {
            self.0.state()
        }
        fn expiry_unix(&self) -> Option<i64> {
            self.1
        }
        fn mark_sent(self, dir: &Path, a: &Attempt, txid: &str) -> Vec<String> {
            self.0.mark_sent(dir, a, txid)
        }
    }

    fn go_dated(dir: &Path, expiry: Option<i64>, now: i64, f: &Fake) -> SendResult<()> {
        f.dir.replace(Some(dir.to_path_buf()));
        f.now.set(now);
        send_with(dir, Dated(proposal("ready"), expiry), f, |_| {
            Ok::<(), ()>(())
        })
    }

    #[test]
    fn send_refuses_an_expired_proposal_before_anything_is_built() {
        let dir = vaults();
        let f = Fake::new();
        let r = go_dated(&dir, Some(1_000), 2_000, &f);
        assert!(
            matches!(&r, SendResult::NotReady { state } if state == "expired"),
            "{r:?}"
        );
        assert!(!f.ran("prepare") && !f.ran("broadcast"));
        assert!(load_attempt(&dir, VAULT, "p1").unwrap().is_none());
    }

    /// The deadline is read on the clock the send ends with: past it, nothing is recorded, nothing
    /// broadcast.
    #[test]
    fn a_send_reads_the_deadline_on_the_clock_it_ends_with() {
        let dir = vaults();
        let mut f = Fake::new();
        f.now_after_prepare = Some(3_000);
        let r = go_dated(&dir, Some(2_500), 2_000, &f);
        assert!(
            matches!(&r, SendResult::NotReady { state } if state == "expired"),
            "{r:?}"
        );
        assert!(f.ran("prepare") && !f.ran("broadcast"));
        assert!(load_attempt(&dir, VAULT, "p1").unwrap().is_none());
    }

    /// The coordinator's proposal carries its deadline into the send, like the bridge's.
    #[test]
    fn a_coordinator_proposal_carries_its_deadline_into_the_send() {
        let dir = vaults();
        let f = Fake::new();
        let mut p = proposal("ready");
        p.expiry_unix = 1_500;
        let r = go(&dir, p, &f);
        assert!(
            matches!(&r, SendResult::NotReady { state } if state == "expired"),
            "{r:?}"
        );
        assert!(!f.ran("prepare") && !f.ran("broadcast"));

        let mut f = Fake::new();
        f.now_after_prepare = Some(3_000);
        let mut p = proposal("ready");
        p.expiry_unix = 2_500;
        let r = go(&dir, p, &f);
        assert!(
            matches!(&r, SendResult::NotReady { state } if state == "expired"),
            "{r:?}"
        );
        assert!(f.ran("prepare") && !f.ran("broadcast"));
        assert!(load_attempt(&dir, VAULT, "p1").unwrap().is_none());
    }

    /// At its deadline second a payment still stands; one second later it does not. The same
    /// reading as the coordinator's state and the bridge's sweep.
    #[test]
    fn a_payment_at_its_deadline_second_is_still_sent() {
        let dir = vaults();
        let f = Fake::new();
        let r = go_dated(&dir, Some(2_000), 2_000, &f);
        assert!(matches!(r, SendResult::Sent { .. }), "{r:?}");
        let dir = vaults();
        let f = Fake::new();
        let r = go_dated(&dir, Some(2_000), 2_001, &f);
        assert!(
            matches!(&r, SendResult::NotReady { state } if state == "expired"),
            "{r:?}"
        );
        // The same second on the clock the send ends with.
        let dir = vaults();
        let mut f = Fake::new();
        f.now_after_prepare = Some(2_000);
        let r = go_dated(&dir, Some(2_000), 1_000, &f);
        assert!(matches!(r, SendResult::Sent { .. }), "{r:?}");
    }

    #[test]
    fn send_with_a_record_that_settles_mined_answers_already_sent_past_the_expiry() {
        let dir = vaults();
        record_attempt(&dir, &attempt(TXID, 5_000)).unwrap();
        let mut f = Fake::new();
        f.view = Ok(view(4_100, &[TXID]));
        let r = go_dated(&dir, Some(1_000), 2_000, &f);
        assert!(matches!(r, SendResult::AlreadySent { .. }), "{r:?}");
        assert!(!f.ran("prepare"));
    }

    #[test]
    fn send_with_a_record_still_possible_answers_unsettled_past_the_expiry() {
        let dir = vaults();
        record_attempt(&dir, &attempt(TXID, 4_000 + 50_000)).unwrap();
        let mut f = Fake::new();
        f.view = Ok(view(4_100, &[]));
        let r = go_dated(&dir, Some(1_000), 2_000, &f);
        assert!(matches!(r, SendResult::Unsettled { .. }), "{r:?}");
    }

    #[test]
    fn send_after_a_dead_record_is_archived_refuses_an_expired_proposal() {
        let dir = vaults();
        record_attempt(&dir, &attempt(TXID, 1_000)).unwrap();
        let mut f = Fake::new();
        f.view = Ok(view(1_000 + u64::from(REORG_MARGIN) + 1, &[]));
        let r = go_dated(&dir, Some(1_000), 2_000, &f);
        assert!(
            matches!(&r, SendResult::NotReady { state } if state == "expired"),
            "{r:?}"
        );
        assert!(!f.ran("prepare") && !f.ran("broadcast"));
    }

    #[test]
    fn send_before_the_expiry_goes_on_and_the_edge_is_not_past() {
        for (expiry, now) in [(Some(3_000), 2_000), (Some(2_000), 2_000), (None, 2_000)] {
            let dir = vaults();
            let f = Fake::new();
            let r = go_dated(&dir, expiry, now, &f);
            assert!(matches!(r, SendResult::Sent { .. }), "{expiry:?}: {r:?}");
            assert!(f.ran("prepare") && f.ran("broadcast"));
        }
        let dir = vaults();
        let f = Fake::new();
        let r = go_dated(&dir, Some(2_000), 2_001, &f);
        assert!(matches!(r, SendResult::NotReady { .. }), "{r:?}");
    }

    #[test]
    fn the_callers_gate_refuses_before_a_room_is_opened() {
        let dir = vaults();
        let f = Fake::new();
        f.dir.replace(Some(dir.clone()));
        let r = send_with(&dir, proposal("ready"), &f, |_| Err("unfunded"));
        assert!(matches!(r, SendResult::Refused("unfunded")), "{r:?}");
        assert!(!f.ran("prepare") && !f.ran("broadcast"));
        assert!(load_attempt(&dir, VAULT, "p1").unwrap().is_none());
    }

    #[test]
    fn an_attempt_stays_unsettled_while_its_transaction_can_still_be_mined() {
        let dir = vaults();
        // A canonical payment expires tens of thousands of blocks out: an hour later it is not dead.
        record_attempt(&dir, &attempt(TXID, 4_000 + 50_000)).unwrap();
        let mut f = Fake::new();
        f.view = Ok(view(4_100, &[]));
        let r = go(&dir, proposal("ready"), &f);
        assert!(matches!(r, SendResult::Unsettled { .. }), "{r:?}");
        assert!(!f.ran("prepare"));
    }

    #[test]
    fn an_attempt_with_no_expiry_is_never_called_dead() {
        let dir = vaults();
        record_attempt(&dir, &attempt(TXID, 0)).unwrap();
        let mut f = Fake::new();
        f.view = Ok(view(u64::MAX / 2, &[]));
        let r = go(&dir, proposal("ready"), &f);
        assert!(matches!(r, SendResult::Unsettled { .. }), "{r:?}");
    }

    #[test]
    fn a_dead_attempt_is_archived_and_the_send_goes_on() {
        let dir = vaults();
        record_attempt(&dir, &attempt(TXID, 1_000)).unwrap();
        let mut f = Fake::new();
        f.txid = TXID2;
        f.view = Ok(view(1_000 + u64::from(REORG_MARGIN) + 1, &[]));
        let r = go(&dir, proposal("ready"), &f);
        assert!(matches!(r, SendResult::Sent { .. }), "{r:?}");
        // The new attempt owns the name; the old one is kept as a trail.
        assert_eq!(
            load_attempt(&dir, VAULT, "p1").unwrap().unwrap().txid,
            TXID2
        );
        let kept = std::fs::read_dir(attempts_dir(&dir, VAULT))
            .unwrap()
            .flatten()
            .any(|e| e.file_name().to_string_lossy().contains(".expired-"));
        assert!(kept, "the dead attempt is archived, not deleted");
    }

    #[test]
    fn it_is_not_dead_one_block_short_of_the_margin() {
        let dir = vaults();
        record_attempt(&dir, &attempt(TXID, 1_000)).unwrap();
        let mut f = Fake::new();
        f.view = Ok(view(1_000 + u64::from(REORG_MARGIN), &[]));
        assert!(matches!(
            go(&dir, proposal("ready"), &f),
            SendResult::Unsettled { .. }
        ));
    }

    #[test]
    fn the_margin_is_ten_blocks() {
        // The docs and the changelog say ten; a reorg shorter than that cannot bring a transaction
        // back after the vault was told it is gone.
        assert_eq!(REORG_MARGIN, 10);
    }

    #[test]
    fn a_wallet_that_cannot_be_read_never_frees_an_attempt() {
        let dir = vaults();
        record_attempt(&dir, &attempt(TXID, 1_000)).unwrap();
        let mut f = Fake::new();
        f.view = Err(());
        let r = go(&dir, proposal("ready"), &f);
        assert!(matches!(r, SendResult::Unsettled { .. }), "{r:?}");
        assert!(!f.ran("prepare"));
    }

    #[test]
    fn a_record_that_cannot_be_read_refuses_the_send() {
        let dir = vaults();
        std::fs::create_dir_all(attempts_dir(&dir, VAULT)).unwrap();
        std::fs::write(attempt_path(&dir, VAULT, "p1"), b"{ half a record").unwrap();
        let f = Fake::new();
        let r = go(&dir, proposal("ready"), &f);
        assert!(matches!(r, SendResult::Unsettled { .. }), "{r:?}");
        assert!(!f.ran("prepare"));
    }

    #[test]
    fn a_place_for_records_that_cannot_be_read_refuses_before_anything_is_built() {
        let dir = vaults();
        // `send-attempts` is a file: whether a record exists is unknowable, which is not "none".
        std::fs::write(attempts_dir(&dir, VAULT), b"not a directory").unwrap();
        let f = Fake::new();
        let r = go(&dir, proposal("ready"), &f);
        assert!(matches!(r, SendResult::Unsettled { .. }), "{r:?}");
        assert!(!f.ran("prepare") && !f.ran("broadcast"));
    }

    /// A broadcast, whether it succeeds or errors, leaves its record on disk with the signatures.
    #[test]
    fn a_broadcast_leaves_its_record_whether_it_succeeds_or_errors() {
        for (broadcast_fails, name) in [(false, "sent"), (true, "broadcast failed")] {
            let dir = vaults();
            let mut f = Fake::new();
            f.broadcast_fails = broadcast_fails;
            let r = go(&dir, proposal("ready"), &f);
            assert!(
                matches!(
                    r,
                    SendResult::Sent { .. } | SendResult::BroadcastFailed { .. }
                ),
                "{name}: {r:?}"
            );
            let kept = load_attempt(&dir, VAULT, "p1").unwrap();
            assert!(
                kept.is_some_and(|a| !a.signatures.is_empty()),
                "{name}: a record exists with the signatures"
            );
        }
    }

    /// Only a request that says it wants the send itself gets to the send.
    #[test]
    fn only_a_request_for_the_send_itself_is_a_request_to_send() {
        assert!(Broadcast::asked(Some(false)).is_some());
        assert!(Broadcast::asked(Some(true)).is_none());
        assert!(Broadcast::asked(None).is_none());
    }

    /// The number of polls a live send makes is the one it was built with: nothing in `prepare`
    /// substitutes its own. (The wait itself needs a relay; this is the seam a test can reach.)
    #[test]
    fn a_live_send_polls_as_often_as_it_was_built_to() {
        let src = include_str!("send_record.rs");
        let from_self = concat!("self.max_", "polls,");
        assert_eq!(
            src.matches(from_self).count(),
            1,
            "`LiveSend::prepare` must pass its own poll count to the relay wait, once"
        );
        // And the unit of a poll is the one the hold of the network upgrade counts in, not a second
        // literal that could drift from it.
        let unit = concat!(
            "Duration::from_secs(crate::epoch::CEREMONY_POLL",
            "_SECS as u64)"
        );
        assert_eq!(
            src.matches(unit).count(),
            1,
            "the poll delay must be the epoch's unit"
        );
    }

    #[test]
    fn a_broadcast_error_keeps_the_attempt_and_holds_the_next_send() {
        let dir = vaults();
        let mut f = Fake::new();
        f.broadcast_fails = true;
        let r = go(&dir, proposal("ready"), &f);
        assert!(matches!(r, SendResult::BroadcastFailed { .. }), "{r:?}");
        assert!(load_attempt(&dir, VAULT, "p1").unwrap().is_some());

        let again = Fake::new();
        assert!(matches!(
            go(&dir, proposal("ready"), &again),
            SendResult::Unsettled { .. }
        ));
        assert!(!again.ran("broadcast"));
    }

    #[test]
    fn a_normal_send_writes_the_ceremony_trail_and_marks_the_proposal_sent() {
        let dir = vaults();
        let f = Fake::new();
        let r = go(&dir, proposal("ready"), &f);
        assert!(
            matches!(
                r,
                SendResult::Sent {
                    record_error: None,
                    ..
                }
            ),
            "{r:?}"
        );
        let saved = load(&dir);
        assert_eq!(
            (saved.state.as_str(), saved.txid.as_deref()),
            ("sent", Some(TXID))
        );
        let trail = load_ceremonies(&dir, VAULT);
        assert_eq!(trail.len(), 1, "{trail:?}");
        assert_eq!(trail[0].txid.as_deref(), Some(TXID));
        assert!(!trail[0].dry_run);
        assert_eq!(trail[0].signatures.len(), 1);
    }

    // ---- the two derivations of a txid ----------------------------------------------------

    #[test]
    fn a_tool_that_reports_another_txid_is_recorded_and_the_transaction_found_under_either() {
        let dir = vaults();
        let mut f = Fake::new();
        f.reported = Some(TXID2);
        let r = go(&dir, proposal("ready"), &f);
        // What the tool reports is what the chain shows: that is what the member is told and what
        // the proposal carries.
        match r {
            SendResult::Sent { txid, .. } => assert_eq!(txid, TXID2),
            other => panic!("expected Sent, got {other:?}"),
        }
        assert_eq!(load(&dir).txid.as_deref(), Some(TXID2));
        // Both are on the record, so a wallet that lists either settles it as mined.
        let a = load_attempt(&dir, VAULT, "p1").unwrap().unwrap();
        assert_eq!(
            (a.txid.as_str(), a.reported_txid.as_deref()),
            (TXID, Some(TXID2))
        );
        assert_eq!(settle(&a, &view(4_000, &[TXID2])), Settlement::Mined);
        assert_eq!(settle(&a, &view(4_000, &[TXID])), Settlement::Mined);
        // And it is not left to be called dead while it sits on the chain under the other name.
        assert_eq!(
            settle(&a, &view(9_999, &[])),
            Settlement::Dead { by_epoch: false }
        );
    }

    #[test]
    fn txids_match_without_regard_to_case() {
        let a = attempt(TXID, 5_000);
        let upper = TXID.to_uppercase();
        assert_eq!(
            settle(&a, &view(4_000, &[upper.as_str()])),
            Settlement::Mined
        );
    }

    #[test]
    fn an_older_record_without_the_newer_fields_still_reads() {
        // A hold with no way out is what an unreadable record is: fields added later must default.
        let dir = vaults();
        std::fs::create_dir_all(attempts_dir(&dir, VAULT)).unwrap();
        let old = format!(
            r#"{{"proposal_id":"p1","vault_id":"{VAULT}","txid":"{TXID}","sighash":"{}","signatures":[],"expiry_height":5000,"recorded_at_unix":1}}"#,
            "ab".repeat(32)
        );
        std::fs::write(attempt_path(&dir, VAULT, "p1"), old).unwrap();
        let a = load_attempt(&dir, VAULT, "p1").unwrap().unwrap();
        assert_eq!((a.version, a.reported_txid), (1, None));
    }

    #[test]
    fn a_record_with_a_txid_that_is_not_one_refuses_the_send() {
        // Readable JSON is not a readable record: without this check a corrupted or edited record
        // stops holding, and after its expiry the send starts again.
        let dir = vaults();
        std::fs::create_dir_all(attempts_dir(&dir, VAULT)).unwrap();
        let mut a = attempt("zz", 5_000);
        std::fs::write(
            attempt_path(&dir, VAULT, "p1"),
            serde_json::to_vec(&a).unwrap(),
        )
        .unwrap();
        assert!(load_attempt(&dir, VAULT, "p1").is_err());
        let f = Fake::new();
        assert!(matches!(
            go(&dir, proposal("ready"), &f),
            SendResult::Unsettled { .. }
        ));
        assert!(!f.ran("prepare"));

        // The same for the id the tool reported.
        a.txid = TXID.into();
        a.reported_txid = Some("not-a-txid".into());
        std::fs::write(
            attempt_path(&dir, VAULT, "p1"),
            serde_json::to_vec(&a).unwrap(),
        )
        .unwrap();
        assert!(load_attempt(&dir, VAULT, "p1").is_err());
    }

    #[test]
    fn a_payment_found_mined_under_the_reported_id_is_settled_under_that_id() {
        // The wallet lists what the tool reported, not what was derived: the proposal and the trail
        // must carry the id that is on the chain.
        let dir = vaults();
        let mut a = attempt(TXID, 5_000);
        a.reported_txid = Some(TXID2.into());
        record_attempt(&dir, &a).unwrap();
        let mut f = Fake::new();
        f.view = Ok(view(4_100, &[TXID2]));
        match go(&dir, proposal("ready"), &f) {
            SendResult::AlreadySent { txid, .. } => assert_eq!(txid, TXID2),
            other => panic!("expected AlreadySent, got {other:?}"),
        }
        assert_eq!(load(&dir).txid.as_deref(), Some(TXID2));
        assert_eq!(load_ceremonies(&dir, VAULT)[0].txid.as_deref(), Some(TXID2));
    }

    #[test]
    fn a_tool_that_prints_the_same_id_in_another_case_is_not_a_divergence() {
        let dir = vaults();
        let mut f = Fake::new();
        f.reported = Some("11111111111111111111111111111111111111111111111111111111111111AA");
        let _ = go(&dir, proposal("ready"), &f);
        let a = load_attempt(&dir, VAULT, "p1").unwrap().unwrap();
        assert_eq!(a.reported_txid, None, "{a:?}");
        assert_eq!(load(&dir).txid.as_deref(), Some(TXID));
    }

    #[test]
    fn a_trail_entry_that_is_already_there_is_not_written_twice() {
        // A promotion that failed after its trail entry was written is retried: it must not add a
        // second entry for the same transaction (in either spelling).
        let dir = vaults();
        let mut p = proposal("ready");
        p.expiry_unix = 1_500;
        save_proposal(&dir, &p).unwrap();
        record_attempt(&dir, &attempt(TXID, 0)).unwrap();
        append_ceremony(
            &dir,
            &CeremonyRecord {
                vault_id: VAULT.into(),
                sighash: "ab".repeat(32),
                signatures: vec![],
                txid: Some(TXID.to_uppercase()),
                dry_run: false,
                created_at_unix: 1,
            },
        )
        .unwrap();
        assert_eq!(promote_at(&dir, VAULT, 2_000, || Ok(vec![TXID.into()])), 1);
        assert_eq!(load_ceremonies(&dir, VAULT).len(), 1);
        assert_eq!(load(&dir).state, "sent");
    }

    #[test]
    fn a_failed_read_of_the_wallet_still_writes_the_stamp() {
        // The stamp goes down BEFORE the read, so a wallet that fails is not asked again for a window.
        let dir = vaults();
        save_proposal(&dir, &proposal("ready")).unwrap();
        record_attempt(&dir, &attempt(TXID, 5_000)).unwrap();
        promote_at(&dir, VAULT, 3_000, || {
            Err::<Vec<String>, ToolError>(ToolError::parse("wallet", "down"))
        });
        let stamp = std::fs::read_to_string(last_promote_path(&dir, VAULT)).unwrap();
        assert_eq!(stamp.trim(), "3000");
    }

    #[test]
    fn the_boot_list_reads_the_callers_state_and_names_only_a_held_attempt() {
        let dir = vaults();
        let mut done = attempt(TXID2, 0);
        done.proposal_id = "p2".into();
        record_attempt(&dir, &attempt(TXID, 0)).unwrap();
        record_attempt(&dir, &done).unwrap();
        let held = unsettled_attempts_with(&dir, |vault, n| {
            assert_eq!(vault, VAULT);
            n == Named::Id("p2")
        });
        assert_eq!(held.len(), 1, "{held:?}");
        assert_eq!(held[0].proposal, "p1");
    }

    #[test]
    fn promote_from_records_a_mined_attempt_once_and_skips_one_already_sent() {
        let dir = vaults();
        record_attempt(&dir, &attempt(TXID, 0)).unwrap();
        save_proposal(&dir, &proposal("ready")).unwrap();
        let held = |dir: &Path| {
            held_in(dir, VAULT)
                .into_iter()
                .filter_map(|h| match h {
                    Held::Record(a) => Some(a),
                    Held::Unreadable(_) | Held::Directory => None,
                })
                .collect::<Vec<_>>()
        };
        let find = |id: &str| load_proposal(&dir, VAULT, id, 2_000);
        let mined = vec![TXID.to_uppercase()];
        assert_eq!(promote_from(&dir, &mined, held(&dir), find), 1);
        assert_eq!(load(&dir).state, "sent");
        // Handed the attempt again, the proposal already reads sent: nothing is written twice.
        let a = attempt(TXID, 0);
        assert_eq!(promote_from(&dir, &mined, vec![a], find), 0);
        // Not mined: nothing. Put back to ready, so the held list is not empty and the call has
        // something to decline.
        save_proposal(&dir, &proposal("ready")).unwrap();
        assert_eq!(held(&dir).len(), 1);
        assert_eq!(promote_from(&dir, &[], held(&dir), find), 0);
        assert_eq!(load(&dir).state, "ready");
        // Whatever the state it reads (the caller's `find` decides which proposals it offers), a mined
        // attempt is recorded once, and a proposal that already reads sent is left alone.
        struct Stub(&'static str, std::cell::Cell<u32>);
        impl SendTarget for &Stub {
            fn vault_id(&self) -> &str {
                VAULT
            }
            fn proposal_id(&self) -> &str {
                "p1"
            }
            fn state(&self) -> String {
                self.0.into()
            }
            fn mark_sent(self, _: &Path, _: &Attempt, _: &str) -> Vec<String> {
                self.1.set(self.1.get() + 1);
                Vec::new()
            }
        }
        for (state, promoted) in [
            ("sent", 0),
            ("pending", 1),
            ("refused", 1),
            ("rejected", 1),
            ("ready", 1),
            ("superseded", 1),
            ("expired", 1),
        ] {
            let stub = Stub(state, std::cell::Cell::new(0));
            let n = promote_from(&dir, &mined, vec![attempt(TXID, 0)], |_| Some(&stub));
            assert_eq!((n, stub.1.get()), (promoted, promoted as u32), "{state}");
        }
    }

    #[test]
    fn a_mined_payment_is_recorded_sent_whatever_the_vote_reads_now() {
        // The send went out while the proposal read ready; a later vote moved the reading to
        // pending (one approval left) or refused. The payment is on the chain: it is sent.
        for (approvals, refusals, reads) in [
            (vec!["alice"], vec![], "pending"),
            (vec!["alice"], vec!["bob", "carol"], "refused"),
        ] {
            let dir = vaults();
            let mut p = proposal("ready");
            p.approvals = approvals.iter().map(|s| s.to_string()).collect();
            p.refusals = refusals.iter().map(|s| s.to_string()).collect();
            save_proposal(&dir, &p).unwrap();
            record_attempt(&dir, &attempt(TXID, 0)).unwrap();
            assert_eq!(load(&dir).state, reads);
            assert_eq!(
                promote_at(&dir, VAULT, 2_000, || Ok(vec![TXID.into()])),
                1,
                "{reads}"
            );
            let after = load(&dir);
            assert_eq!(after.state, "sent", "{reads}");
            assert_eq!(after.txid.as_deref(), Some(TXID));
        }
    }

    #[test]
    fn the_archive_of_a_dead_attempt_is_not_a_held_payment() {
        let dir = vaults();
        save_proposal(&dir, &proposal("ready")).unwrap();
        record_attempt(&dir, &attempt(TXID, 1_000)).unwrap();
        archive_attempt(&dir, VAULT, "p1", 5).unwrap();
        // Only the trail is left in `send-attempts/`: nothing is held, at boot or on a read.
        assert!(unsettled_attempts(&dir).is_empty());
        let asked = Cell::new(false);
        promote_at(&dir, VAULT, 2_000, || {
            asked.set(true);
            Ok(vec![])
        });
        assert!(!asked.get());
    }

    // ---- a record directory that cannot be read fails closed ------------------------------

    /// Whether this process bypasses file modes (root does): a test that needs a directory it cannot
    /// read then has nothing to prove, and says so.
    #[cfg(unix)]
    fn modes_are_bypassed() -> bool {
        // SAFETY: geteuid has no preconditions and no side effects.
        let root = unsafe { libc::geteuid() } == 0;
        if root {
            eprintln!("SKIPPED: running as root, which reads a directory of mode 000");
        }
        root
    }

    /// Take away every right on `path`, and give them back when dropped (so the temp tree can go).
    #[cfg(unix)]
    struct Locked(PathBuf);
    #[cfg(unix)]
    impl Locked {
        fn new(path: PathBuf) -> Self {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o000)).unwrap();
            Locked(path)
        }
    }
    #[cfg(unix)]
    impl Drop for Locked {
        fn drop(&mut self) {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o700));
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_record_directory_that_cannot_be_read_holds_every_payment_of_the_vault() {
        if modes_are_bypassed() {
            return;
        }
        let dir = vaults();
        record_attempt(&dir, &attempt(TXID, 5_000)).unwrap();
        let _locked = Locked::new(attempts_dir(&dir, VAULT));
        // Send refuses here (load_attempt answers Err for anything but NotFound); the reader that
        // decides "held" must say the same, not "nothing held".
        assert!(load_attempt(&dir, VAULT, "p1").is_err());
        let held = held_in_with(&dir, VAULT, |_| false);
        assert_eq!(held.len(), 1, "the unreadable directory is a hold");
        assert!(matches!(held[0], Held::Directory));
    }

    #[cfg(unix)]
    #[test]
    fn a_vault_directory_that_cannot_be_read_is_not_taken_as_having_nothing_held() {
        if modes_are_bypassed() {
            return;
        }
        let dir = vaults();
        record_attempt(&dir, &attempt(TXID, 5_000)).unwrap();
        let _locked = Locked::new(dir.join(VAULT));
        let held = unsettled_attempts_with(&dir, |_, _| false);
        assert_eq!(held.len(), 1, "{held:?}");
        assert!(held[0].unreadable);
        assert_eq!(held[0].vault, short_id(VAULT));
    }

    #[cfg(unix)]
    #[test]
    fn a_vaults_directory_that_cannot_be_read_is_reported_not_empty() {
        if modes_are_bypassed() {
            return;
        }
        let dir = vaults();
        let _locked = Locked::new(dir.clone());
        let held = unsettled_attempts_with(&dir, |_, _| false);
        assert_eq!(held.len(), 1, "{held:?}");
        assert!(held[0].unreadable);
    }

    #[test]
    fn an_entry_of_the_vaults_directory_that_cannot_be_read_is_counted_and_the_walk_goes_on() {
        let dir = vaults();
        record_attempt(&dir, &attempt(TXID, 5_000)).unwrap();
        let entries = vec![
            Err(std::io::Error::other("EIO")),
            Ok((VAULT.to_string(), dir.join(VAULT))),
        ];
        let held = unsettled_from_entries(&dir, entries.into_iter(), |_, _| false);
        assert_eq!(held.len(), 2, "{held:?}");
        assert!(
            held.iter().any(|h| h.vault == "(all)" && h.unreadable),
            "the entry that could not be read is reported: {held:?}"
        );
        assert!(
            held.iter()
                .any(|h| h.vault == short_id(VAULT) && !h.unreadable),
            "the vaults that could be read are still walked: {held:?}"
        );
        // Pair: without the failed entry nothing is reported as unreadable.
        let held = unsettled_from_entries(
            &dir,
            vec![Ok((VAULT.to_string(), dir.join(VAULT)))].into_iter(),
            |_, _| false,
        );
        assert!(held.iter().all(|h| !h.unreadable), "{held:?}");
    }

    #[test]
    fn an_entry_of_the_record_directory_that_cannot_be_read_holds_the_vault() {
        let dir = vaults();
        record_attempt(&dir, &attempt(TXID, 5_000)).unwrap();
        let ok = (
            format!("{}.json", proposal_file_stem("p1")),
            attempt_path(&dir, VAULT, "p1"),
        );
        let entries = vec![Ok(ok), Err(std::io::Error::other("EIO"))];
        let held = held_from_entries(VAULT, entries.into_iter(), |_| false);
        assert_eq!(held.len(), 1, "{held:?}");
        assert!(matches!(held[0], Held::Directory), "{held:?}");
        // Pair: the same entries without the failed one are just the one record.
        let ok = (
            format!("{}.json", proposal_file_stem("p1")),
            attempt_path(&dir, VAULT, "p1"),
        );
        let held = held_from_entries(VAULT, vec![Ok(ok)].into_iter(), |_| false);
        assert!(matches!(held[0], Held::Record(_)), "{held:?}");
    }

    #[cfg(unix)]
    #[test]
    fn a_vault_directory_that_is_a_link_is_walked_and_a_stray_file_is_not_a_vault() {
        let dir = vaults();
        record_attempt(&dir, &attempt(TXID, 5_000)).unwrap();
        std::fs::write(dir.join("stray.txt"), "x").unwrap();
        assert_eq!(unsettled_attempts_with(&dir, |_, _| false).len(), 1);
        let real = dir.parent().unwrap().join(format!("linked-{VAULT}"));
        let _ = std::fs::remove_dir_all(&real);
        std::fs::rename(dir.join(VAULT), &real).unwrap();
        std::os::unix::fs::symlink(&real, dir.join(VAULT)).unwrap();
        let held = unsettled_attempts_with(&dir, |_, _| false);
        let _ = std::fs::remove_dir_all(&real);
        assert_eq!(held.len(), 1, "a vault that is a link is walked: {held:?}");
        assert!(!held[0].unreadable);
    }

    #[cfg(unix)]
    #[test]
    fn an_entry_among_the_vaults_that_cannot_be_looked_at_is_counted_not_skipped() {
        let dir = vaults();
        // A link to nothing: it may have been a vault, and cannot be told otherwise.
        std::os::unix::fs::symlink(dir.join("gone"), dir.join("dangling")).unwrap();
        let held = unsettled_attempts_with(&dir, |_, _| false);
        assert_eq!(held.len(), 1, "{held:?}");
        assert!(held[0].unreadable);
    }

    #[test]
    fn no_record_directory_at_all_holds_nothing() {
        let dir = vaults();
        assert!(held_in_with(&dir, VAULT, |_| false).is_empty());
        let none = std::env::temp_dir().join("konclave-no-such-vaults-dir-xyz");
        assert!(unsettled_attempts_with(&none, |_, _| false).is_empty());
    }

    // ---- which payment a held record names (held_by_proposal) ------------------------------

    fn pending(txid: Option<&str>, unreadable: bool) -> PendingSend {
        PendingSend {
            txid: txid.map(str::to_string),
            unreadable,
            directory: false,
        }
    }

    fn write_junk(dir: &Path, name: &str) {
        let at = attempts_dir(dir, VAULT);
        std::fs::create_dir_all(&at).unwrap();
        std::fs::write(at.join(name), "{ not json").unwrap();
    }

    #[test]
    fn a_readable_record_names_its_payment_by_the_exact_id_and_carries_the_txid() {
        let dir = vaults();
        record_attempt(&dir, &attempt(TXID, 5_000)).unwrap();
        let map = held_by_proposal(&dir, VAULT, &["p1", "p2"], |_| false);
        assert_eq!(map.len(), 1, "{map:?}");
        assert_eq!(map["p1"], pending(Some(TXID), false));
    }

    #[test]
    fn a_readable_record_for_a_payment_the_vault_does_not_list_is_absent() {
        let dir = vaults();
        record_attempt(&dir, &attempt(TXID, 5_000)).unwrap();
        assert!(held_by_proposal(&dir, VAULT, &["p9"], |_| false).is_empty());
    }

    #[test]
    fn an_unreadable_record_names_every_payment_under_its_stem_and_none_outside_it() {
        let dir = vaults();
        write_junk(&dir, "p1.json");
        // "p.1" files under the stem "p1" too; "p2" does not.
        let map = held_by_proposal(&dir, VAULT, &["p1", "p.1", "p2"], |_| false);
        let mut names: Vec<_> = map.keys().cloned().collect();
        names.sort();
        assert_eq!(names, ["p.1", "p1"]);
        assert_eq!(map["p1"], pending(None, true));
        assert_eq!(map["p.1"], pending(None, true));
        assert!(!map["p1"].directory, "one record, not the directory");
    }

    #[test]
    fn a_payment_that_left_the_wallet_is_absent_whether_its_record_is_readable_or_not() {
        let dir = vaults();
        record_attempt(&dir, &attempt(TXID, 5_000)).unwrap();
        let left = |n: Named<'_>| n == Named::Id("p1");
        assert!(held_by_proposal(&dir, VAULT, &["p1"], left).is_empty());

        let dir = vaults();
        write_junk(&dir, "p1.json");
        let left = |n: Named<'_>| n == Named::Stem("p1");
        assert!(held_by_proposal(&dir, VAULT, &["p1"], left).is_empty());
    }

    #[test]
    fn an_archived_record_and_a_hidden_file_name_no_payment() {
        let dir = vaults();
        record_attempt(&dir, &attempt(TXID, 5_000)).unwrap();
        archive_attempt(&dir, VAULT, "p1", 5).unwrap();
        write_junk(&dir, ".p1.json");
        assert!(held_by_proposal(&dir, VAULT, &["p1"], |_| false).is_empty());
    }

    #[test]
    fn another_vaults_record_names_no_payment_of_this_one() {
        let dir = vaults();
        let mut other = attempt(TXID, 5_000);
        other.vault_id = "fedcba9876543210".into();
        std::fs::create_dir_all(dir.join("fedcba9876543210")).unwrap();
        record_attempt(&dir, &other).unwrap();
        assert!(held_by_proposal(&dir, VAULT, &["p1"], |_| false).is_empty());
    }

    #[test]
    fn no_record_directory_gives_an_empty_map_and_no_error() {
        let dir = vaults();
        assert!(!attempts_dir(&dir, VAULT).exists());
        assert!(held_by_proposal(&dir, VAULT, &["p1"], |_| false).is_empty());
        assert!(held_records(&dir, VAULT, |_| false).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn a_record_directory_that_cannot_be_read_makes_every_payment_unreadable_not_sendable() {
        if modes_are_bypassed() {
            return;
        }
        let dir = vaults();
        record_attempt(&dir, &attempt(TXID, 5_000)).unwrap();
        let _locked = Locked::new(attempts_dir(&dir, VAULT));
        let left = |n: Named<'_>| n == Named::Id("p3");
        let map = held_by_proposal(&dir, VAULT, &["p1", "p2", "p3"], left);
        let mut names: Vec<_> = map.keys().cloned().collect();
        names.sort();
        assert_eq!(names, ["p1", "p2"], "p3 already left the wallet");
        assert!(map["p1"].unreadable && map["p1"].txid.is_none());
        assert!(map["p1"].directory, "the directory, not one record");
        assert!(held_records(&dir, VAULT, |_| false).is_empty());
    }

    // ---- settle_attempt: the settle half of a send, on its own -----------------------------

    fn settle_it(dir: &Path, p: HelperProposal, f: &Fake) -> Settled<HelperProposal> {
        f.dir.replace(Some(dir.to_path_buf()));
        settle_attempt(dir, p, f)
    }

    /// A tip far past any expiry, under rules that do not cap by upgrade.
    fn long_after() -> Fake {
        let mut f = Fake::new();
        f.view = Ok(view(1_000_000, &[]));
        f.rules = Some((MAINNET, false));
        f
    }

    #[test]
    fn settling_an_attempt_found_mined_records_the_payment_sent_and_clears_the_hold() {
        let dir = vaults();
        save_proposal(&dir, &proposal("ready")).unwrap();
        record_attempt(&dir, &attempt(TXID, 5_000)).unwrap();
        assert_eq!(unsettled_attempts(&dir).len(), 1);
        let mut f = Fake::new();
        f.view = Ok(view(4_000, &[TXID]));
        let r = settle_it(&dir, proposal("ready"), &f);
        assert!(
            matches!(&r, Settled::Mined { txid, record_error: None } if txid == TXID),
            "not Mined"
        );
        assert_eq!(load(&dir).state, "sent");
        assert!(unsettled_attempts(&dir).is_empty());
        assert!(!f.ran("prepare") && !f.ran("broadcast"));
    }

    #[test]
    fn settling_an_attempt_that_can_still_be_mined_changes_nothing() {
        let dir = vaults();
        save_proposal(&dir, &proposal("ready")).unwrap();
        record_attempt(&dir, &attempt(TXID, 5_000)).unwrap();
        let before = std::fs::read(attempt_path(&dir, VAULT, "p1")).unwrap();
        let f = Fake::new();
        let r = settle_it(&dir, proposal("ready"), &f);
        assert!(
            matches!(r, Settled::StillPossible { until: 5_000 }),
            "not StillPossible"
        );
        assert_eq!(
            std::fs::read(attempt_path(&dir, VAULT, "p1")).unwrap(),
            before
        );
        assert_eq!(load(&dir).state, "ready");
        assert_eq!(unsettled_attempts(&dir).len(), 1);
    }

    #[test]
    fn settling_a_dead_attempt_archives_it_and_clears_the_hold() {
        let dir = vaults();
        save_proposal(&dir, &proposal("ready")).unwrap();
        record_attempt(&dir, &attempt(TXID, 5_000)).unwrap();
        let f = long_after();
        let r = settle_it(&dir, proposal("ready"), &f);
        assert!(
            matches!(
                r,
                Settled::Archived {
                    by_epoch: false,
                    ..
                }
            ),
            "not Archived"
        );
        assert!(!attempt_path(&dir, VAULT, "p1").exists());
        assert!(unsettled_attempts(&dir).is_empty());
        assert_eq!(
            load(&dir).state,
            "ready",
            "a dead attempt does not change the proposal"
        );
    }

    #[test]
    fn settling_an_unreadable_record_leaves_the_file_alone_and_asks_no_wallet() {
        let dir = vaults();
        write_junk(&dir, "p1.json");
        let f = long_after();
        let r = settle_it(&dir, proposal("ready"), &f);
        assert!(matches!(r, Settled::Unreadable(_)), "not Unreadable");
        assert_eq!(
            std::fs::read_to_string(attempts_dir(&dir, VAULT).join("p1.json")).unwrap(),
            "{ not json"
        );
        assert!(!f.ran("settle_wallet"));
    }

    #[test]
    fn settling_with_a_wallet_that_cannot_be_read_leaves_the_file_alone() {
        let dir = vaults();
        record_attempt(&dir, &attempt(TXID, 5_000)).unwrap();
        let before = std::fs::read(attempt_path(&dir, VAULT, "p1")).unwrap();
        let mut f = Fake::new();
        f.view = Err(());
        let r = settle_it(&dir, proposal("ready"), &f);
        assert!(matches!(r, Settled::WalletUnread(_)), "not WalletUnread");
        assert_eq!(
            std::fs::read(attempt_path(&dir, VAULT, "p1")).unwrap(),
            before
        );
    }

    #[test]
    fn settling_with_no_attempt_and_with_a_payment_already_sent() {
        let dir = vaults();
        let f = Fake::new();
        assert!(matches!(
            settle_it(&dir, proposal("ready"), &f),
            Settled::NoAttempt(_)
        ));
        assert!(
            !f.ran("settle_wallet"),
            "nothing on record, nothing asked of the wallet"
        );
        assert!(matches!(settle_it(&dir, proposal("sent"), &f), Settled::Left(s) if s == "sent"));
    }

    #[test]
    fn a_send_settles_through_settle_attempt_and_keeps_no_second_copy_of_it() {
        let src = include_str!("send_record.rs");
        let start = src.find("pub(crate) fn send_with").expect("send_with");
        let body = &src[start..];
        let body = &body[..body.find("\n}\n").expect("end of send_with")];
        assert!(
            body.contains("settle_attempt("),
            "send_with does not settle through it"
        );
        for own in [
            "settle_with(",
            "archive_attempt(",
            "load_attempt(",
            "settle_wallet()",
        ] {
            assert!(
                !body.contains(own),
                "send_with settles on its own again: {own}"
            );
        }
    }

    #[test]
    fn only_this_file_takes_a_held_record_apart() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut offenders = Vec::new();
        for entry in std::fs::read_dir(&root).unwrap().flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.ends_with(".rs") || name == "send_record.rs" {
                continue;
            }
            let text = std::fs::read_to_string(entry.path()).unwrap();
            for pat in ["Held::Unreadable", "Held::Directory", "Held::Record"] {
                if text.contains(pat) {
                    offenders.push(format!("{name}: {pat}"));
                }
            }
        }
        assert!(offenders.is_empty(), "{offenders:?}");
    }

    // ---- the record itself -----------------------------------------------------------------

    #[test]
    fn the_txid_recorded_is_the_one_derived_before_the_broadcast() {
        let dir = vaults();
        let f = Fake::new();
        let _ = go(&dir, proposal("ready"), &f);
        assert_eq!(load_attempt(&dir, VAULT, "p1").unwrap().unwrap().txid, TXID);
    }

    #[test]
    fn two_spellings_of_an_id_reach_one_record() {
        let a = attempt_path(Path::new("/v"), VAULT, "p1");
        for alias in ["p1.", "p1/", "p1\\", " p1"] {
            assert_eq!(attempt_path(Path::new("/v"), VAULT, alias), a, "{alias:?}");
        }
        let dir = vaults();
        record_attempt(&dir, &attempt(TXID, 5_000)).unwrap();
        let mut dup = attempt(TXID2, 5_000);
        dup.proposal_id = "p1.".into();
        assert_eq!(record_attempt(&dir, &dup), Err(RecordError::Exists));
    }

    #[test]
    fn exactly_one_of_two_racing_attempts_owns_the_record() {
        // One round catches a "check, then act" race only some of the time; thirty rounds, each on a
        // fresh vault with eight threads released together, make missing it a matter of luck squared.
        for round in 0..30 {
            let dir = vaults();
            let gate = std::sync::Arc::new(std::sync::Barrier::new(8));
            let results: Vec<_> = (0..8)
                .map(|i| {
                    let (dir, gate) = (dir.clone(), gate.clone());
                    std::thread::spawn(move || {
                        let mut a = attempt(TXID, 5_000);
                        a.signatures = vec![format!("{i:02x}").repeat(64)];
                        gate.wait();
                        record_attempt(&dir, &a)
                    })
                })
                .collect::<Vec<_>>()
                .into_iter()
                .map(|h| h.join().unwrap())
                .collect();
            assert_eq!(
                results.iter().filter(|r| r.is_ok()).count(),
                1,
                "round {round}: {results:?}"
            );
            assert!(results
                .iter()
                .filter(|r| r.is_err())
                .all(|r| *r == Err(RecordError::Exists)));
            // No temporary file is left behind to be read as a record.
            let stray = std::fs::read_dir(attempts_dir(&dir, VAULT))
                .unwrap()
                .flatten()
                .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
                .count();
            assert_eq!(stray, 0);
        }
    }

    #[test]
    fn a_probe_leaves_nothing_behind_and_a_blocked_volume_fails_it() {
        let dir = vaults();
        let before = std::fs::read_dir(&dir).unwrap().count();
        probe_volume(&dir).unwrap();
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), before);
        probe_record_dir(&dir, VAULT).unwrap();
        let left = std::fs::read_dir(attempts_dir(&dir, VAULT))
            .unwrap()
            .count();
        assert_eq!(left, 0, "the probe cleans up after itself");
        #[cfg(unix)]
        {
            let blocked = vaults();
            std::os::unix::fs::symlink("/nonexistent/elsewhere", attempts_dir(&blocked, VAULT))
                .unwrap();
            assert!(probe_record_dir(&blocked, VAULT).is_err());
        }
    }

    #[test]
    fn the_log_never_carries_a_whole_vault_id_or_a_line_break() {
        // The function `log` prints, not just the filter inside it.
        let engine = format!("wallet at /data/vaults/{VAULT}/wallet: no such table\nforged: ok\r");
        let line = log_line(VAULT, "p1", &engine);
        assert!(!line.contains(VAULT), "{line}");
        assert!(line.contains(short_id(VAULT)), "{line}");
        assert!(!line.contains('\n') && !line.contains('\r'), "{line:?}");
    }

    // ---- held payments seen without a send request -----------------------------------------

    #[test]
    fn a_held_payment_found_mined_is_promoted_when_the_vault_is_read() {
        // The proposal's own deadline passed while the send was held, so it reads `expired` and the
        // screen offers no Send. Reading the vault is what must settle it.
        let dir = vaults();
        let mut p = proposal("ready");
        p.expiry_unix = 1_500; // long gone when `load` recomputes at t = 2000
        save_proposal(&dir, &p).unwrap();
        record_attempt(&dir, &attempt(TXID, 0)).unwrap();
        assert_eq!(load(&dir).state, "expired");

        let n = promote_at(&dir, VAULT, 2_000, || Ok(vec![TXID.to_uppercase()]));
        assert_eq!(n, 1);
        let saved = load(&dir);
        assert_eq!(saved.state, "sent");
        // Under the record's own spelling, which is the lower-case one wallets print.
        assert_eq!(saved.txid.as_deref(), Some(TXID));
        assert_eq!(load_ceremonies(&dir, VAULT).len(), 1);
        // Done once: a second read finds nothing held and does not read the wallet at all.
        let asked = Cell::new(false);
        let again = promote_at(&dir, VAULT, 2_100, || {
            asked.set(true);
            Ok(vec![])
        });
        assert_eq!(again, 0);
        assert!(!asked.get());
        assert_eq!(
            load_ceremonies(&dir, VAULT).len(),
            1,
            "no duplicate trail entry"
        );
    }

    #[test]
    fn promoting_never_frees_or_promotes_what_is_not_mined() {
        let dir = vaults();
        save_proposal(&dir, &proposal("ready")).unwrap();
        record_attempt(&dir, &attempt(TXID, 1_000)).unwrap();
        // Not mined, and by the expiry it would be dead: only a Send decides that. Reading must not.
        assert_eq!(promote_at(&dir, VAULT, 2_000, || Ok(vec![TXID2.into()])), 0);
        assert!(load_attempt(&dir, VAULT, "p1").unwrap().is_some());
        assert_eq!(load(&dir).state, "ready");
        // A wallet that cannot be read promotes nothing.
        assert_eq!(
            promote_at(&dir, VAULT, 2_100, || Err(ToolError::parse(
                "wallet", "down"
            ))),
            0
        );
    }

    #[test]
    fn a_vault_with_no_record_never_reads_the_wallet() {
        let dir = vaults();
        let asked = Cell::new(false);
        let n = promote_at(&dir, VAULT, 2_000, || {
            asked.set(true);
            Ok(vec![])
        });
        assert_eq!(n, 0);
        assert!(!asked.get(), "nothing held, nothing to ask the wallet");
    }

    #[test]
    fn the_wallet_is_read_once_per_window_however_often_the_vault_is_read() {
        // A screen polls every few seconds. Without a window each poll would start a subprocess
        // under the vault's lock for as long as a payment stays held.
        let dir = vaults();
        save_proposal(&dir, &proposal("ready")).unwrap();
        record_attempt(&dir, &attempt(TXID, 5_000)).unwrap();
        let reads = Cell::new(0);
        let read = || {
            reads.set(reads.get() + 1);
            Ok::<Vec<String>, ToolError>(vec![])
        };
        promote_at(&dir, VAULT, 2_000, read);
        promote_at(&dir, VAULT, 2_000 + SYNC_THROTTLE_SECS - 1, read);
        assert_eq!(
            reads.get(),
            1,
            "inside the window the wallet is not read again"
        );
        promote_at(&dir, VAULT, 2_000 + SYNC_THROTTLE_SECS, read);
        assert_eq!(reads.get(), 2, "once the window has passed it is");
    }

    #[test]
    fn a_wallet_that_fails_is_not_asked_again_inside_the_window_either() {
        // The same window covers a failure, so a wallet that stays down is not a log line per request.
        let dir = vaults();
        save_proposal(&dir, &proposal("ready")).unwrap();
        record_attempt(&dir, &attempt(TXID, 5_000)).unwrap();
        let reads = Cell::new(0);
        let fail = || {
            reads.set(reads.get() + 1);
            Err::<Vec<String>, ToolError>(ToolError::parse("wallet", "down"))
        };
        promote_at(&dir, VAULT, 3_000, fail);
        promote_at(&dir, VAULT, 3_001, fail);
        assert_eq!(reads.get(), 1);
    }

    #[test]
    fn an_old_record_is_still_promoted_when_the_wallet_learns_of_it_late() {
        // No record is skipped for its age: a wallet restored from a backup, or rescanned, can list a
        // payment months after it was made, and the ledger must still get it.
        let dir = vaults();
        save_proposal(&dir, &proposal("ready")).unwrap();
        record_attempt(&dir, &attempt(TXID, 5_000)).unwrap(); // recorded at t = 1000
        let year = 365 * 24 * 3600;
        assert_eq!(
            promote_at(&dir, VAULT, 1_000 + year, || Ok(vec![TXID.into()])),
            1
        );
        assert_eq!(load(&dir).state, "sent");
    }

    #[test]
    fn a_throttle_stamp_from_the_future_does_not_hold_a_payment_back() {
        let dir = vaults();
        save_proposal(&dir, &proposal("ready")).unwrap();
        record_attempt(&dir, &attempt(TXID, 5_000)).unwrap();
        std::fs::write(
            last_promote_path(&dir, VAULT),
            (2_000 + 100_000).to_string(),
        )
        .unwrap();
        assert_eq!(promote_at(&dir, VAULT, 2_000, || Ok(vec![TXID.into()])), 1);
    }

    #[test]
    fn a_payment_whose_trail_cannot_be_written_is_left_held_and_settled_on_the_next_read() {
        // The trail is written FIRST and the proposal only if it was: a proposal marked sent leaves
        // the held list for good, so a trail entry that failed would never be written again.
        let dir = vaults();
        let mut p = proposal("ready");
        p.expiry_unix = 1_500;
        save_proposal(&dir, &p).unwrap();
        record_attempt(&dir, &attempt(TXID, 0)).unwrap();
        let trail = dir.join(VAULT).join("ceremonies.jsonl");
        std::fs::create_dir_all(&trail).unwrap(); // the trail cannot be appended to

        assert_eq!(promote_at(&dir, VAULT, 2_000, || Ok(vec![TXID.into()])), 0);
        assert_eq!(
            load(&dir).state,
            "expired",
            "not marked sent without its trail"
        );
        assert_eq!(unsettled_attempts(&dir).len(), 1, "still held");

        std::fs::remove_dir_all(&trail).unwrap();
        assert_eq!(
            promote_at(&dir, VAULT, 2_000 + SYNC_THROTTLE_SECS, || Ok(vec![
                TXID.into()
            ])),
            1
        );
        assert_eq!(load(&dir).state, "sent");
        assert_eq!(
            load_ceremonies(&dir, VAULT).len(),
            1,
            "the trail got its entry"
        );
    }

    #[test]
    fn a_send_whose_trail_cannot_be_written_stays_held_and_is_settled_by_the_next_read() {
        // The success path of a send goes through the same function as a payment found mined: trail
        // first, the proposal only if the trail was written. A broadcast whose trail fails therefore
        // leaves the proposal `ready` with its record held (never a `sent` without a trail), and a
        // later read, once the wallet lists the transaction, records both.
        let dir = vaults();
        save_proposal(&dir, &proposal("ready")).unwrap();
        let trail = dir.join(VAULT).join("ceremonies.jsonl");
        std::fs::create_dir_all(&trail).unwrap();

        let f = Fake::new();
        match go(&dir, proposal("ready"), &f) {
            SendResult::Sent {
                txid, record_error, ..
            } => {
                assert_eq!(txid, TXID);
                assert!(record_error.is_some_and(|e| e.contains("ceremony")));
            }
            other => panic!("expected Sent, got {other:?}"),
        }
        assert_eq!(load(&dir).state, "ready");
        assert_eq!(unsettled_attempts(&dir).len(), 1, "still held");

        std::fs::remove_dir_all(&trail).unwrap();
        assert_eq!(promote_at(&dir, VAULT, 2_000, || Ok(vec![TXID.into()])), 1);
        assert_eq!(load(&dir).state, "sent");
        assert_eq!(load_ceremonies(&dir, VAULT).len(), 1);
    }

    #[test]
    fn the_boot_count_lists_held_payments_and_not_finished_ones() {
        let dir = vaults();
        // One finished send (its record stays on disk for good) and one held.
        let mut done = proposal("sent");
        done.id = "pdone".into();
        done.txid = Some(TXID.into());
        save_proposal(&dir, &done).unwrap();
        let mut rec = attempt(TXID, 5_000);
        rec.proposal_id = "pdone".into();
        record_attempt(&dir, &rec).unwrap();

        save_proposal(&dir, &proposal("ready")).unwrap();
        record_attempt(&dir, &attempt(TXID2, 5_000)).unwrap();

        let held = unsettled_attempts(&dir);
        assert_eq!(
            held,
            vec![HeldPayment {
                vault: short_id(VAULT).to_string(),
                proposal: "p1".to_string(),
                unreadable: false
            }]
        );
    }

    #[test]
    fn a_record_that_cannot_be_read_is_listed_at_boot_and_never_promoted() {
        // It refuses every Send for its proposal and nothing clears it: exactly what an operator
        // must be told about, so it is counted, named and marked.
        let dir = vaults();
        save_proposal(&dir, &proposal("ready")).unwrap();
        std::fs::create_dir_all(attempts_dir(&dir, VAULT)).unwrap();
        std::fs::write(attempt_path(&dir, VAULT, "p1"), b"{ half a record").unwrap();

        let held = unsettled_attempts(&dir);
        assert_eq!(held.len(), 1);
        assert!(held[0].unreadable && held[0].proposal == "p1", "{held:?}");
        // Reading the vault does not try to promote it, and does not read the wallet for it.
        let asked = Cell::new(false);
        assert_eq!(
            promote_at(&dir, VAULT, 2_000, || {
                asked.set(true);
                Ok(vec![TXID.into()])
            }),
            0
        );
        assert!(!asked.get());
        // An unreadable record of a payment that is already sent holds nothing.
        let mut done = proposal("sent");
        done.id = "pdone".into();
        save_proposal(&dir, &done).unwrap();
        std::fs::write(attempt_path(&dir, VAULT, "pdone"), b"garbage").unwrap();
        assert_eq!(unsettled_attempts(&dir).len(), 1);
    }

    // ---- the proposal file ------------------------------------------------------------------

    #[test]
    fn saving_a_proposal_replaces_it_whole_and_leaves_no_temporary_file() {
        let dir = vaults();
        let mut p = proposal("ready");
        save_proposal(&dir, &p).unwrap();
        p.state = "sent".into();
        p.txid = Some(TXID.into());
        save_proposal(&dir, &p).unwrap();
        assert_eq!(load(&dir).txid.as_deref(), Some(TXID));
        // The temporary lives beside `proposals/`, never in it (it lists every file there), and is gone.
        let stray: Vec<_> = std::fs::read_dir(dir.join(VAULT))
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(stray.is_empty(), "{stray:?}");
        assert_eq!(crate::helper::list_proposals(&dir, VAULT, 2_000).len(), 1);
    }

    #[test]
    fn a_failed_directory_sync_takes_the_record_back() {
        // The record is refused for it, so it must not also be left behind as a hold.
        let dir = vaults();
        let a = attempt(TXID, 5_000);
        let r = record_attempt_with(&dir, &a, |_| Err(std::io::Error::other("no fsync here")));
        assert!(matches!(r, Err(RecordError::Io(_))), "{r:?}");
        assert!(load_attempt(&dir, VAULT, "p1").unwrap().is_none());
    }

    #[test]
    fn a_new_record_directory_is_made_durable_in_its_parent() {
        // A directory made for the first record is a new name in its parent; the parent is synced
        // before the record counts as written, or a crash can drop the directory with the record.
        let dir = vaults();
        let synced = RefCell::new(Vec::<PathBuf>::new());
        record_attempt_with(&dir, &attempt(TXID, 5_000), |p| {
            synced.borrow_mut().push(p.to_path_buf());
            Ok(())
        })
        .unwrap();
        let synced = synced.into_inner();
        assert!(synced.contains(&dir.join(VAULT)), "{synced:?}");
        assert!(synced.contains(&attempts_dir(&dir, VAULT)), "{synced:?}");
    }

    #[test]
    fn every_directory_made_for_a_record_is_synced_in_its_parent() {
        // The vault directory itself may be new too: each created level is synced in its parent.
        let dir = vaults();
        std::fs::remove_dir_all(dir.join(VAULT)).unwrap();
        let synced = RefCell::new(Vec::<PathBuf>::new());
        record_attempt_with(&dir, &attempt(TXID, 5_000), |p| {
            synced.borrow_mut().push(p.to_path_buf());
            Ok(())
        })
        .unwrap();
        let synced = synced.into_inner();
        assert!(synced.contains(&dir), "{synced:?}");
        assert!(synced.contains(&dir.join(VAULT)), "{synced:?}");
    }

    #[test]
    fn a_records_root_made_for_the_first_send_is_synced_in_its_parent() {
        // The bridge keeps its records in a tree beside its database that the first send creates.
        let base = vaults();
        let root = base.join("db.sends");
        let synced = RefCell::new(Vec::<PathBuf>::new());
        record_attempt_with(&root, &attempt(TXID, 5_000), |p| {
            synced.borrow_mut().push(p.to_path_buf());
            Ok(())
        })
        .unwrap();
        let synced = synced.into_inner();
        for d in [&base, &root, &root.join(VAULT)] {
            assert!(synced.contains(d), "{d:?} not in {synced:?}");
        }
        assert!(load_attempt(&root, VAULT, "p1").unwrap().is_some());
    }

    #[test]
    fn every_missing_level_above_the_records_root_is_synced_after_it_is_made() {
        // The first send may make more than the root: each new level is a new name in its parent.
        let base = vaults();
        let root = base.join("state").join("db.sends");
        let synced = RefCell::new(Vec::<PathBuf>::new());
        record_attempt_with(&root, &attempt(TXID, 5_000), |p| {
            assert!(p.is_dir(), "{p:?} synced before it exists");
            synced.borrow_mut().push(p.to_path_buf());
            Ok(())
        })
        .unwrap();
        let synced = synced.into_inner();
        for d in [&base, &base.join("state"), &root, &root.join(VAULT)] {
            assert!(synced.contains(d), "{d:?} not in {synced:?}");
        }
    }

    #[test]
    fn an_existing_record_directory_is_still_synced_at_every_level() {
        // Existing is not being durable: an earlier call may have made it and failed before its sync.
        let dir = vaults();
        std::fs::create_dir_all(attempts_dir(&dir, VAULT)).unwrap();
        let synced = RefCell::new(Vec::<PathBuf>::new());
        record_attempt_with(&dir, &attempt(TXID, 5_000), |p| {
            synced.borrow_mut().push(p.to_path_buf());
            Ok(())
        })
        .unwrap();
        let synced = synced.into_inner();
        for d in [
            dir.parent().unwrap(),
            &dir,
            &dir.join(VAULT),
            &attempts_dir(&dir, VAULT),
        ] {
            assert!(synced.contains(&d.to_path_buf()), "{d:?} not in {synced:?}");
        }
    }

    #[test]
    fn a_retry_after_a_failed_sync_syncs_what_the_first_call_made() {
        let dir = vaults();
        let leaf = attempts_dir(&dir, VAULT);
        let first = record_attempt_with(&dir, &attempt(TXID, 5_000), |p| {
            if p == leaf {
                Ok(())
            } else {
                Err(std::io::Error::other("no fsync here"))
            }
        });
        assert!(first.is_err(), "{first:?}");
        assert!(leaf.exists(), "the first call left its directory behind");
        let synced = RefCell::new(Vec::<PathBuf>::new());
        record_attempt_with(&dir, &attempt(TXID, 5_000), |p| {
            synced.borrow_mut().push(p.to_path_buf());
            Ok(())
        })
        .unwrap();
        assert!(synced.into_inner().contains(&dir.join(VAULT)));
    }

    fn canonical_base() -> PathBuf {
        vaults().canonicalize().unwrap()
    }

    #[test]
    fn every_level_above_the_root_is_synced_in_its_parent_on_each_call() {
        let base = canonical_base();
        let state = base.join("state");
        let root = state.join("db.sends");
        let first = record_attempt_with(&root, &attempt(TXID, 5_000), |p| {
            if p == base {
                Err(std::io::Error::other("no fsync here"))
            } else {
                Ok(())
            }
        });
        assert!(first.is_err(), "{first:?}");
        assert!(state.exists());
        let synced = RefCell::new(Vec::<PathBuf>::new());
        record_attempt_with(&root, &attempt(TXID, 5_000), |p| {
            synced.borrow_mut().push(p.to_path_buf());
            Ok(())
        })
        .unwrap();
        assert!(synced.into_inner().contains(&base));
    }

    #[test]
    fn every_level_above_an_existing_root_is_synced_in_its_parent() {
        let base = canonical_base();
        let root = base.join("a").join("b").join("db.sends");
        std::fs::create_dir_all(&root).unwrap();
        let synced = RefCell::new(Vec::<PathBuf>::new());
        record_attempt_with(&root, &attempt(TXID, 5_000), |p| {
            synced.borrow_mut().push(p.to_path_buf());
            Ok(())
        })
        .unwrap();
        let synced = synced.into_inner();
        for d in [base.clone(), base.join("a"), base.join("a").join("b")] {
            assert!(synced.contains(&d), "{d:?} not in {synced:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_root_that_is_a_symlink_has_its_real_entry_synced_in_its_real_parent() {
        let base = canonical_base();
        let real = base.join("real").join("deep").join("db.sends");
        std::fs::create_dir_all(&real).unwrap();
        std::fs::create_dir_all(base.join("links")).unwrap();
        let link = base.join("links").join("db.sends");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let synced = RefCell::new(Vec::<PathBuf>::new());
        record_attempt_with(&link, &attempt(TXID, 5_000), |p| {
            synced.borrow_mut().push(p.to_path_buf());
            Ok(())
        })
        .unwrap();
        let synced = synced.into_inner();
        let real_parent = base.join("real").join("deep");
        assert!(
            synced.contains(&real_parent),
            "{real_parent:?} not in {synced:?}"
        );
    }

    /// Run a closure that sees every directory of the walk as readable, on the device the closure
    /// names, and as writable for real (the test tree is).
    fn walk_with_devices(
        root: &Path,
        device_of: impl Fn(&Path) -> u64,
        failing_sync: Option<PathBuf>,
    ) -> (std::io::Result<PathBuf>, Vec<PathBuf>) {
        let synced = RefCell::new(Vec::<PathBuf>::new());
        let r = ensure_record_dir(
            root,
            VAULT,
            &|p: &Path| {
                if failing_sync.as_deref() == Some(p) {
                    return Err(std::io::Error::from_raw_os_error(22));
                }
                synced.borrow_mut().push(p.to_path_buf());
                Ok(())
            },
            &|p: &Path| Ok(device_of(p)),
            &|_: &Path| Ok(()),
        );
        (r, synced.into_inner())
    }

    #[test]
    fn the_walk_stops_at_the_first_parent_on_another_device_than_the_root() {
        let base = canonical_base();
        let root = base.join("a").join("b").join("db.sends");
        std::fs::create_dir_all(&root).unwrap();
        // `base` is the volume's top: everything above it is on another device.
        let (r, synced) =
            walk_with_devices(&root, |p| if p.starts_with(&base) { 2 } else { 1 }, None);
        r.unwrap();
        assert!(synced.contains(&base), "{synced:?}");
        assert!(synced.contains(&base.join("a")), "{synced:?}");
        let above: Vec<_> = synced.iter().filter(|p| !p.starts_with(&base)).collect();
        assert!(above.is_empty(), "{above:?}");
    }

    #[test]
    fn a_parent_on_another_device_that_cannot_be_synced_does_not_refuse() {
        let base = canonical_base();
        let root = base.join("a").join("db.sends");
        std::fs::create_dir_all(&root).unwrap();
        let outside = base.parent().unwrap().to_path_buf();
        let (r, synced) = walk_with_devices(
            &root,
            |p| if p.starts_with(&base) { 2 } else { 1 },
            Some(outside.clone()),
        );
        r.unwrap();
        assert!(!synced.contains(&outside), "{synced:?}");
    }

    #[test]
    fn a_parent_on_the_same_device_that_cannot_be_synced_refuses_naming_it() {
        let base = canonical_base();
        let root = base.join("a").join("db.sends");
        std::fs::create_dir_all(&root).unwrap();
        let (r, _) = walk_with_devices(&root, |_| 1, Some(base.clone()));
        let e = r.unwrap_err();
        assert!(e.to_string().contains(&base.display().to_string()), "{e}");
    }

    #[cfg(unix)]
    #[test]
    fn the_walk_above_the_root_stops_at_a_parent_that_can_be_neither_opened_nor_written() {
        use std::os::unix::fs::PermissionsExt;
        if modes_are_bypassed() {
            return;
        }
        let base = canonical_base();
        let root = base.join("a").join("b").join("db.sends");
        std::fs::create_dir_all(&root).unwrap();
        // `base` can be neither opened (the seam says so) nor written (its mode), so nothing of ours
        // can be in it; `a`, two levels above the root, lies below it and is synced.
        std::fs::set_permissions(&base, std::fs::Permissions::from_mode(0o500)).unwrap();
        let _restore = Locked(base.clone());
        let synced = RefCell::new(Vec::<PathBuf>::new());
        let r = ensure_record_dir(
            &root,
            VAULT,
            &|p: &Path| {
                synced.borrow_mut().push(p.to_path_buf());
                Ok(())
            },
            &|_: &Path| Ok(0),
            &|p: &Path| {
                if p == base {
                    Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied))
                } else {
                    Ok(())
                }
            },
        );
        let synced = synced.into_inner();
        r.unwrap();
        assert!(synced.contains(&base.join("a")), "{synced:?}");
        assert!(!synced.contains(&base), "{synced:?}");
    }

    #[test]
    fn a_parent_that_cannot_be_opened_but_can_be_written_refuses_naming_it() {
        let base = canonical_base();
        let root = base.join("a").join("db.sends");
        std::fs::create_dir_all(&root).unwrap();
        let r = ensure_record_dir(
            &root,
            VAULT,
            &|_: &Path| Ok(()),
            &|_: &Path| Ok(0),
            &|p: &Path| {
                if p == base {
                    Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied))
                } else {
                    Ok(())
                }
            },
        );
        let e = r.unwrap_err();
        assert!(e.to_string().contains(&base.display().to_string()), "{e}");
    }

    #[cfg(unix)]
    #[test]
    fn a_real_directory_of_mode_0300_above_the_root_refuses() {
        use std::os::unix::fs::PermissionsExt;
        if modes_are_bypassed() {
            return;
        }
        let base = canonical_base();
        let wx = base.join("wx");
        std::fs::create_dir_all(&wx).unwrap();
        std::fs::set_permissions(&wx, std::fs::Permissions::from_mode(0o300)).unwrap();
        let _restore = Locked(wx.clone());
        let root = wx.join("state").join("db.sends");
        let r = record_attempt_with(&root, &attempt(TXID, 5_000), |_| Ok(()));
        assert!(matches!(r, Err(RecordError::Io(_))), "{r:?}");
    }

    #[test]
    fn a_parent_above_the_root_that_cannot_be_opened_for_another_reason_refuses() {
        let base = canonical_base();
        let root = base.join("a").join("db.sends");
        std::fs::create_dir_all(&root).unwrap();
        let r = ensure_record_dir(
            &root,
            VAULT,
            &|_: &Path| Ok(()),
            &|_: &Path| Ok(0),
            &|p: &Path| {
                if p == base {
                    Err(std::io::Error::other("input/output error"))
                } else {
                    Ok(())
                }
            },
        );
        assert!(r.is_err(), "{r:?}");
    }

    #[test]
    fn a_root_that_is_itself_a_mount_point_leaves_its_parent_unsynced() {
        let base = canonical_base();
        let root = base.join("vol");
        std::fs::create_dir_all(&root).unwrap();
        // The root is on device 2 and `base`, its parent, on device 1; `base` also refuses a sync.
        let (r, synced) =
            walk_with_devices(&root, |p| if p == base { 1 } else { 2 }, Some(base.clone()));
        r.unwrap();
        assert!(!synced.contains(&base), "{synced:?}");
        assert!(synced.contains(&root), "{synced:?}");
    }

    #[test]
    fn a_parent_on_another_device_that_cannot_be_opened_ends_the_walk() {
        let base = canonical_base();
        let root = base.join("a").join("db.sends");
        std::fs::create_dir_all(&root).unwrap();
        // `base` is on another device, is writable for real and cannot be opened: the device is read
        // first, so it ends the walk and does not refuse.
        let r = ensure_record_dir(
            &root,
            VAULT,
            &|_: &Path| Ok(()),
            &|p: &Path| Ok(if p.starts_with(base.join("a")) { 2 } else { 1 }),
            &|p: &Path| {
                if p == base {
                    Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied))
                } else {
                    Ok(())
                }
            },
        );
        r.unwrap();
    }

    #[test]
    fn a_root_that_cannot_be_opened_refuses_naming_it() {
        let base = canonical_base();
        let root = base.join("a").join("db.sends");
        std::fs::create_dir_all(&root).unwrap();
        let r = ensure_record_dir(
            &root,
            VAULT,
            &|_: &Path| Ok(()),
            &|_: &Path| Ok(0),
            &|p: &Path| {
                if p == root {
                    Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied))
                } else {
                    Ok(())
                }
            },
        );
        let e = r.unwrap_err();
        assert!(e.to_string().contains(&root.display().to_string()), "{e}");
    }

    #[cfg(unix)]
    #[test]
    fn only_a_refusal_for_permission_or_a_read_only_volume_means_unwritable() {
        assert!(errno_means_unwritable(Some(libc::EACCES)));
        assert!(errno_means_unwritable(Some(libc::EROFS)));
        assert!(!errno_means_unwritable(Some(libc::EPERM)));
        assert!(!errno_means_unwritable(Some(libc::ENOSYS)));
        assert!(!errno_means_unwritable(Some(libc::EIO)));
        assert!(!errno_means_unwritable(None));
    }

    #[test]
    fn a_parent_whose_metadata_cannot_be_read_refuses_naming_it_without_opening_it() {
        for kind in [
            std::io::ErrorKind::PermissionDenied,
            std::io::ErrorKind::NotFound,
        ] {
            let base = canonical_base();
            let root = base.join("a").join("db.sends");
            std::fs::create_dir_all(&root).unwrap();
            let opened = RefCell::new(Vec::<PathBuf>::new());
            let r = ensure_record_dir(
                &root,
                VAULT,
                &|_: &Path| Ok(()),
                &|p: &Path| {
                    if p == base {
                        Err(std::io::Error::from(kind))
                    } else {
                        Ok(0)
                    }
                },
                &|p: &Path| {
                    opened.borrow_mut().push(p.to_path_buf());
                    Ok(())
                },
            );
            let e = r.unwrap_err();
            assert!(e.to_string().contains(&base.display().to_string()), "{e}");
            assert!(!opened.borrow().contains(&base));
        }
    }

    #[test]
    fn a_root_whose_device_cannot_be_read_refuses_naming_it_and_syncs_nothing() {
        let base = canonical_base();
        let root = base.join("a").join("db.sends");
        std::fs::create_dir_all(&root).unwrap();
        let synced = RefCell::new(Vec::<PathBuf>::new());
        let r = ensure_record_dir(
            &root,
            VAULT,
            &|p: &Path| {
                synced.borrow_mut().push(p.to_path_buf());
                Ok(())
            },
            &|p: &Path| {
                if p == root {
                    Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied))
                } else {
                    Ok(0)
                }
            },
            &|_: &Path| Ok(()),
        );
        let e = r.unwrap_err();
        assert!(e.to_string().contains(&root.display().to_string()), "{e}");
        assert!(synced.borrow().is_empty());
    }

    #[test]
    fn a_parent_above_the_root_that_cannot_be_synced_refuses() {
        let base = canonical_base();
        let root = base.join("a").join("db.sends");
        std::fs::create_dir_all(&root).unwrap();
        let r = record_attempt_with(&root, &attempt(TXID, 5_000), |p| {
            if p == base {
                Err(std::io::Error::other("no fsync here"))
            } else {
                Ok(())
            }
        });
        assert!(matches!(r, Err(RecordError::Io(_))), "{r:?}");
    }

    /// A relative root with a directory part is walked from the current directory up. The current
    /// directory is changed in a child process, so no other test sees it move.
    #[test]
    fn a_relative_root_with_a_directory_part_is_walked_from_the_current_directory() {
        const GUARD: &str = "KONCLAVE_TEST_RELATIVE_ROOT_CHILD";
        if let Ok(cwd) = std::env::var(GUARD) {
            let cwd = PathBuf::from(cwd);
            std::env::set_current_dir(&cwd).unwrap();
            let synced = RefCell::new(Vec::<PathBuf>::new());
            record_attempt_with(Path::new("a/b/db.sends"), &attempt(TXID, 5_000), |p| {
                synced.borrow_mut().push(p.to_path_buf());
                Ok(())
            })
            .unwrap();
            let synced = synced.into_inner();
            for d in [cwd.clone(), cwd.join("a"), cwd.join("a").join("b")] {
                assert!(synced.contains(&d), "{d:?} not in {synced:?}");
            }
            return;
        }
        let cwd = canonical_base();
        let out = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "send_record::tests::a_relative_root_with_a_directory_part_is_walked_from_the_current_directory",
                "--nocapture",
            ])
            .env(GUARD, &cwd)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        // A renamed test would run nothing in the child and exit cleanly.
        assert!(
            String::from_utf8_lossy(&out.stdout).contains("1 passed"),
            "{}",
            String::from_utf8_lossy(&out.stdout)
        );
    }

    #[test]
    fn the_boot_probe_walks_the_root_and_leaves_nothing_behind() {
        let base = canonical_base();
        let root = base.join("a").join("db.sends");
        probe_records_root(&root).unwrap();
        let names: Vec<_> = std::fs::read_dir(&root)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert!(names.is_empty(), "{names:?}");
    }

    #[test]
    fn a_relative_root_with_no_directory_part_is_kept_in_the_current_directory() {
        // The desktop bridge's default database is `konclave.db`, so its records root is
        // `konclave.db.sends`, whose parent is the empty path.
        let name = format!(
            "konclave-relative-root-{}-{}.sends",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let root = Path::new(&name);
        let probed = probe_record_dir(root, VAULT);
        let synced = RefCell::new(Vec::<PathBuf>::new());
        let recorded = record_attempt_with(root, &attempt(TXID, 5_000), |p| {
            synced.borrow_mut().push(p.to_path_buf());
            Ok(())
        });
        let found = load_attempt(root, VAULT, "p1");
        let _ = std::fs::remove_dir_all(root);
        assert!(probed.is_ok(), "{probed:?}");
        assert!(recorded.is_ok(), "{recorded:?}");
        let cwd = std::env::current_dir().unwrap().canonicalize().unwrap();
        assert!(synced.into_inner().contains(&cwd));
        assert!(matches!(found, Ok(Some(_))), "{found:?}");
    }

    #[test]
    fn a_second_send_is_refused_after_a_crash_right_after_the_record() {
        // A crash keeps a directory made by the call only if its parent was synced after it was
        // made. Model that crash after the first record, then try the same send again.
        let dir = vaults();
        let made = attempts_dir(&dir, VAULT);
        assert!(!made.exists());
        let synced = RefCell::new(Vec::<PathBuf>::new());
        record_attempt_with(&dir, &attempt(TXID, 5_000), |p| {
            synced.borrow_mut().push(p.to_path_buf());
            Ok(())
        })
        .unwrap();
        if !synced.into_inner().contains(&dir.join(VAULT)) {
            std::fs::remove_dir_all(&made).unwrap();
        }

        let second = Fake::new();
        let r = go(&dir, proposal("ready"), &second);
        assert!(matches!(r, SendResult::Unsettled { .. }), "{r:?}");
        assert!(!second.ran("broadcast"), "no second transaction");
    }

    #[test]
    fn a_parent_that_cannot_be_synced_refuses_before_any_record_is_written() {
        let dir = vaults();
        let leaf = attempts_dir(&dir, VAULT);
        let r = record_attempt_with(&dir, &attempt(TXID, 5_000), |p| {
            if p == leaf {
                Ok(())
            } else {
                Err(std::io::Error::other("no fsync here"))
            }
        });
        assert!(matches!(r, Err(RecordError::Io(_))), "{r:?}");
        assert!(load_attempt(&dir, VAULT, "p1").unwrap().is_none());
    }

    #[test]
    fn the_probe_makes_a_new_record_directory_durable_in_its_parent() {
        let dir = vaults();
        let synced = RefCell::new(Vec::<PathBuf>::new());
        probe_record_dir_with(&dir, VAULT, |p| {
            synced.borrow_mut().push(p.to_path_buf());
            Ok(())
        })
        .unwrap();
        assert!(synced.into_inner().contains(&dir.join(VAULT)));
    }

    // ---- the doors --------------------------------------------------------------------------

    /// The broadcast has few doors, and each is named here. A new caller of the tool that
    /// broadcasts, anywhere in this crate, fails this until someone decides it belongs.
    #[test]
    fn the_broadcast_tool_has_only_the_known_callers() {
        fn walk(dir: &Path, needle: &str, out: &mut Vec<(String, usize)>) {
            for entry in std::fs::read_dir(dir).unwrap().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    walk(&path, needle, out);
                } else if path.extension().and_then(|e| e.to_str()) == Some("rs") {
                    let n = std::fs::read_to_string(&path)
                        .unwrap()
                        .matches(needle)
                        .count();
                    if n > 0 {
                        out.push((path.file_name().unwrap().to_string_lossy().into_owned(), n));
                    }
                }
            }
        }
        let scan = |needle: &str| -> Vec<(String, usize)> {
            let mut found = Vec::new();
            walk(
                &Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
                needle,
                &mut found,
            );
            found.sort();
            found
        };
        // `send.rs`: ONE call into the failover broadcast, which every send goes through (the
        // coordinator's and the local bridge's, both through `send_with`, and the operator's
        // command line). `lightclient.rs`: the one
        // single-attempt call, made by that broadcast alone. This file names the calls only inside
        // this test, assembled from parts.
        let call = ["lightclient", "::broadcast("].concat();
        assert_eq!(scan(&call), vec![("send.rs".to_string(), 1)]);
        let call = ["pczt", "::send_on("].concat();
        assert_eq!(scan(&call), vec![("lightclient.rs".to_string(), 1)]);
        // `send.rs`: the definition, the operator's two command-line sends and the test that pins
        // the bytes it hands the tool. `send_record.rs` and `server.rs`: the coordinator's and the
        // local bridge's step, each called by `send_with` only after the record exists.
        let call = ["broadcast", "_signed("].concat();
        assert_eq!(
            scan(&call),
            vec![
                ("send.rs".to_string(), 4),
                ("send_record.rs".to_string(), 1),
                ("server.rs".to_string(), 1)
            ]
        );
        // The sends that keep no record are named, imported or called (an alias included) from the
        // operator's command line only, and the scan must find them there.
        for f in ["orchestrate_send", "net_orchestrate_send"] {
            let name = [f, "_untracked"].concat();
            let found = scan(&name);
            assert!(
                !found.is_empty()
                    && found
                        .iter()
                        .all(|(file, _)| file == "send.rs" || file == "main.rs"),
                "{name} {found:?}"
            );
        }
    }

    #[test]
    fn settling_is_decided_by_the_chain_and_the_expiry() {
        let a = attempt(TXID, 1_000);
        assert_eq!(settle(&a, &view(900, &[TXID])), Settlement::Mined);
        // Mined wins even past the expiry.
        assert_eq!(settle(&a, &view(9_000, &[TXID])), Settlement::Mined);
        assert_eq!(settle(&a, &view(900, &[])), Settlement::StillPossible);
        assert_eq!(
            settle(&a, &view(1_000 + u64::from(REORG_MARGIN), &[])),
            Settlement::StillPossible
        );
        assert_eq!(
            settle(&a, &view(1_000 + u64::from(REORG_MARGIN) + 1, &[])),
            Settlement::Dead { by_epoch: false }
        );
        // A wallet that reports no tip is not past anything.
        assert_eq!(settle(&a, &view(0, &[])), Settlement::StillPossible);
        // Another transaction being mined is not this one.
        assert_eq!(settle(&a, &view(900, &[TXID2])), Settlement::StillPossible);
        // No expiry: never dead.
        assert_eq!(
            settle(&attempt(TXID, 0), &view(u64::MAX, &[])),
            Settlement::StillPossible
        );
    }

    // ---- The epoch cap (#638). Tables with a later row are the tests' own (`epoch::test_table`).

    use crate::epoch::test_table::{A, NU7, ONE_ROW, WITH_NEXT};

    use konclave_seal::epochs::{NU6_3, REORG_MARGIN};

    fn on(branch: u32, expiry: u32) -> Attempt {
        Attempt {
            branch_id: Some(branch),
            ..attempt(TXID, expiry)
        }
    }

    #[test]
    fn an_attempt_record_without_a_branch_has_an_unknown_one_not_nu6_3() {
        // A record an older build wrote: every field but the branch.
        let old = format!(
            r#"{{"proposal_id":"p1","vault_id":"{VAULT}","txid":"{TXID}","sighash":"{}","signatures":["{}"],"expiry_height":5000,"recorded_at_unix":1000}}"#,
            "ab".repeat(32),
            "cd".repeat(64)
        );
        let a = parse_attempt(&old).expect("an old record still reads");
        assert_eq!(a.branch_id, None, "absent is unknown, never NU6.3");
        // And one that names its branch keeps it, through the file it is written to.
        let dir = vaults();
        record_attempt(&dir, &on(NU7, 5_000)).unwrap();
        assert_eq!(
            load_attempt(&dir, VAULT, "p1").unwrap().unwrap().branch_id,
            Some(NU7)
        );
    }

    /// On mainnet's own table, even with the cap on, a scheduled upgrade the build has not seen does not
    /// end an NU7 attempt: it stays possible until its own expiry, so its proposal is not resent.
    #[test]
    fn on_mainnet_a_scheduled_upgrade_does_not_settle_an_nu7_attempt_as_dead() {
        const NU8_HEIGHT: u32 = 3_685_000;
        const CROSSING_EXPIRY: u32 = 3_836_160;
        for tip in [NU8_HEIGHT + 100, NU8_HEIGHT + 10_000, CROSSING_EXPIRY] {
            assert_eq!(
                settle_with(
                    &on(NU7, CROSSING_EXPIRY),
                    &view(u64::from(tip), &[]),
                    &MAINNET,
                    true
                ),
                Settlement::StillPossible,
                "tip {tip}"
            );
        }
        let past = u64::from(CROSSING_EXPIRY) + u64::from(REORG_MARGIN) + 1;
        assert_eq!(
            settle_with(&on(NU7, CROSSING_EXPIRY), &view(past, &[]), &MAINNET, true),
            Settlement::Dead { by_epoch: false }
        );
    }

    /// A record with no branch, on a coordinator that has the cap on and an engine on the later
    /// upgrade (a rollback and a return, #522): it is NOT capped at the earlier upgrade. A transaction
    /// that may be on the later branch and still mineable is not declared dead at A + margin.
    #[test]
    fn a_record_with_no_branch_is_never_dead_by_epoch() {
        let mut unknown = attempt(TXID, A + 300);
        unknown.branch_id = None;
        let v = view(u64::from(A) + 150, &[]);
        assert_eq!(
            settle_with(&unknown, &v, &WITH_NEXT, true),
            Settlement::StillPossible
        );
        // The same record WITH its branch is capped, so it is the missing branch that decides.
        assert_eq!(
            settle_with(&on(NU6_3, A + 300), &v, &WITH_NEXT, true),
            Settlement::Dead { by_epoch: true }
        );
        // And an unknown branch still dies by its expiry plus the margin, as it always did.
        let late = view(u64::from(A) + 300 + u64::from(REORG_MARGIN) + 1, &[]);
        assert_eq!(
            settle_with(&unknown, &late, &WITH_NEXT, true),
            Settlement::Dead { by_epoch: false }
        );
    }

    #[test]
    fn settle_is_what_it_was_with_no_later_row() {
        // The oracle is the rule as it was before the table moved (`tip > expiry + 10`, never dead
        // without an expiry), written out with its own literal, over a sweep of expiries and tips.
        let expiries = [
            0u32,
            1,
            999,
            1_000,
            5_000,
            3_428_183,
            3_500_041,
            4_000_000,
            u32::MAX,
        ];
        let tips = [
            0u64,
            1,
            999,
            1_010,
            1_011,
            5_009,
            5_010,
            5_011,
            3_500_000,
            3_500_051,
            9_000_000,
            u64::from(u32::MAX),
            u64::MAX,
        ];
        for &e in &expiries {
            for &t in &tips {
                for cap_on in [false, true] {
                    for scanned in [None, Some(0), Some(t)] {
                        let v = WalletView {
                            tip: t,
                            mined: vec![],
                            scanned,
                        };
                        let want = if e != 0 && t > u64::from(e) + 10 {
                            Settlement::Dead { by_epoch: false }
                        } else {
                            Settlement::StillPossible
                        };
                        assert_eq!(
                            settle_with(&attempt(TXID, e), &v, &ONE_ROW, cap_on),
                            want,
                            "expiry {e}, tip {t}, cap {cap_on}, scanned {scanned:?}"
                        );
                    }
                }
            }
        }
        // The live entry point agrees, whatever the switch (the table it reads has no later row).
        assert_eq!(
            settle(&attempt(TXID, 1_000), &view(1_011, &[])),
            Settlement::Dead { by_epoch: false }
        );
    }

    #[test]
    fn dead_by_epoch_needs_the_cap_on_and_a_scanned_height_past_the_margin() {
        let crossing = on(NU6_3, A + 34_560);
        let m = REORG_MARGIN;
        let seen = |tip: u64, scanned: Option<u64>| WalletView {
            tip,
            mined: vec![],
            scanned,
        };
        let go = |v: &WalletView, cap: bool| settle_with(&crossing, v, &WITH_NEXT, cap);
        let a = u64::from(A);
        // Cap off (the boot check did not confirm A): today's rule, held until the expiry.
        assert_eq!(go(&seen(a + 5_000, None), false), Settlement::StillPossible);
        // Cap on, scan margin: the tip must be SCAN_MARGIN past the margin.
        let edge = a - 1 + u64::from(m) + u64::from(SCAN_MARGIN);
        assert_eq!(go(&seen(edge, None), true), Settlement::StillPossible);
        assert_eq!(
            go(&seen(edge + 1, None), true),
            Settlement::Dead { by_epoch: true }
        );
        // An exposed scanned height replaces the margin; a scan behind the tip gives no verdict.
        assert_eq!(
            go(&seen(a + 5_000, Some(a - 1 + u64::from(m))), true),
            Settlement::StillPossible
        );
        assert_eq!(
            go(&seen(a + 5_000, Some(a + u64::from(m))), true),
            Settlement::Dead { by_epoch: true }
        );
        // The scanned height cannot be ahead of the tip it was read with.
        assert_eq!(
            go(&seen(a, Some(a + 5_000)), true),
            Settlement::StillPossible
        );
        // An attempt on the later branch is not capped by the earlier upgrade.
        let later = on(NU7, A + 100);
        assert_eq!(
            settle_with(&later, &seen(a + 50, None), &WITH_NEXT, true),
            Settlement::StillPossible
        );
        // An ordinary attempt that simply expired is dead by expiry, as always.
        let plain = on(NU6_3, A - 20);
        assert_eq!(
            settle_with(
                &plain,
                &seen(a - 20 + u64::from(m) + 1, None),
                &WITH_NEXT,
                true
            ),
            Settlement::Dead { by_epoch: false }
        );
        // Mined wins over everything.
        let mut v = seen(a + 5_000, None);
        v.mined = vec![TXID.into()];
        assert_eq!(go(&v, true), Settlement::Mined);
    }

    #[test]
    fn a_table_and_an_engine_that_disagree_never_give_dead_by_epoch() {
        use crate::epoch::{check_cap, Cap};
        let crossing = on(NU6_3, A + 34_560);
        let v = view(u64::from(A) + 1_000, &[]);
        for (engine, expect) in [
            (Some(A), Settlement::Dead { by_epoch: true }),
            (Some(A + 1), Settlement::StillPossible),
            (Some(A - 1), Settlement::StillPossible),
            (None, Settlement::StillPossible),
        ] {
            let cap = check_cap(&WITH_NEXT, engine) == Cap::On;
            assert_eq!(
                settle_with(&crossing, &v, &WITH_NEXT, cap),
                expect,
                "{engine:?}"
            );
        }
    }

    #[test]
    fn an_attempt_overtaken_by_an_upgrade_is_archived_and_the_send_stops_for_a_new_signature() {
        let dir = vaults();
        record_attempt(&dir, &on(NU6_3, A + 34_560)).unwrap();
        let mut f = Fake::new();
        f.rules = Some((WITH_NEXT, true));
        f.view = Ok(view(u64::from(A) + 1_000, &[]));
        let r = go(&dir, proposal("ready"), &f);
        // A crossing's funds stay reserved by the wallet until its expiry: the screen is told when.
        assert!(
            matches!(r, SendResult::NeedsNewSignature { held_until: Some(e) } if e == A + 34_560),
            "{r:?}"
        );
        assert!(
            !f.ran("prepare"),
            "nothing was built: the new signature is asked for knowingly"
        );
        assert!(
            load_attempt(&dir, VAULT, "p1").unwrap().is_none(),
            "archived"
        );
        let kept = std::fs::read_dir(attempts_dir(&dir, VAULT))
            .unwrap()
            .flatten()
            .any(|e| e.file_name().to_string_lossy().contains(".expired-"));
        assert!(kept, "kept as a trail");
        // Pressing Send again builds the new transaction.
        let again = go(&dir, proposal("ready"), &f);
        assert!(matches!(again, SendResult::Sent { .. }), "{again:?}");
    }

    /// Past its deadline, a payment whose attempt was overtaken by an upgrade reads expired: it is
    /// proposed again, not signed again.
    #[test]
    fn an_attempt_overtaken_by_an_upgrade_past_the_deadline_reads_expired() {
        let dir = vaults();
        record_attempt(&dir, &on(NU6_3, A + 34_560)).unwrap();
        let mut f = Fake::new();
        f.rules = Some((WITH_NEXT, true));
        f.view = Ok(view(u64::from(A) + 1_000, &[]));
        let r = go_dated(&dir, Some(1_000), 2_000, &f);
        assert!(
            matches!(&r, SendResult::NotReady { state } if state == "expired"),
            "{r:?}"
        );
        assert!(!f.ran("prepare") && !f.ran("broadcast"));
    }

    #[test]
    fn an_ordinary_attempt_overtaken_by_an_upgrade_holds_no_funds() {
        let dir = vaults();
        // Signed under NU6.3, its expiry just behind the tip: not dead by expiry (inside the margin),
        // dead because the upgrade came, and the wallet already freed its funds (the expiry passed).
        record_attempt(&dir, &on(NU6_3, A + 119)).unwrap();
        let mut f = Fake::new();
        f.rules = Some((WITH_NEXT, true));
        f.view = Ok(view(u64::from(A) + 120, &[]));
        let r = go(&dir, proposal("ready"), &f);
        assert!(
            matches!(r, SendResult::NeedsNewSignature { held_until: None }),
            "{r:?}"
        );
    }

    /// The wallet keeps the note reserved while `expiry >= tip + 1`: at the tip itself it is free, one
    /// block ahead it is held. A saturating tip wraps nothing, and an attempt with no expiry is never
    /// declared dead by an upgrade (the wallet would hold its note for ever).
    #[test]
    fn funds_are_held_until_the_expiry_is_reached() {
        for (expiry, tip, held) in [
            (A + 120, A + 120, false),
            (A + 121, A + 120, true),
            (A + 119, A + 120, false),
        ] {
            let dir = vaults();
            record_attempt(&dir, &on(NU6_3, expiry)).unwrap();
            let mut f = Fake::new();
            f.rules = Some((WITH_NEXT, true));
            f.view = Ok(view(u64::from(tip), &[]));
            let r = go(&dir, proposal("ready"), &f);
            let SendResult::NeedsNewSignature { held_until } = r else {
                panic!("{expiry}/{tip}: {r:?}")
            };
            assert_eq!(held_until.is_some(), held, "expiry {expiry}, tip {tip}");
        }
        // No expiry: held for ever by the wallet, so not dead by an upgrade at any tip.
        let v = view(u64::from(A) + 500, &[]);
        assert_eq!(
            settle_with(&on(NU6_3, 0), &v, &WITH_NEXT, true),
            Settlement::StillPossible
        );
        let dir = vaults();
        record_attempt(&dir, &on(NU6_3, 0)).unwrap();
        let mut f = Fake::new();
        f.rules = Some((WITH_NEXT, true));
        f.view = Ok(v);
        let r = go(&dir, proposal("ready"), &f);
        assert!(matches!(r, SendResult::Unsettled { .. }), "{r:?}");
        // A tip at the top of the range does not overflow anything.
        let dir = vaults();
        record_attempt(&dir, &on(NU6_3, A + 5)).unwrap();
        let mut f = Fake::new();
        f.rules = Some((WITH_NEXT, true));
        f.view = Ok(view(u64::MAX, &[]));
        let r = go(&dir, proposal("ready"), &f);
        assert!(
            matches!(r, SendResult::Sent { .. } | SendResult::NotReady { .. }),
            "{r:?}"
        );
    }

    /// A proposal that expired while its attempt was dead by the upgrade is not told its approval
    /// stands: it falls to the state check, as a dead attempt always did.
    #[test]
    fn an_expired_proposal_overtaken_by_an_upgrade_is_not_told_to_sign_again() {
        let dir = vaults();
        record_attempt(&dir, &on(NU6_3, A + 34_560)).unwrap();
        let mut f = Fake::new();
        f.rules = Some((WITH_NEXT, true));
        f.view = Ok(view(u64::from(A) + 1_000, &[]));
        let r = go(&dir, proposal("expired"), &f);
        assert!(
            matches!(&r, SendResult::NotReady { state } if state == "expired"),
            "{r:?}"
        );
        assert!(!f.ran("prepare"));
        assert!(
            load_attempt(&dir, VAULT, "p1").unwrap().is_none(),
            "still archived"
        );
    }

    /// While the attempt can still be mined the held answer names the block the cap gives, not an
    /// expiry weeks past the upgrade.
    #[test]
    fn the_unsettled_answer_names_the_last_height_it_can_be_mined_at() {
        let dir = vaults();
        record_attempt(&dir, &on(NU6_3, A + 34_560)).unwrap();
        let mut f = Fake::new();
        f.rules = Some((WITH_NEXT, true));
        f.view = Ok(view(u64::from(A) - 5, &[]));
        let r = go(&dir, proposal("ready"), &f);
        let SendResult::Unsettled { why } = r else {
            panic!("{r:?}")
        };
        assert!(why.ends_with(&format!("height {}", A - 1)), "{why}");
        // With the cap off it is the expiry, as before.
        f.rules = Some((WITH_NEXT, false));
        let r = go(&dir, proposal("ready"), &f);
        let SendResult::Unsettled { why } = r else {
            panic!("{r:?}")
        };
        assert!(why.ends_with(&format!("height {}", A + 34_560)), "{why}");
    }

    #[test]
    fn a_live_send_that_no_seat_signed_and_cannot_seal_prepares_nothing() {
        let sc: SendConfig = serde_json::from_value(serde_json::json!({
            "devtool": "/nonexistent/devtool", "wallet_dir": "/w", "lightwalletd": "zec.rocks:443",
            "account": "acc", "konclave_signer": "/nonexistent/signer", "frostd": "/x",
            "frost_client": "/x", "members": [], "threshold": 2, "group": "g",
            "frostd_cert": "c", "frostd_key": "k", "server_url": "s",
            "work_dir": "/nonexistent/work",
        }))
        .unwrap();
        let plan = SpendPlan::Payment {
            to: "utest1x".into(),
            value_zat: 1000,
            memo: None,
        };
        let refused = Err(crate::helper::UnsealedRefused);
        let live = LiveSend {
            sc: &sc,
            plan: Some(&plan),
            relay_base: "https://relay.test",
            room: "room",
            recipients: &refused,
            max_polls: 1,
            vault_id: VAULT,
            vaults_dir: Path::new("/nonexistent/vaults"),
            clock: crate::helper::now_secs,
        };
        let err = live.prepare().unwrap_err().to_string();
        assert!(err.contains("unsealed"), "{err}");
    }

    /// A live send reads the deadline on the coordinator's clock, not the machine's.
    #[test]
    fn a_live_send_reads_the_deadline_on_the_coordinators_clock() {
        let sc: SendConfig = serde_json::from_value(serde_json::json!({
            "devtool": "/nonexistent/devtool", "wallet_dir": "/w", "lightwalletd": "zec.rocks:443",
            "account": "acc", "konclave_signer": "/nonexistent/signer", "frostd": "/x",
            "frost_client": "/x", "members": [], "threshold": 2, "group": "g",
            "frostd_cert": "c", "frostd_key": "k", "server_url": "s",
            "work_dir": "/nonexistent/work",
        }))
        .unwrap();
        let refused = Err(crate::helper::UnsealedRefused);
        let live = LiveSend {
            sc: &sc,
            plan: None,
            relay_base: "https://relay.test",
            room: "room",
            recipients: &refused,
            max_polls: 1,
            vault_id: VAULT,
            vaults_dir: Path::new("/nonexistent/vaults"),
            clock: || 1_234,
        };
        assert_eq!(live.clock_unix(), 1_234);
    }
}
