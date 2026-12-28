//! The local HTTP bridge (ADR-0004): serves the UI bundle and a small JSON API,
//! bound to **`127.0.0.1` only**. This is not a network service - it is a local daemon
//! that a same-machine UI (browser today, a packaged webview tomorrow) talks to.
//!
//! Design for testability: [`handle`] is a pure dispatch - `(method, path, deps) →
//! Response` - with no socket. The socket loop in [`serve`] is a thin wrapper. Wallet
//! reads sit behind [`WalletReader`] so handlers can be tested (and failure-tested)
//! without spawning any external tool.
//!
//! The API never exposes secrets: only public vault material and local bookkeeping,
//! exactly as the [`crate::store`] discipline requires.

use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::money::Zatoshis;
use crate::store::{ProposalKind, ProposalRecord, Store, VaultRecord};
use crate::wallet::{self, Balance, ChainInfo};

/// Read-only view of the on-chain wallet, abstracted so handlers are unit-testable
/// (and failure-testable) without spawning `zcash-devtool`.
pub trait WalletReader {
    fn info(&self) -> Result<ChainInfo, String>;
    fn balance(&self) -> Result<Balance, String>;
    /// Txids the wallet has recorded as **mined** - the source that lets reconciliation promote a
    /// locally-`Sent` proposal to `Confirmed` (§8). Defaults to empty so a reader without a tx
    /// history is still valid (the balance-based invalidation half does not need it).
    fn confirmed_txids(&self) -> Result<Vec<String>, String> {
        Ok(Vec::new())
    }
    /// The vault's full on-chain transaction history (newest first) for the history/add-funds view.
    /// Defaults to empty so a reader without a tx history is still valid; `LiveWallet` overrides it.
    fn transactions(&self) -> Result<Vec<crate::wallet::WalletTx>, String> {
        Ok(Vec::new())
    }
}

/// The live reader: drives `zcash-devtool` via the tested [`crate::wallet`] wrappers.
pub struct LiveWallet {
    pub devtool: PathBuf,
    pub wallet_dir: String,
    pub server: String,
}

impl WalletReader for LiveWallet {
    fn info(&self) -> Result<ChainInfo, String> {
        wallet::get_info(&self.devtool, &self.wallet_dir, &self.server).map_err(|e| e.to_string())
    }
    fn balance(&self) -> Result<Balance, String> {
        wallet::balance(&self.devtool, &self.wallet_dir).map_err(|e| e.to_string())
    }
    fn confirmed_txids(&self) -> Result<Vec<String>, String> {
        wallet::list_confirmed_txids(&self.devtool, &self.wallet_dir).map_err(|e| e.to_string())
    }
    fn transactions(&self) -> Result<Vec<crate::wallet::WalletTx>, String> {
        wallet::list_transactions(&self.devtool, &self.wallet_dir).map_err(|e| e.to_string())
    }
}

/// Everything a request needs. Owns the wallet reader (optional: live balance is only
/// available when the tool paths are configured) and knows where the DB and web bundle
/// live.
pub struct Config {
    pub web_dir: PathBuf,
    pub db_path: String,
    pub wallet: Option<Box<dyn WalletReader>>,
    /// The FROST ceremony config, present only when the send path is wired (`--ceremony`).
    pub ceremony: Option<crate::send::SendConfig>,
    /// In-memory per-vault unlock throttle (audit L1): `vault_id -> (recent fails, window
    /// start unix)`. Loopback-only defense-in-depth so a wrong passphrase cannot be retried
    /// without bound, on top of the session token (C1) and the memory-hard KDF cost.
    pub unlock_throttle: std::sync::Mutex<std::collections::HashMap<String, (u32, i64)>>,
    /// L2: when set, the DB is opened with SQLCipher under this key (from the OS keychain),
    /// so vault metadata + the UFVK are encrypted at rest. `None` = plaintext (legacy/default).
    pub db_key: Option<zeroize::Zeroizing<[u8; 32]>>,
    /// The blind mailbox (konclave.xyz network transport). In-memory, opaque messages only -
    /// it moves ciphertext/public FROST material between devices and cannot read either.
    pub relay: crate::relay::RelayState,
}

impl Config {
    /// Build a Config with an empty unlock throttle. Prefer this over the struct literal so
    /// callers do not have to know about the throttle field.
    pub fn new(
        web_dir: PathBuf,
        db_path: String,
        wallet: Option<Box<dyn WalletReader>>,
        ceremony: Option<crate::send::SendConfig>,
    ) -> Config {
        Config {
            web_dir,
            db_path,
            wallet,
            ceremony,
            unlock_throttle: std::sync::Mutex::new(std::collections::HashMap::new()),
            db_key: None,
            relay: crate::relay::RelayState::new(),
        }
    }

    /// Encrypt the local DB at rest (audit L2): subsequent opens use SQLCipher under `key`.
    pub fn with_db_key(mut self, key: [u8; 32]) -> Config {
        self.db_key = Some(zeroize::Zeroizing::new(key));
        self
    }
}

/// A fully-formed HTTP response, independent of the transport.
pub struct Response {
    pub status: u16,
    pub content_type: String,
    pub body: Vec<u8>,
    /// Extra response headers (name, value). Security headers ride here (#268).
    pub headers: Vec<(String, String)>,
}

impl Response {
    fn json(status: u16, value: &serde_json::Value) -> Response {
        Response {
            status,
            content_type: "application/json; charset=utf-8".into(),
            body: serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec()),
            headers: Vec::new(),
        }
    }
    fn text(status: u16, ct: &str, body: Vec<u8>) -> Response {
        Response {
            status,
            content_type: ct.into(),
            body,
            headers: Vec::new(),
        }
    }
}

// ---- DTOs (public material only; amounts carried as both zat and ZEC string) ----

#[derive(Serialize)]
struct MemberDto {
    name: String,
    pubkey: String,
}

#[derive(Serialize)]
struct VaultDto {
    id: String,
    name: String,
    threshold: u16,
    total: u16,
    /// Member count (kept for compatibility); the real member entities are in `member_list`.
    members: u16,
    member_list: Vec<MemberDto>,
    group_pubkey: String,
    orchard_address: String,
    /// The Unified Full Viewing Key decrypts the vault's entire transaction graph and every
    /// incoming memo (the payslips). The UI never needs the raw key, so it is NEVER served
    /// over the bridge (SECURITY_AUDIT M1) - kept in the struct only for internal use.
    #[serde(skip)]
    #[allow(dead_code)]
    ufvk: String,
    server_url: Option<String>,
    /// Whether the vault is passphrase-protected (the UI prompts for the word on entry).
    locked: bool,
}

impl From<VaultRecord> for VaultDto {
    fn from(v: VaultRecord) -> Self {
        VaultDto {
            id: v.id,
            name: v.name,
            threshold: v.quorum.threshold,
            total: v.quorum.total,
            members: v.quorum.total,
            member_list: Vec::new(),
            group_pubkey: v.group_pubkey,
            orchard_address: v.orchard_address,
            ufvk: v.ufvk,
            server_url: v.server_url,
            locked: false,
        }
    }
}

#[derive(Serialize)]
struct ProposalDto {
    id: String,
    vault_id: String,
    kind: &'static str,
    state: String,
    proposer: String,
    value_zat: u64,
    value_zec: String,
    memo: Option<String>,
    to_address: Option<String>,
    /// Whether the destination is transparent (public) - drives the UI warning.
    is_public: bool,
    expiry_unix: Option<i64>,
    txid: Option<String>,
    /// Unix seconds when the proposal was created - the real date the UI renders.
    created_at: Option<i64>,
    approvals: Vec<String>,
    refusals: Vec<String>,
    approvals_count: usize,
    /// How many outputs the proposal pays (1 for a payment, the line count for a payroll), which
    /// is what the fee estimate takes (#1017). `None` when it cannot be read: a consumer must
    /// treat that as unknown, never as 1.
    destinations: Option<usize>,
    /// Each member's stance, in the shape the coordinator answers with (#575), so the app reads one
    /// shape and never compares names. The bridge is the device and records names only: no roster
    /// here, so a row per member who voted, every one counted.
    stances: Vec<crate::write_auth::Stance>,
    /// This payment's send is on record and not settled, so it may already be on the network (the
    /// record is written before the broadcast, and the proposal can fail to be marked sent after).
    /// Absent when nothing is held. Read from the record files only: no GET asks the wallet.
    #[serde(skip_serializing_if = "Option::is_none")]
    send_pending: Option<PendingSendDto>,
}

/// What the screen is told about a held send: the transaction to look for, or that the record
/// cannot be read (then there is no txid to show).
#[derive(Serialize)]
struct PendingSendDto {
    txid: Option<String>,
    unreadable: bool,
    /// The directory of records cannot be read (not one record): the device cannot rule a send out.
    directory: bool,
}

impl From<&crate::send_record::PendingSend> for PendingSendDto {
    fn from(p: &crate::send_record::PendingSend) -> Self {
        PendingSendDto {
            txid: p.txid.clone(),
            unreadable: p.unreadable,
            directory: p.directory,
        }
    }
}

impl ProposalDto {
    /// The ONE constructor: `destinations` is read from the store, where a payroll's lines live,
    /// so no handler can produce a payroll without its count (#1017). A payment pays one output;
    /// a payroll's count is its saved lines, and a payroll whose lines cannot be read (or has
    /// none) is `None`, which a consumer reads as unknown. `pending` is the vault's held sends, built
    /// once per request by [`pending_for`]: this never reads the record directory itself, so every
    /// handler has to say what it knows about held sends (a creation says there are none).
    fn with_store(p: ProposalRecord, store: &Store, pending: &crate::send_record::HeldMap) -> Self {
        let destinations = match p.kind {
            ProposalKind::Payment => Some(1),
            ProposalKind::Payroll => store
                .get_payroll_lines(&p.id)
                .ok()
                .map(|l| l.len())
                .filter(|n| *n > 0),
        };
        let kind = match p.kind {
            ProposalKind::Payment => "payment",
            ProposalKind::Payroll => "payroll",
        };
        let is_public = p
            .to_address
            .as_deref()
            .map(|a| crate::validation::AddressKind::classify(a).is_public())
            .unwrap_or(false);
        let id = p.id;
        ProposalDto {
            id: id.clone(),
            vault_id: p.vault_id,
            kind,
            state: format!("{:?}", p.state).to_lowercase(),
            proposer: p.proposer,
            value_zat: p.value_total.as_u64(),
            value_zec: p.value_total.to_zec_string(),
            memo: p.memo,
            to_address: p.to_address,
            is_public,
            expiry_unix: p.expiry_unix,
            txid: p.txid,
            created_at: p.created_at,
            approvals_count: p.approvals.len(),
            stances: bridge_stances(&p.approvals, &p.refusals),
            approvals: p.approvals,
            refusals: p.refusals,
            destinations,
            send_pending: pending.get(&id).map(PendingSendDto::from),
        }
    }
}

/// The bridge's votes read through the ONE stance rule (#575): open (the bridge is loopback and IS
/// the device, ADR-0011 amendment), with no roster.
fn bridge_stances(approvals: &[String], refusals: &[String]) -> Vec<crate::write_auth::Stance> {
    use crate::write_auth::{reconcile_votes, stances, Basis};
    let votes = reconcile_votes(&[], approvals, refusals, &[]);
    let basis = Basis {
        roster: &[],
        requires_signatures: false,
        every_write_signed: false,
    };
    stances(&votes, &basis, u16::MAX)
}

#[derive(Serialize)]
struct BalanceDto {
    chain_tip_height: u64,
    total_zat: u64,
    total_zec: String,
    spendable_zat: u64,
    spendable_zec: String,
    pending_zat: u64,
    pending_zec: String,
    orchard_spendable_zat: u64,
    ironwood_spendable_zat: u64,
    sapling_spendable_zat: u64,
    transparent_spendable_zat: u64,
}

impl From<Balance> for BalanceDto {
    fn from(b: Balance) -> Self {
        // Post-NU6.3 the spendable shielded balance includes the Ironwood pool (see
        // Balance::shielded_spendable); leaving Ironwood out reported 0 spendable for every vault
        // funded after the upgrade.
        let spendable = b.shielded_spendable().as_u64()
            + b.sapling_spendable.as_u64()
            + b.transparent_spendable.as_u64();
        // total includes notes not yet spendable (awaiting confirmations).
        let pending = b.total.as_u64().saturating_sub(spendable);
        let zec = |z: u64| {
            Zatoshis::from_u64(z)
                .map(|v| v.to_zec_string())
                .unwrap_or_default()
        };
        BalanceDto {
            chain_tip_height: b.chain_tip_height,
            total_zat: b.total.as_u64(),
            total_zec: b.total.to_zec_string(),
            spendable_zat: spendable,
            spendable_zec: zec(spendable),
            pending_zat: pending,
            pending_zec: zec(pending),
            orchard_spendable_zat: b.orchard_spendable.as_u64(),
            ironwood_spendable_zat: b.ironwood_spendable.as_u64(),
            sapling_spendable_zat: b.sapling_spendable.as_u64(),
            transparent_spendable_zat: b.transparent_spendable.as_u64(),
        }
    }
}

// ---- dispatch (pure; no socket) ----

/// Route a request to a [`Response`]. Pure enough to unit-test every branch.
pub fn handle(cfg: &Config, method: &str, raw_path: &str, body: &[u8]) -> Response {
    // Drop any query string / fragment; keep just the path.
    let path = raw_path.split(['?', '#']).next().unwrap_or(raw_path);
    // Which vault the request targets (?vault=<id>); no selector = the default (first) vault,
    // an explicit unknown id = 404 (see resolve_vault_id, L3).
    let vsel = query_param(raw_path, "vault");
    let vsel = vsel.as_deref();

    // The blind mailbox (konclave.xyz network transport) owns its own GET/POST/HEAD routing.
    // It carries opaque bytes between devices and is intentionally NOT vault-scoped.
    if path.starts_with("/api/relay/") {
        return cfg
            .relay
            .handle(method, path, raw_path, body, now_unix().unwrap_or(0));
    }

    // Writes (state-changing) go through POST.
    if method == "POST" {
        if path == "/api/proposals" {
            return create_proposal(cfg, body, vsel);
        }
        if path == "/api/payroll/preview" {
            return payroll_preview(cfg, body);
        }
        if path == "/api/payroll" {
            return payroll_create(cfg, body, vsel);
        }
        if path == "/api/vault/dkg" {
            return create_vault_dkg_handler(cfg, body);
        }
        if path == "/api/vault/unlock" {
            return vault_unlock(cfg, body, vsel);
        }
        if path == "/api/vault/delete" {
            return vault_delete(cfg, body, vsel);
        }
        if path == "/api/vault/reconcile" {
            return reconcile_handler(cfg, vsel);
        }
        if path == "/api/beneficiaries" {
            return beneficiary_add(cfg, body, vsel);
        }
        if let Some(rest) = path.strip_prefix("/api/beneficiaries/") {
            if let Some(id) = rest.strip_suffix("/delete") {
                return beneficiary_delete(cfg, id);
            }
        }
        if let Some(rest) = path.strip_prefix("/api/proposals/") {
            if let Some(id) = rest.strip_suffix("/approve") {
                return vote_proposal(cfg, id, body, true);
            }
            if let Some(id) = rest.strip_suffix("/refuse") {
                return vote_proposal(cfg, id, body, false);
            }
            if let Some(id) = rest.strip_suffix("/send") {
                return send_proposal(cfg, id, body);
            }
            if let Some(id) = rest.strip_suffix("/settle") {
                return settle_proposal(cfg, id);
            }
        }
        if path.starts_with("/api/") {
            return Response::json(
                404,
                &serde_json::json!({"error": "unknown endpoint", "path": path}),
            );
        }
        return Response::json(405, &serde_json::json!({"error": "method not allowed"}));
    }
    if method != "GET" && method != "HEAD" {
        return Response::json(405, &serde_json::json!({"error": "method not allowed"}));
    }

    match path {
        "/api/health" => Response::json(
            200,
            &serde_json::json!({
                "status": "ok",
                "name": "konclave",
                "version": env!("CARGO_PKG_VERSION"),
            }),
        ),
        "/api/vault" => api_vault(cfg, vsel),
        "/api/vaults" => api_vaults(cfg),
        "/api/proposals" => api_proposals(cfg, vsel),
        "/api/ledger" => api_ledger(cfg, vsel),
        "/api/ledger.csv" => api_ledger_csv(cfg, vsel),
        "/api/beneficiaries" => api_beneficiaries(cfg, vsel),
        "/api/balance" => api_balance(cfg),
        "/api/transactions" => api_transactions(cfg),
        p if p.starts_with("/api/proposals/") => {
            api_proposal_one(cfg, p.strip_prefix("/api/proposals/").unwrap())
        }
        p if p.starts_with("/api/") => Response::json(
            404,
            &serde_json::json!({"error": "unknown endpoint", "path": p}),
        ),
        _ => serve_static(&cfg.web_dir, path),
    }
}

fn open_store(cfg: &Config) -> Result<Store, Response> {
    let opened = match &cfg.db_key {
        Some(key) => Store::open_keyed(&cfg.db_path, key), // L2: encrypted at rest (SQLCipher)
        None => Store::open(&cfg.db_path),
    };
    let store = opened.map_err(|e| {
        Response::json(
            500,
            &serde_json::json!({"error": "store", "detail": e.to_string()}),
        )
    })?;
    // Enforce time-based proposal expiry on every read (no background job needed).
    sweep_expiry(cfg, &store);
    Ok(store)
}

/// Expire what is past its deadline: an `awaiting` proposal, and a `ready` one unless its send is on
/// record and not settled (it stays held, reserving its funds, until the network is checked). The
/// held set is the one the screen and the reconcile read ([`held_payments`]). When it cannot be
/// read, only `awaiting` proposals expire: a payment whose send may have left keeps its state.
fn sweep_expiry(cfg: &Config, store: &Store) {
    let now = now_unix().unwrap_or(0);
    let held = held_ids_if_any_due(cfg, store, now);
    let _ = store.expire_due(now, held.as_ref());
}

/// The ids of the payments with a send on record, read only when some `ready` payment is past its
/// expiry, and only in the record folders of the vaults that hold one. `None` when it cannot be read.
fn held_ids_if_any_due(
    cfg: &Config,
    store: &Store,
    now: i64,
) -> Option<std::collections::HashSet<String>> {
    use std::collections::{HashMap, HashSet};
    let due = store.vaults_with_ready_past_expiry(now).ok()?;
    if due.is_empty() {
        return Some(HashSet::new());
    }
    let due_dirs: HashSet<String> = due
        .iter()
        .map(|v| crate::helper::proposal_file_stem(v))
        .collect();
    // Per directory, not per vault: two vault ids can file under one name, so every vault filed
    // under a folder that holds an overdue payment is read, and no other. Only ids and states are
    // needed, so the votes are not read.
    let mut by_dir: HashMap<String, Vec<ProposalRecord>> = HashMap::new();
    for v in store.list_vaults().ok()? {
        let dir = crate::helper::proposal_file_stem(&v.id);
        if !due_dirs.contains(&dir) {
            continue;
        }
        let all = store.list_proposal_heads(&v.id).ok()?;
        by_dir
            .entry(dir)
            .or_default()
            .extend(all.into_iter().filter(|r| r.vault_id == v.id));
    }
    let records = send_records_dir(cfg);
    let mut held = HashSet::new();
    for (dir, all) in &by_dir {
        held.extend(held_payments(&records, dir, all).into_keys());
    }
    Some(held)
}

/// Read a query-string parameter (`?key=value`) from a raw request path.
fn query_param(raw_path: &str, key: &str) -> Option<String> {
    let q = raw_path.split('?').nth(1)?;
    let q = q.split('#').next().unwrap_or(q);
    q.split('&').find_map(|pair| {
        let mut it = pair.splitn(2, '=');
        (it.next() == Some(key)).then(|| it.next().unwrap_or("").to_string())
    })
}

/// Which vault a request operates on: the requested `want` if it exists on this device,
/// else the first known vault. `Ok(None)` when there are no vaults at all. This is what
/// isolates each vault's data (proposals, ledger, people) instead of always the first.
fn resolve_vault_id(store: &Store, want: Option<&str>) -> Result<Option<String>, Response> {
    let vaults = store.list_vaults().map_err(|e| {
        Response::json(
            500,
            &serde_json::json!({"error": "store", "detail": e.to_string()}),
        )
    })?;
    if let Some(w) = want {
        return match vaults.iter().find(|v| v.id == w) {
            Some(v) => Ok(Some(v.id.clone())),
            // An explicit ?vault=<id> that doesn't exist is a 404 - never silently fall back
            // to the first vault (SECURITY_AUDIT L3), which could land a write on the wrong one.
            None => Err(Response::json(
                404,
                &serde_json::json!({"error": "unknown vault", "detail": "no vault with that id on this device"}),
            )),
        };
    }
    // No selector → the device's default (first) vault.
    Ok(vaults.into_iter().next().map(|v| v.id))
}

/// The selected vault (`?vault=<id>`, else the first). `{ "vault": null }` when none.
fn api_vault(cfg: &Config, want: Option<&str>) -> Response {
    let store = match open_store(cfg) {
        Ok(s) => s,
        Err(r) => return r,
    };
    let vault_id = match resolve_vault_id(&store, want) {
        Ok(Some(id)) => id,
        Ok(None) => return Response::json(200, &serde_json::json!({ "vault": null })),
        Err(r) => return r,
    };
    let record = match store.get_vault(&vault_id) {
        Ok(Some(r)) => r,
        Ok(None) => return Response::json(200, &serde_json::json!({ "vault": null })),
        Err(e) => {
            return Response::json(
                500,
                &serde_json::json!({"error": "store", "detail": e.to_string()}),
            )
        }
    };
    let member_list = store
        .get_vault_members(&record.id)
        .unwrap_or_default()
        .into_iter()
        .map(|m| MemberDto {
            name: m.name,
            pubkey: m.pubkey,
        })
        .collect();
    let locked = store.vault_has_lock(&record.id).unwrap_or(false);
    let mut dto = VaultDto::from(record);
    dto.member_list = member_list;
    dto.locked = locked;
    Response::json(200, &serde_json::json!({ "vault": dto }))
}

/// Every vault known to this device (for the "Meus cofres" home).
fn api_vaults(cfg: &Config) -> Response {
    let store = match open_store(cfg) {
        Ok(s) => s,
        Err(r) => return r,
    };
    match store.list_vaults() {
        Ok(vs) => {
            let vaults: Vec<_> = vs
                .into_iter()
                .map(|record| {
                    let member_list: Vec<MemberDto> = store
                        .get_vault_members(&record.id)
                        .unwrap_or_default()
                        .into_iter()
                        .map(|m| MemberDto {
                            name: m.name,
                            pubkey: m.pubkey,
                        })
                        .collect();
                    let locked = store.vault_has_lock(&record.id).unwrap_or(false);
                    let mut dto = VaultDto::from(record);
                    dto.member_list = member_list;
                    dto.locked = locked;
                    dto
                })
                .collect();
            Response::json(200, &serde_json::json!({ "vaults": vaults }))
        }
        Err(e) => Response::json(
            500,
            &serde_json::json!({"error": "store", "detail": e.to_string()}),
        ),
    }
}

/// Open proposals for the selected vault (empty list when there is no vault).
fn api_proposals(cfg: &Config, want: Option<&str>) -> Response {
    let store = match open_store(cfg) {
        Ok(s) => s,
        Err(r) => return r,
    };
    let vault_id = match resolve_vault_id(&store, want) {
        Ok(Some(id)) => id,
        Ok(None) => return Response::json(200, &serde_json::json!({ "proposals": [] })),
        Err(r) => return r,
    };
    match store.list_open_proposals(&vault_id) {
        Ok(ps) => {
            // Nothing open, nothing to mark: the held sends are not read.
            let pending = if ps.is_empty() {
                Default::default()
            } else {
                match pending_for(cfg, &store, &vault_id) {
                    Ok(m) => m,
                    Err(r) => return r,
                }
            };
            let dtos: Vec<ProposalDto> = ps
                .into_iter()
                .map(|p| ProposalDto::with_store(p, &store, &pending))
                .collect();
            Response::json(200, &serde_json::json!({ "proposals": dtos }))
        }
        Err(e) => Response::json(
            500,
            &serde_json::json!({"error": "store", "detail": e.to_string()}),
        ),
    }
}

/// The full ledger (all proposals, terminal states included) for the selected vault.
fn api_ledger(cfg: &Config, want: Option<&str>) -> Response {
    match load_ledger(cfg, want) {
        Ok(ps) => {
            let store = match open_store(cfg) {
                Ok(s) => s,
                Err(r) => return r,
            };
            let pending = match ps.first() {
                Some(first) => match pending_for(cfg, &store, &first.vault_id) {
                    Ok(m) => m,
                    Err(r) => return r,
                },
                None => Default::default(),
            };
            let dtos: Vec<ProposalDto> = ps
                .into_iter()
                .map(|p| ProposalDto::with_store(p, &store, &pending))
                .collect();
            Response::json(200, &serde_json::json!({ "ledger": dtos }))
        }
        Err(r) => r,
    }
}

/// `GET /api/ledger.csv` - the accountant's export, ITEMIZED: **one row per payment**.
/// A single payment is one row; a payroll of N is **N rows** (one per beneficiary),
/// sharing the document id/state/txid. This is the accounting "entries" (lançamentos) view
/// (temp/REDESENHO_FOLHA.md), not one aggregate line per proposal.
fn api_ledger_csv(cfg: &Config, want: Option<&str>) -> Response {
    const HEADER: &str =
        "documento,data,tipo,estado,proposto_por,aprovadores,beneficiario,valor_zec,memo,destino,txid\n";

    let store = match open_store(cfg) {
        Ok(s) => s,
        Err(r) => return r,
    };
    let vault_id = match resolve_vault_id(&store, want) {
        Ok(Some(id)) => id,
        Ok(None) => return csv_response(HEADER.to_string()),
        Err(r) => return r,
    };
    let proposals = match store.list_all_proposals(&vault_id) {
        Ok(p) => p,
        Err(e) => {
            return Response::json(
                500,
                &serde_json::json!({"error": "store", "detail": e.to_string()}),
            )
        }
    };

    let mut csv = String::from(HEADER);
    for p in proposals {
        let state = format!("{:?}", p.state).to_lowercase();
        let approvers = p.approvals.join(" ");
        let txid = p.txid.clone().unwrap_or_default();
        let date = p.created_at.map(iso_date).unwrap_or_default();
        match p.kind {
            ProposalKind::Payment => {
                push_csv_row(
                    &mut csv,
                    &[
                        &p.id,
                        &date,
                        "pagamento",
                        &state,
                        &p.proposer,
                        &approvers,
                        "",
                        &p.value_total.to_zec_string(),
                        p.memo.as_deref().unwrap_or(""),
                        p.to_address.as_deref().unwrap_or(""),
                        &txid,
                    ],
                );
            }
            ProposalKind::Payroll => {
                let lines = store.get_payroll_lines(&p.id).unwrap_or_default();
                if lines.is_empty() {
                    push_csv_row(
                        &mut csv,
                        &[
                            &p.id,
                            &date,
                            "folha",
                            &state,
                            &p.proposer,
                            &approvers,
                            "",
                            &p.value_total.to_zec_string(),
                            p.memo.as_deref().unwrap_or(""),
                            "",
                            &txid,
                        ],
                    );
                } else {
                    for l in &lines {
                        push_csv_row(
                            &mut csv,
                            &[
                                &p.id,
                                &date,
                                "folha",
                                &state,
                                &p.proposer,
                                &approvers,
                                l.label.as_deref().unwrap_or(""),
                                &l.value.to_zec_string(),
                                &l.memo,
                                &l.address,
                                &txid,
                            ],
                        );
                    }
                }
            }
        }
    }
    csv_response(csv)
}

fn push_csv_row(csv: &mut String, fields: &[&str]) {
    let escaped: Vec<String> = fields.iter().map(|f| csv_field(f)).collect();
    csv.push_str(&escaped.join(","));
    csv.push('\n');
}

/// Unix seconds → ISO `YYYY-MM-DD` (UTC) for the accounting export - an auditable ledger
/// must be year-qualified. Civil-from-days (Howard Hinnant's algorithm), no chrono dep.
fn iso_date(unix: i64) -> String {
    let days = unix.div_euclid(86_400);
    let z = days + 719_468;
    let era = (if z >= 0 { z } else { z - 146_096 }) / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}")
}

fn csv_response(csv: String) -> Response {
    Response {
        status: 200,
        content_type: "text/csv; charset=utf-8".into(),
        body: csv.into_bytes(),
        headers: Vec::new(),
    }
}

/// Load all proposals for the selected vault, or a ready-to-return error Response.
fn load_ledger(cfg: &Config, want: Option<&str>) -> Result<Vec<ProposalRecord>, Response> {
    let store = open_store(cfg)?;
    let vault_id = match resolve_vault_id(&store, want)? {
        Some(id) => id,
        None => return Ok(Vec::new()),
    };
    store.list_all_proposals(&vault_id).map_err(|e| {
        Response::json(
            500,
            &serde_json::json!({"error": "store", "detail": e.to_string()}),
        )
    })
}

// ---- create vault by DKG (5-F) ----

#[derive(serde::Deserialize)]
struct NewVaultDkg {
    name: String,
    threshold: u16,
    #[serde(default)]
    members: Vec<String>,
}

/// `POST /api/vault/dkg` - create a vault by Distributed Key Generation. Runs the full
/// DKG (key never reconstituted), derives the Orchard address, creates the view-only
/// wallet, seals the shares, and saves the vault + members. Takes several seconds.
fn create_vault_dkg_handler(cfg: &Config, body: &[u8]) -> Response {
    use crate::proposal::Quorum;

    let Some(sc) = cfg.ceremony.as_ref() else {
        return Response::json(
            501,
            &serde_json::json!({
                "error": "ceremony not configured",
                "detail": "start with --ceremony <config> (with zcash_sign, vaults_dir and sealing_key_file)"
            }),
        );
    };
    let req: NewVaultDkg = match serde_json::from_slice(body) {
        Ok(v) => v,
        Err(e) => return bad(e.to_string(), "bad request"),
    };
    if req.name.trim().is_empty() {
        return bad("enter a name for the vault", "missing name");
    }
    if req.members.len() < 2 {
        return bad("a vault needs at least 2 members", "too few members");
    }
    if !crate::dkg::quorum_is_possible(req.threshold, req.members.len()) {
        return bad(
            format!("invalid quorum {}-of-{}", req.threshold, req.members.len()),
            "invalid quorum",
        );
    }
    let quorum = match Quorum::new(req.threshold, req.members.len() as u16) {
        Ok(q) => q,
        Err(e) => return bad(e.to_string(), "invalid quorum"),
    };

    let v = match crate::dkg::create_vault_dkg(sc, req.name.trim(), req.threshold, &req.members) {
        Ok(v) => v,
        Err(e) => {
            return Response::json(
                502,
                &serde_json::json!({"error": "dkg failed", "detail": e.to_string()}),
            )
        }
    };

    let mut store = match open_store(cfg) {
        Ok(s) => s,
        Err(r) => return r,
    };
    let id = format!(
        "vault-dkg-{}",
        &v.group_pubkey[..v.group_pubkey.len().min(12)]
    );
    let record = VaultRecord {
        id: id.clone(),
        name: req.name.trim().to_string(),
        quorum,
        group_pubkey: v.group_pubkey.clone(),
        orchard_address: v.orchard_address.clone(),
        ufvk: v.ufvk.clone(),
        server_url: Some(sc.server_url.clone()),
    };
    if let Err(e) = store.save_vault(&record) {
        return Response::json(
            500,
            &serde_json::json!({"error": "store", "detail": e.to_string()}),
        );
    }
    let members: Vec<crate::store::Member> = v
        .members
        .iter()
        .map(|(nm, pk, _)| crate::store::Member {
            name: nm.clone(),
            pubkey: pk.clone(),
        })
        .collect();
    if let Err(e) = store.save_vault_members(&id, &members) {
        return Response::json(
            500,
            &serde_json::json!({"error": "store", "detail": e.to_string()}),
        );
    }
    // Persist the passphrase lock (salt + verifier). The passphrase itself is NOT stored
    // - it is returned once below for the user to write down.
    if let Err(e) = store.set_vault_lock(&id, &v.salt, &v.verifier) {
        return Response::json(
            500,
            &serde_json::json!({"error": "store", "detail": e.to_string()}),
        );
    }

    let member_list: Vec<MemberDto> = members
        .into_iter()
        .map(|m| MemberDto {
            name: m.name,
            pubkey: m.pubkey,
        })
        .collect();
    let mut dto = VaultDto::from(record);
    dto.member_list = member_list;
    dto.locked = true;
    // `passphrase` is shown ONCE and never persisted; losing it makes the sealed shares
    // on this device unrecoverable (that is the point of the lock).
    Response::json(
        201,
        &serde_json::json!({ "vault": dto, "dkg": true, "passphrase": v.passphrase }),
    )
}

// ---- vault passphrase unlock ----

#[derive(serde::Deserialize)]
struct UnlockReq {
    passphrase: String,
}

/// Unlock throttle (audit L1): after this many wrong words within the window, the vault is
/// locked out for the rest of it. Small numbers: this is defense-in-depth behind the session
/// token and the memory-hard KDF, not the primary control.
const UNLOCK_MAX_FAILS: u32 = 5;
const UNLOCK_LOCKOUT_SECS: i64 = 60;

/// If the vault is currently locked out (too many recent wrong passphrases), return the 429
/// to send. Called BEFORE the expensive KDF so a locked-out attempt is refused cheaply.
fn unlock_locked_out(cfg: &Config, vault_id: &str) -> Option<Response> {
    let now = now_unix().unwrap_or(0);
    let mut map = cfg
        .unlock_throttle
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(&(fails, start)) = map.get(vault_id) {
        let elapsed = now.saturating_sub(start);
        if elapsed >= UNLOCK_LOCKOUT_SECS {
            map.remove(vault_id); // window expired → forget
        } else if fails >= UNLOCK_MAX_FAILS {
            let retry = UNLOCK_LOCKOUT_SECS - elapsed;
            return Some(Response::json(
                429,
                &serde_json::json!({
                    "error": "too many attempts",
                    "detail": format!("wait {retry}s before trying the vault word again"),
                }),
            ));
        }
    }
    None
}

/// Record an unlock attempt: clear the record on success, increment (restarting a stale
/// window) on failure.
fn record_unlock(cfg: &Config, vault_id: &str, success: bool) {
    let now = now_unix().unwrap_or(0);
    let mut map = cfg
        .unlock_throttle
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if success {
        map.remove(vault_id);
    } else {
        let entry = map.entry(vault_id.to_string()).or_insert((0, now));
        if now.saturating_sub(entry.1) >= UNLOCK_LOCKOUT_SECS {
            *entry = (0, now); // stale window → restart the count
        }
        entry.0 += 1;
    }
}

/// `POST /api/vault/unlock` - verify a vault's passphrase against its stored verifier.
/// 200 `{ok:true, locked:true}` on the right word; 401 on the wrong one; `{ok:true,
/// locked:false}` when the vault has no passphrase (legacy/slice). Never returns the key.
/// Repeated wrong words are throttled per vault (L1). Never returns the key.
fn vault_unlock(cfg: &Config, body: &[u8], want: Option<&str>) -> Response {
    let req: UnlockReq = match serde_json::from_slice(body) {
        Ok(v) => v,
        Err(e) => return bad(e.to_string(), "bad request"),
    };
    let store = match open_store(cfg) {
        Ok(s) => s,
        Err(r) => return r,
    };
    let vault_id = match resolve_vault_id(&store, want) {
        Ok(Some(id)) => id,
        Ok(None) => return bad("no vault on this device", "no vault"),
        Err(r) => return r,
    };
    let (salt, verifier) = match store.get_vault_lock(&vault_id) {
        Ok(Some(l)) => l,
        Ok(None) => {
            return Response::json(200, &serde_json::json!({ "ok": true, "locked": false }))
        }
        Err(e) => {
            return Response::json(
                500,
                &serde_json::json!({"error": "store", "detail": e.to_string()}),
            )
        }
    };
    // L1: refuse (429) while locked out - before spending the KDF on another guess.
    if let Some(resp) = unlock_locked_out(cfg, &vault_id) {
        return resp;
    }
    let key = match crate::secrets::derive_key(&req.passphrase, &salt) {
        Ok(k) => zeroize::Zeroizing::new(k), // wipe the derived key on drop (M4)
        Err(e) => {
            return Response::json(
                500,
                &serde_json::json!({"error": "kdf", "detail": e.to_string()}),
            )
        }
    };
    let ok = crate::secrets::verify(&key, &verifier);
    record_unlock(cfg, &vault_id, ok);
    if ok {
        Response::json(200, &serde_json::json!({ "ok": true, "locked": true }))
    } else {
        Response::json(
            401,
            &serde_json::json!({ "error": "wrong passphrase", "detail": "incorrect vault word" }),
        )
    }
}

// ---- delete a vault (local only) ----

#[derive(serde::Deserialize)]
struct DeleteReq {
    #[serde(default)]
    passphrase: Option<String>,
    /// For an unlocked/legacy vault (no passphrase), the exact vault name typed back as a
    /// destructive-action confirmation - verified server-side, not just in the UI.
    #[serde(default)]
    confirm_name: Option<String>,
}

/// `POST /api/vault/delete` - remove a vault from THIS device (records, proposals,
/// people, members, lock). Passphrase-protected vaults require the correct word. This
/// is local only: it cannot touch the chain or other members' devices, and if the vault
/// still holds funds they become unreachable from here (the UI warns before calling this).
fn vault_delete(cfg: &Config, body: &[u8], want: Option<&str>) -> Response {
    let req: DeleteReq = serde_json::from_slice(body).unwrap_or(DeleteReq {
        passphrase: None,
        confirm_name: None,
    });
    let mut store = match open_store(cfg) {
        Ok(s) => s,
        Err(r) => return r,
    };
    let vault_id = match resolve_vault_id(&store, want) {
        Ok(Some(id)) => id,
        Ok(None) => return bad("no vault on this device", "no vault"),
        Err(r) => return r,
    };
    // A locked vault can only be deleted with the right passphrase.
    match store.get_vault_lock(&vault_id) {
        Ok(Some((salt, verifier))) => {
            let key =
                match crate::secrets::derive_key(req.passphrase.as_deref().unwrap_or(""), &salt) {
                    Ok(k) => zeroize::Zeroizing::new(k), // wipe the derived key on drop (M4)
                    Err(e) => {
                        return Response::json(
                            500,
                            &serde_json::json!({"error": "kdf", "detail": e.to_string()}),
                        )
                    }
                };
            if !crate::secrets::verify(&key, &verifier) {
                return Response::json(
                    401,
                    &serde_json::json!({"error": "wrong passphrase", "detail": "incorrect vault word"}),
                );
            }
        }
        Ok(None) => {
            // Unlocked/legacy vault: require the exact vault name typed back as a destructive
            // confirmation, enforced here (not only in the UI) so a request can't silently wipe it.
            let name = match store.get_vault(&vault_id) {
                Ok(Some(v)) => v.name,
                _ => String::new(),
            };
            match req.confirm_name.as_deref() {
                Some(n) if n == name => {}
                _ => {
                    return Response::json(
                        401,
                        &serde_json::json!({"error": "confirm_required", "detail": "type the vault name to confirm deletion"}),
                    )
                }
            }
        }
        Err(e) => {
            return Response::json(
                500,
                &serde_json::json!({"error": "store", "detail": e.to_string()}),
            )
        }
    }
    if let Err(e) = store.delete_vault(&vault_id) {
        return Response::json(
            500,
            &serde_json::json!({"error": "store", "detail": e.to_string()}),
        );
    }
    Response::json(200, &serde_json::json!({ "ok": true, "deleted": vault_id }))
}

// ---- beneficiaries (address book: pick a name, not an address) ----

fn beneficiary_json(b: &crate::store::Beneficiary) -> serde_json::Value {
    serde_json::json!({
        "id": b.id, "name": b.name, "address": b.address, "memo": b.memo,
        "is_public": crate::validation::AddressKind::classify(&b.address).is_public(),
    })
}

fn api_beneficiaries(cfg: &Config, want: Option<&str>) -> Response {
    let store = match open_store(cfg) {
        Ok(s) => s,
        Err(r) => return r,
    };
    let vault_id = match resolve_vault_id(&store, want) {
        Ok(Some(id)) => id,
        Ok(None) => return Response::json(200, &serde_json::json!({ "beneficiaries": [] })),
        Err(r) => return r,
    };
    match store.list_beneficiaries(&vault_id) {
        Ok(bs) => {
            let list: Vec<_> = bs.iter().map(beneficiary_json).collect();
            Response::json(200, &serde_json::json!({ "beneficiaries": list }))
        }
        Err(e) => Response::json(
            500,
            &serde_json::json!({"error": "store", "detail": e.to_string()}),
        ),
    }
}

#[derive(serde::Deserialize)]
struct NewBeneficiary {
    name: String,
    address: String,
    #[serde(default)]
    memo: Option<String>,
}

fn beneficiary_add(cfg: &Config, body: &[u8], want: Option<&str>) -> Response {
    let input: NewBeneficiary = match serde_json::from_slice(body) {
        Ok(v) => v,
        Err(e) => return bad(e.to_string(), "bad request"),
    };
    if input.name.trim().is_empty() {
        return bad("enter a name for the beneficiary", "missing name");
    }
    if let Err(r) = crate::validation::destination(&input.address, cfg.wallet.is_none()) {
        return refused(r.text().to_string(), r);
    }
    let store = match open_store(cfg) {
        Ok(s) => s,
        Err(r) => return r,
    };
    let vault_id = match resolve_vault_id(&store, want) {
        Ok(Some(id)) => id,
        Ok(None) => return bad("no vault on this device", "no vault"),
        Err(r) => return r,
    };
    let id = match new_id() {
        Ok(id) => id,
        Err(r) => return r,
    };
    let b = crate::store::Beneficiary {
        id,
        vault_id,
        name: input.name.trim().to_string(),
        address: input.address.trim().to_string(),
        memo: input.memo.unwrap_or_default(),
    };
    if let Err(e) = store.insert_beneficiary(&b) {
        return Response::json(
            500,
            &serde_json::json!({"error": "store", "detail": e.to_string()}),
        );
    }
    Response::json(
        201,
        &serde_json::json!({ "beneficiary": beneficiary_json(&b) }),
    )
}

fn beneficiary_delete(cfg: &Config, id: &str) -> Response {
    let store = match open_store(cfg) {
        Ok(s) => s,
        Err(r) => return r,
    };
    match store.delete_beneficiary(id) {
        Ok(true) => Response::json(200, &serde_json::json!({ "deleted": true })),
        Ok(false) => Response::json(404, &serde_json::json!({"error": "not found"})),
        Err(e) => Response::json(
            500,
            &serde_json::json!({"error": "store", "detail": e.to_string()}),
        ),
    }
}

/// Minimal RFC-4180 CSV field escaping.
fn csv_field(s: &str) -> String {
    if s.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", s.replace('"', "\"\""))
    } else {
        s.to_string()
    }
}

/// Live balance. `{ "configured": false }` when no wallet tool is wired; `502` when the
/// tool is wired but the call fails (offline node, etc.) - the UI degrades gracefully.
fn api_balance(cfg: &Config) -> Response {
    let Some(reader) = cfg.wallet.as_ref() else {
        return Response::json(200, &serde_json::json!({ "configured": false }));
    };
    match reader.balance() {
        Ok(b) => {
            let dto = BalanceDto::from(b);
            let mut v = serde_json::to_value(&dto).unwrap_or_else(|_| serde_json::json!({}));
            if let Some(obj) = v.as_object_mut() {
                obj.insert("configured".into(), serde_json::json!(true));
            }
            Response::json(200, &v)
        }
        Err(e) => Response::json(502, &serde_json::json!({"error": "wallet", "detail": e})),
    }
}

/// `GET /api/transactions` - the vault's on-chain history (newest first). Empty (not an error) when
/// no wallet is configured, so the UI shows an empty record rather than a failure. Parity with the
/// browser-native `/api/vault/transactions` (#211).
fn api_transactions(cfg: &Config) -> Response {
    let Some(reader) = cfg.wallet.as_ref() else {
        return Response::json(200, &serde_json::json!({ "transactions": [] }));
    };
    match reader.transactions() {
        Ok(txs) => Response::json(200, &serde_json::json!({ "transactions": txs })),
        Err(e) => Response::json(502, &serde_json::json!({"error": "wallet", "detail": e})),
    }
}

// ---- writes: create a proposal (single payment) ----

#[derive(serde::Deserialize)]
struct NewProposal {
    proposer: String,
    to_address: String,
    value_zec: String,
    #[serde(default)]
    memo: Option<String>,
}

fn bad(detail: impl Into<String>, what: &str) -> Response {
    Response::json(
        400,
        &serde_json::json!({"error": what, "detail": detail.into()}),
    )
}

/// A refused destination (#1187): the case's text and its stable code, under the error word the bridge
/// already used, `invalid address` for what is not an address of this network and `unpayable address`
/// for a valid one the vault cannot pay. A valid address is never answered as invalid.
fn refused(detail: String, r: crate::address::Refusal) -> Response {
    use crate::address::Refusal;
    let what = match r {
        Refusal::Malformed | Refusal::WrongNetwork => "invalid address",
        _ => "unpayable address",
    };
    Response::json(
        400,
        &serde_json::json!({"error": what, "detail": detail, "reason": r.code()}),
    )
}

/// `POST /api/proposals` - validate at the boundary, then persist an Awaiting (or, for a
/// 1-of-n vault, Ready) proposal with the proposer as first approval. No funds move here;
/// spendability is authoritative at broadcast time (step 2c).
fn create_proposal(cfg: &Config, body: &[u8], want: Option<&str>) -> Response {
    use crate::proposal::Proposal;
    use crate::validation::{
        available_to_propose, estimate_fee_for_payment, validate_amount, validate_memo,
    };

    let input: NewProposal = match serde_json::from_slice(body) {
        Ok(v) => v,
        Err(e) => return bad(e.to_string(), "bad request"),
    };
    if input.proposer.trim().is_empty() {
        return bad("enter who is proposing", "missing proposer");
    }

    // Destination: the one verdict (#1187). Transparent is allowed but flagged downstream
    // (is_public) so the UI warns. Sapling-only, TEX, Sprout, another network or no readable
    // receiver would lock or misdirect the funds (§8) and are refused by name.
    let addr_kind = match crate::validation::destination(&input.to_address, cfg.wallet.is_none()) {
        Ok(k) => k,
        Err(r) => return refused(r.text().to_string(), r),
    };

    // Amount (no floating point) - must be > 0.
    let value = match Zatoshis::from_zec_str(&input.value_zec) {
        Ok(v) => v,
        Err(e) => return bad(e.to_string(), "invalid amount"),
    };
    if value.is_zero() {
        return bad("the value must be greater than zero", "invalid amount");
    }

    // Memo rules (length; not on a transparent destination).
    let memo = input.memo.clone().unwrap_or_default();
    if let Err(e) = validate_memo(&memo, addr_kind) {
        return bad(e.to_string(), "invalid memo");
    }

    // Vault + quorum.
    let mut store = match open_store(cfg) {
        Ok(s) => s,
        Err(r) => return r,
    };
    let vault_id = match resolve_vault_id(&store, want) {
        Ok(Some(id)) => id,
        Ok(None) => return bad("no vault on this device", "no vault"),
        Err(r) => return r,
    };
    let vault = match store.get_vault(&vault_id) {
        Ok(Some(v)) => v,
        Ok(None) => return bad("no vault on this device", "no vault"),
        Err(e) => {
            return Response::json(
                500,
                &serde_json::json!({"error": "store", "detail": e.to_string()}),
            )
        }
    };

    // Overspend guard when a live wallet is wired. Uses total balance as the proposable
    // ceiling for the preview; spendable is re-checked authoritatively at broadcast.
    if let Some(reader) = cfg.wallet.as_ref() {
        if let Ok(bal) = reader.balance() {
            let fee = estimate_fee_for_payment(1, 1);
            let available =
                available_to_propose(bal.total, Zatoshis::ZERO, fee).unwrap_or(Zatoshis::ZERO);
            if let Err(e) = validate_amount(value, available) {
                return bad(e.to_string(), "insufficient funds");
            }
        }
    }

    // Build via the state machine (proposer = first approval), then persist.
    let proposal = Proposal::propose(input.proposer.clone(), vault.quorum);
    let id = match new_id() {
        Ok(id) => id,
        Err(r) => return r,
    };
    let rec = ProposalRecord {
        id,
        vault_id: vault.id,
        kind: ProposalKind::Payment,
        state: proposal.state(),
        proposer: input.proposer.clone(),
        value_total: value,
        memo: if memo.is_empty() { None } else { Some(memo) },
        to_address: Some(input.to_address),
        expiry_unix: now_unix().map(|n| n + 72 * 3600), // 72h expiry (spec §10)
        txid: None,
        created_at: now_unix(),
        approvals: vec![input.proposer],
        refusals: vec![],
    };
    if let Err(e) = store.insert_proposal(&rec) {
        return Response::json(
            500,
            &serde_json::json!({"error": "store", "detail": e.to_string()}),
        );
    }
    let dto = ProposalDto::with_store(rec, &store, &Default::default());
    Response::json(
        201,
        &serde_json::to_value(dto).unwrap_or_else(|_| serde_json::json!({})),
    )
}

// ---- payroll (N outputs, one approval) ----

#[derive(serde::Deserialize)]
struct PayrollLineIn {
    #[serde(default)]
    label: Option<String>,
    address: String,
    value_zec: String,
    #[serde(default)]
    memo: Option<String>,
}

#[derive(serde::Deserialize)]
struct PreviewReq {
    #[serde(default)]
    csv: Option<String>,
    #[serde(default)]
    lines: Option<Vec<PayrollLineIn>>,
}

#[derive(serde::Deserialize)]
struct PayrollCreateReq {
    proposer: String,
    /// Document description / accounting period (e.g. "Folha · abril/2026"). Optional.
    #[serde(default)]
    description: Option<String>,
    lines: Vec<PayrollLineIn>,
}

/// Why one payroll line is refused: its destination, by the verdict's case (#1187), or its value or memo.
#[derive(Debug)]
enum LineRefusal {
    Address(crate::address::Refusal),
    Other(String),
}

impl LineRefusal {
    fn reason(&self) -> Option<&'static str> {
        match self {
            LineRefusal::Address(r) => Some(r.code()),
            LineRefusal::Other(_) => None,
        }
    }
}

impl std::fmt::Display for LineRefusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            LineRefusal::Address(r) => f.write_str(r.text()),
            LineRefusal::Other(s) => f.write_str(s),
        }
    }
}

/// Convert one input line to a validated domain line (address/value/memo checked). `placeholders` is
/// the demo bridge's leniency, as in [`crate::validation::destination`].
fn line_in_to_payroll(
    l: &PayrollLineIn,
    placeholders: bool,
) -> Result<crate::payroll::PayrollLine, LineRefusal> {
    use crate::validation::validate_memo;
    let kind =
        crate::validation::destination(&l.address, placeholders).map_err(LineRefusal::Address)?;
    let value =
        Zatoshis::from_zec_str(&l.value_zec).map_err(|e| LineRefusal::Other(e.to_string()))?;
    if value.is_zero() {
        return Err(LineRefusal::Other(
            "the value must be greater than zero".into(),
        ));
    }
    let memo = l.memo.clone().unwrap_or_default();
    validate_memo(&memo, kind).map_err(|e| LineRefusal::Other(e.to_string()))?;
    Ok(crate::payroll::PayrollLine {
        label: l.label.clone(),
        address: l.address.clone(),
        value,
        memo,
    })
}

fn payroll_line_json(l: &crate::payroll::PayrollLine) -> serde_json::Value {
    serde_json::json!({
        "label": l.label,
        "address": l.address,
        "value_zat": l.value.as_u64(),
        "value_zec": l.value.to_zec_string(),
        "memo": l.memo,
        "is_public": crate::validation::AddressKind::classify(&l.address).is_public(),
    })
}

fn payroll_summary_json(plan: &crate::payroll::PayrollPlan) -> serde_json::Value {
    use crate::validation::estimate_fee_for_payment;
    let count = plan.lines.len();
    let total: u64 = plan.lines.iter().map(|l| l.value.as_u64()).sum();
    let fee = estimate_fee_for_payment(count as u64, 1).as_u64();
    let z = |v: u64| {
        Zatoshis::from_u64(v)
            .map(|x| x.to_zec_string())
            .unwrap_or_default()
    };
    serde_json::json!({
        "count": count,
        "total_zat": total, "total_zec": z(total),
        "fee_zat": fee, "fee_zec": z(fee),
        "total_with_fee_zec": z(total.saturating_add(fee)),
    })
}

/// `POST /api/payroll/preview` - parse CSV or structured lines and report accepted lines,
/// per-row errors, and the aggregate summary. No state change (local parse, spec §4.3).
fn payroll_preview(cfg: &Config, body: &[u8]) -> Response {
    use crate::payroll::{import_csv, PayrollPlan};
    let req: PreviewReq = match serde_json::from_slice(body) {
        Ok(v) => v,
        Err(e) => return bad(e.to_string(), "bad request"),
    };
    let (lines, errors): (Vec<_>, Vec<serde_json::Value>) = if let Some(csv) = req.csv {
        let report = import_csv(&csv);
        let errs = report
            .errors
            .iter()
            .map(|e| serde_json::json!({"row": e.row, "reason": e.reason}))
            .collect();
        (report.plan.lines, errs)
    } else if let Some(ins) = req.lines {
        let mut ls = Vec::new();
        let mut errs = Vec::new();
        for (i, l) in ins.iter().enumerate() {
            match line_in_to_payroll(l, cfg.wallet.is_none()) {
                Ok(pl) => ls.push(pl),
                Err(r) => errs.push(
                    serde_json::json!({"row": i + 1, "reason": r.to_string(), "code": r.reason()}),
                ),
            }
        }
        (ls, errs)
    } else {
        return bad("provide 'csv' or 'lines'", "bad request");
    };
    let plan = PayrollPlan::new(lines);
    let lines_json: Vec<_> = plan.lines.iter().map(payroll_line_json).collect();
    Response::json(
        200,
        &serde_json::json!({
            "lines": lines_json, "errors": errors, "summary": payroll_summary_json(&plan),
        }),
    )
}

/// `POST /api/payroll` - create a Payroll proposal (N outputs, one envelope). Every line
/// is validated; the aggregate is checked against the balance when a wallet is wired.
fn payroll_create(cfg: &Config, body: &[u8], want: Option<&str>) -> Response {
    use crate::money::MAX_MONEY;
    use crate::payroll::PayrollPlan;
    use crate::proposal::Proposal;

    let req: PayrollCreateReq = match serde_json::from_slice(body) {
        Ok(v) => v,
        Err(e) => return bad(e.to_string(), "bad request"),
    };
    if req.proposer.trim().is_empty() {
        return bad("enter who is proposing", "missing proposer");
    }
    let mut lines = Vec::new();
    for (i, l) in req.lines.iter().enumerate() {
        match line_in_to_payroll(l, cfg.wallet.is_none()) {
            Ok(pl) => lines.push(pl),
            Err(r) => {
                return Response::json(
                    400,
                    &serde_json::json!({
                        "error": "invalid line",
                        "detail": format!("line {}: {}", i + 1, r),
                        "reason": r.reason(),
                    }),
                )
            }
        }
    }
    let plan = PayrollPlan::new(lines);

    let mut store = match open_store(cfg) {
        Ok(s) => s,
        Err(r) => return r,
    };
    let vault_id = match resolve_vault_id(&store, want) {
        Ok(Some(id)) => id,
        Ok(None) => return bad("no vault on this device", "no vault"),
        Err(r) => return r,
    };
    let vault = match store.get_vault(&vault_id) {
        Ok(Some(v)) => v,
        Ok(None) => return bad("no vault on this device", "no vault"),
        Err(e) => {
            return Response::json(
                500,
                &serde_json::json!({"error": "store", "detail": e.to_string()}),
            )
        }
    };

    // Aggregate validation (empty, per-line, Σ+fee ≤ available). Uses the live balance as
    // the ceiling when wired; otherwise a sentinel so only structure is enforced.
    let available = cfg
        .wallet
        .as_ref()
        .and_then(|w| w.balance().ok())
        .map(|b| b.total)
        .unwrap_or_else(|| Zatoshis::from_u64(MAX_MONEY).unwrap());
    let summary = match plan.validate(available, Zatoshis::ZERO) {
        Ok(s) => s,
        Err(e) => return bad(e.to_string(), "payroll invalid"),
    };

    let description = req
        .description
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("Folha - {} pagamentos", summary.count));

    let proposal = Proposal::propose(req.proposer.clone(), vault.quorum);
    let id = match new_id() {
        Ok(id) => id,
        Err(r) => return r,
    };
    let rec = ProposalRecord {
        id,
        vault_id: vault.id,
        kind: ProposalKind::Payroll,
        state: proposal.state(),
        proposer: req.proposer.clone(),
        value_total: summary.total,
        memo: Some(description),
        to_address: None, // destinations live in the lines
        expiry_unix: now_unix().map(|n| n + 72 * 3600),
        txid: None,
        created_at: now_unix(),
        approvals: vec![req.proposer],
        refusals: vec![],
    };
    if let Err(e) = store.insert_proposal(&rec) {
        return Response::json(
            500,
            &serde_json::json!({"error": "store", "detail": e.to_string()}),
        );
    }
    if let Err(e) = store.save_payroll_lines(&rec.id, &plan.lines) {
        return Response::json(
            500,
            &serde_json::json!({"error": "store", "detail": e.to_string()}),
        );
    }
    let lines_json: Vec<_> = plan.lines.iter().map(payroll_line_json).collect();
    Response::json(
        201,
        &serde_json::json!({
            "proposal": ProposalDto::with_store(rec, &store, &Default::default()),
            "lines": lines_json,
            "summary": payroll_summary_json(&plan),
        }),
    )
}

/// `GET /api/proposals/{id}` - a single proposal (for the proposal detail screen). Payroll
/// proposals also carry their output lines.
fn api_proposal_one(cfg: &Config, id: &str) -> Response {
    let store = match open_store(cfg) {
        Ok(s) => s,
        Err(r) => return r,
    };
    match store.get_proposal(id) {
        Ok(Some(r)) => {
            let lines = if r.kind == ProposalKind::Payroll {
                store.get_payroll_lines(&r.id).unwrap_or_default()
            } else {
                Vec::new()
            };
            let lines_json: Vec<_> = lines.iter().map(payroll_line_json).collect();
            let pending = match pending_for(cfg, &store, &r.vault_id) {
                Ok(m) => m,
                Err(resp) => return resp,
            };
            Response::json(
                200,
                &serde_json::json!({
                    "proposal": ProposalDto::with_store(r, &store, &pending),
                    "lines": lines_json,
                }),
            )
        }
        Ok(None) => Response::json(
            404,
            &serde_json::json!({"error": "not found", "detail": "proposal not found"}),
        ),
        Err(e) => Response::json(
            500,
            &serde_json::json!({"error": "store", "detail": e.to_string()}),
        ),
    }
}

#[derive(serde::Deserialize)]
struct Vote {
    member: String,
}

/// `POST /api/proposals/{id}/approve|refuse` - record a vote through the state machine.
/// The domain is authoritative: reaching the quorum flips to Ready; refusals that make
/// the quorum unreachable auto-Reject. Conflicting/late votes are 409, never silent.
fn vote_proposal(cfg: &Config, id: &str, body: &[u8], approve: bool) -> Response {
    use crate::proposal::{Proposal, ProposalError};
    use std::collections::BTreeSet;

    let vote: Vote = match serde_json::from_slice(body) {
        Ok(v) => v,
        Err(e) => return bad(e.to_string(), "bad request"),
    };
    if vote.member.trim().is_empty() {
        return bad("enter who is voting", "missing member");
    }

    let mut store = match open_store(cfg) {
        Ok(s) => s,
        Err(r) => return r,
    };
    let rec = match store.get_proposal(id) {
        Ok(Some(r)) => r,
        Ok(None) => {
            return Response::json(
                404,
                &serde_json::json!({"error": "not found", "detail": "proposal not found"}),
            )
        }
        Err(e) => {
            return Response::json(
                500,
                &serde_json::json!({"error": "store", "detail": e.to_string()}),
            )
        }
    };
    let vault = match store.get_vault(&rec.vault_id) {
        Ok(Some(v)) => v,
        Ok(None) => {
            return Response::json(
                500,
                &serde_json::json!({"error": "store", "detail": "proposal's vault is missing"}),
            )
        }
        Err(e) => {
            return Response::json(
                500,
                &serde_json::json!({"error": "store", "detail": e.to_string()}),
            )
        }
    };

    let approvals: BTreeSet<String> = rec.approvals.iter().cloned().collect();
    let refusals: BTreeSet<String> = rec.refusals.iter().cloned().collect();
    let mut p = Proposal::from_parts(
        rec.proposer.clone(),
        vault.quorum,
        approvals,
        refusals,
        rec.state,
    );

    let outcome = if approve {
        p.approve(vote.member.clone())
    } else {
        p.refuse(vote.member.clone())
    };
    if let Err(e) = outcome {
        let status = match e {
            ProposalError::ConflictingVote { .. } | ProposalError::WrongState { .. } => 409,
            _ => 400,
        };
        return Response::json(
            status,
            &serde_json::json!({"error": "vote rejected", "detail": e.to_string()}),
        );
    }

    let mut updated = rec;
    updated.state = p.state();
    updated.approvals = p.approved_by();
    updated.refusals = p.refused_by();
    if let Err(e) = store.update_proposal(&updated) {
        return Response::json(
            500,
            &serde_json::json!({"error": "store", "detail": e.to_string()}),
        );
    }
    let pending = match pending_for(cfg, &store, &updated.vault_id) {
        Ok(m) => m,
        Err(r) => return r,
    };
    Response::json(
        200,
        &serde_json::json!({ "proposal": ProposalDto::with_store(updated, &store, &pending) }),
    )
}

// The caller must say which it wants: an absent or null `dry_run` is refused, as the hosted
// coordinator refuses it, and unknown fields are refused (`{"dryRun":true}` is not a dry run).
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct SendReq {
    dry_run: Option<bool>,
}

/// `POST /api/proposals/{id}/send` - run the FROST ceremony for a Ready proposal and,
/// unless `dry_run`, broadcast. On a real send the proposal transitions Ready→Sent with
/// the txid recorded. This moves real funds; the caller (UI) confirms explicitly first.
fn send_proposal(cfg: &Config, id: &str, body: &[u8]) -> Response {
    use crate::send::rehearse_send;

    // A body that is empty, does not parse, or leaves `dry_run` out is refused and nothing
    // is sent. A default here would turn a malformed dry run into a real send.
    let dry_run = match serde_json::from_slice::<SendReq>(body) {
        Ok(SendReq { dry_run: Some(d) }) => d,
        Ok(SendReq { dry_run: None }) => {
            return bad("say dry_run: true or false", "invalid send request")
        }
        Err(e) => return bad(e.to_string(), "invalid send request"),
    };

    let Some(sc) = cfg.ceremony.as_ref() else {
        return Response::json(
            501,
            &serde_json::json!({
                "error": "ceremony not configured",
                "detail": "start the bridge with --ceremony <config.json> to enable sending"
            }),
        );
    };

    let store = match open_store(cfg) {
        Ok(s) => s,
        Err(r) => return r,
    };
    let rec = match store.get_proposal(id) {
        Ok(Some(r)) => r,
        Ok(None) => return Response::json(404, &serde_json::json!({"error": "not found"})),
        Err(e) => {
            return Response::json(
                500,
                &serde_json::json!({"error": "store", "detail": e.to_string()}),
            )
        }
    };
    // A real send checks the state inside `send_with`, AFTER it settles any earlier attempt: a
    // payment that went out may read another state by now.
    if dry_run && rec.state != crate::proposal::ProposalState::Ready {
        return not_ready(&format!("{:?}", rec.state));
    }
    if let Err(r) = vault_signable_here(&store, &rec, sc) {
        return r;
    }

    // Build the spend plan: a single payment (CLI) or a payroll (multi-output builder).
    let plan = match rec.kind {
        ProposalKind::Payment => {
            let Some(to) = rec.to_address.clone() else {
                return Response::json(
                    400,
                    &serde_json::json!({"error": "no destination", "detail": "proposal has no destination address"}),
                );
            };
            crate::send::SpendPlan::Payment {
                to,
                value_zat: rec.value_total.as_u64(),
                memo: rec.memo.clone(),
            }
        }
        ProposalKind::Payroll => {
            let lines = store.get_payroll_lines(&rec.id).unwrap_or_default();
            if lines.is_empty() {
                return Response::json(
                    400,
                    &serde_json::json!({"error": "empty payroll", "detail": "payroll has no lines"}),
                );
            }
            let dests = lines
                .into_iter()
                .map(|l| crate::send::PayrollDest {
                    address: l.address,
                    value_zat: l.value.as_u64(),
                    memo: if l.memo.is_empty() {
                        None
                    } else {
                        Some(l.memo)
                    },
                })
                .collect();
            crate::send::SpendPlan::Payroll { lines: dests }
        }
    };

    if !dry_run {
        return send_for_real(cfg, sc, store, rec, &plan);
    }

    // 5-D.3: the ceremony signs with the shares of WHO APPROVED (rec.approvals). A dry run signs and
    // stops: nothing leaves, so nothing is recorded.
    match rehearse_send(sc, &plan, &rec.approvals) {
        Ok(outcome) => Response::json(
            200,
            &serde_json::json!({
                "dry_run": true, "sighash": outcome.sighash
            }),
        ),
        Err(e) => Response::json(
            502,
            &serde_json::json!({"error": "send failed", "detail": e.to_string()}),
        ),
    }
}

/// Vault-binding guard: this server drives ONE ceremony, configured for a single vault (sc.group). A
/// proposal from a DIFFERENT vault must never be signed from the configured wallet - refuse
/// explicitly instead of silently spending (or settling against) the wrong vault's wallet. Send and
/// settle both ask it.
fn vault_signable_here(
    store: &Store,
    rec: &ProposalRecord,
    sc: &crate::send::SendConfig,
) -> Result<(), Response> {
    match store.get_vault(&rec.vault_id) {
        Ok(Some(v)) if v.group_pubkey.eq_ignore_ascii_case(&sc.group) => Ok(()),
        Ok(Some(v)) => Err(Response::json(
            409,
            &serde_json::json!({
                "error": "vault not signable here",
                "detail": format!(
                    "this server's signing ceremony is configured for a different vault; sending from vault '{}' is not wired on this server",
                    v.id
                )
            }),
        )),
        Ok(None) => Err(Response::json(
            404,
            &serde_json::json!({"error": "no vault", "detail": "the proposal's vault is unknown on this device"}),
        )),
        Err(e) => Err(Response::json(
            500,
            &serde_json::json!({"error": "store", "detail": e.to_string()}),
        )),
    }
}

/// `POST /api/proposals/{id}/settle` - look at the network for a send that is on record and not
/// settled, and settle it. It builds, proves and broadcasts nothing: it can only record a payment
/// found mined as sent, archive an attempt that can no longer be mined, or say it is still possible.
/// It goes through [`crate::send_record::settle_attempt`], the same function a send settles with, and
/// through a wallet that cannot do anything else ([`BridgeWallet`]).
fn settle_proposal(cfg: &Config, id: &str) -> Response {
    use crate::send_record::{settle_attempt, Settled};
    let Some(sc) = cfg.ceremony.as_ref() else {
        return Response::json(
            501,
            &serde_json::json!({
                "error": "ceremony not configured",
                "detail": "start the bridge with --ceremony <config.json> to enable sending"
            }),
        );
    };
    let mut store = match open_store(cfg) {
        Ok(s) => s,
        Err(r) => return r,
    };
    let rec = match store.get_proposal(id) {
        Ok(Some(r)) => r,
        Ok(None) => return Response::json(404, &serde_json::json!({"error": "not found"})),
        Err(e) => {
            return Response::json(
                500,
                &serde_json::json!({"error": "store", "detail": e.to_string()}),
            )
        }
    };
    if let Err(r) = vault_signable_here(&store, &rec, sc) {
        return r;
    }
    // The record directory cannot be listed: nothing here can tell whether this payment was sent, and
    // a record read by its path alone would answer "no record" for a folder that cannot be read. The
    // listing is read first, so this is said as what it is and never as a settle that found nothing.
    if !left_the_wallet(&rec)
        && crate::send_record::record_directory_unreadable(
            &send_records_dir(cfg),
            &crate::helper::proposal_file_stem(&rec.vault_id),
        )
    {
        return Response::json(
            409,
            &serde_json::json!({
                "error": crate::send_record::UNSETTLED_TEXT,
                "detail": "the send records cannot be listed on this device",
                "state": crate::store::state_str(rec.state),
                "reason": "directory_unreadable",
            }),
        );
    }
    let cell = std::cell::RefCell::new(&mut store);
    let records = send_records_dir(cfg);
    let vault = crate::helper::proposal_file_stem(&rec.vault_id);
    let wallet = BridgeWallet {
        sc,
        records: &records,
        vault: &vault,
    };
    let target = BridgeTarget {
        store: &cell,
        rec,
        vault: vault.clone(),
    };
    // Why the send is still held, as a code the screen words: "check again later" is true of one of
    // these and false of the others, and the member must be told which.
    let still_held = |reason: &str, why: &str, until: Option<u32>| {
        let mut body = serde_json::json!({
            "error": crate::send_record::UNSETTLED_TEXT,
            "detail": why,
            "state": "ready",
            "reason": reason,
        });
        // 0 is "no height known" (an attempt with no expiry): no field, so no screen words a block 0.
        if let Some(h) = until.filter(|h| *h > 0) {
            body["until_height"] = serde_json::json!(h);
        }
        Response::json(409, &body)
    };
    let (txid, record_error, archived) = match settle_attempt(&records, target, &wallet) {
        Settled::Mined { txid, record_error } => (Some(txid), record_error, None),
        // Nothing on record: nothing is held.
        Settled::NoAttempt(_) => (None, None, None),
        // The attempt is dead and archived. Whether it was the upgrade that ended it, and until which
        // height the wallet keeps the funds reserved, ride with the answer: the screen words it.
        Settled::Archived {
            by_epoch,
            held_until,
            ..
        } => (None, None, Some((by_epoch, held_until))),
        Settled::Left(state) => return not_ready(&state),
        Settled::StillPossible { until } => {
            return still_held(
                "still_possible",
                &if until > 0 {
                    format!("it can still be mined until height {until}")
                } else {
                    "it can still be mined".to_string()
                },
                Some(until),
            )
        }
        Settled::Unreadable(why) => return still_held("unreadable", &why, None),
        Settled::WalletUnread(why) => return still_held("wallet_unread", &why, None),
        Settled::ArchiveFailed(why) => return still_held("archive_failed", &why, None),
    };
    let mut extra = serde_json::Map::new();
    if let Some((by_epoch, held_until)) = archived {
        // The closed record no longer holds the payment: one past its expiry reads expired now.
        sweep_expiry(cfg, &store);
        extra.insert("by_epoch".into(), serde_json::json!(by_epoch));
        extra.insert("held_until".into(), serde_json::json!(held_until));
    }
    answer_with_proposal(cfg, &store, id, txid, record_error, extra)
}

/// The 200 that carries the proposal as it reads now, for a settle and a send alike. When money
/// moved (`txid` is set) the answer always keeps the txid and the record error: a proposal that
/// cannot be read back, or a failed read of the held sends (which is never "nothing held": the
/// answer would offer Send), leaves the proposal out and the screen reads it again. With no txid a
/// failed read of the held sends is an error.
fn answer_with_proposal(
    cfg: &Config,
    store: &Store,
    id: &str,
    txid: Option<String>,
    record_error: Option<String>,
    extra: serde_json::Map<String, serde_json::Value>,
) -> Response {
    let without_proposal = || {
        let mut body = serde_json::json!({"txid": txid, "record_error": record_error});
        // No money moved and the proposal cannot be read: the settle did its work (a dead send may
        // be archived), and the screen is told to read the payment again rather than get nothing.
        if txid.is_none() {
            body["reload"] = serde_json::json!(true);
        }
        body.as_object_mut().unwrap().extend(extra.clone());
        Response::json(200, &body)
    };
    let updated = match store.get_proposal(id) {
        Ok(Some(r)) => r,
        _ => return without_proposal(),
    };
    let pending = match pending_for(cfg, store, &updated.vault_id) {
        Ok(p) => p,
        Err(_) if txid.is_some() => return without_proposal(),
        Err(r) => return r,
    };
    let mut body = serde_json::json!({
        "proposal": ProposalDto::with_store(updated, store, &pending),
        "txid": txid,
        "record_error": record_error
    });
    body.as_object_mut().unwrap().extend(extra);
    Response::json(200, &body)
}

/// The wallet as a settle reads it, and nothing else: there is no way to build or broadcast through
/// it. [`BridgeSend`] reads the wallet through the same function.
struct BridgeWallet<'a> {
    sc: &'a crate::send::SendConfig,
    records: &'a Path,
    vault: &'a str,
}

fn bridge_wallet_view(
    sc: &crate::send::SendConfig,
    records: &Path,
    vault: &str,
) -> Result<crate::helper::WalletView, crate::tools::ToolError> {
    crate::helper::settle_wallet(
        &sc.devtool,
        &sc.wallet_dir,
        &sc.lightwalletd,
        records,
        vault,
        crate::helper::now_secs,
    )
}

/// The bridge builds with no expiry hold (`epoch.rs`), so an attempt is never judged dead by the
/// epoch rule here: only by the chain or its expiry.
fn bridge_epoch_rules() -> (konclave_seal::epochs::Table, bool) {
    (konclave_seal::epochs::MAINNET, false)
}

impl crate::send_record::SettleSteps for BridgeWallet<'_> {
    fn read_wallet(&self) -> Result<crate::helper::WalletView, crate::tools::ToolError> {
        bridge_wallet_view(self.sc, self.records, self.vault)
    }
    fn rules(&self) -> (konclave_seal::epochs::Table, bool) {
        bridge_epoch_rules()
    }
}

fn not_ready(state: &str) -> Response {
    Response::json(
        409,
        &serde_json::json!({
            "error": "not ready",
            "detail": format!("the proposal is {state}; only a proposal that reached quorum (Ready) can be sent")
        }),
    )
}

/// Where the bridge keeps its send records: beside its database, one directory per vault.
fn send_records_dir(cfg: &Config) -> PathBuf {
    PathBuf::from(format!("{}.sends", cfg.db_path))
}

/// This vault's proposals, and only this vault's: the book answers for every vault it holds.
fn vault_proposals(store: &Store, vault_id: &str) -> Result<Vec<ProposalRecord>, String> {
    Ok(store
        .list_all_proposals(vault_id)
        .map_err(|e| e.to_string())?
        .into_iter()
        .filter(|r| r.vault_id == vault_id)
        .collect())
}

/// The ONE reading of "has this payment left the wallet" for a send record, for the reconcile passes
/// and the boot line alike. A record that can be read names its proposal by its exact id: sent when
/// that proposal has left, held when it has not or does not exist. A record that cannot be read
/// names only its file's stem, which several ids can share, so it is judged by every proposal that
/// files under that stem (whether or not one of them has an id equal to the stem): sent only when
/// there is one and every one has left.
fn left_by_name<'a>(
    proposals: &'a [ProposalRecord],
) -> impl Fn(crate::send_record::Named<'_>) -> bool + 'a {
    use crate::send_record::Named;
    move |name: Named<'_>| match name {
        Named::Id(id) => proposals
            .iter()
            .find(|r| r.id == id)
            .is_some_and(left_the_wallet),
        Named::Stem(stem) => {
            let mut under = proposals
                .iter()
                .filter(|r| crate::helper::proposal_file_stem(&r.id) == stem)
                .peekable();
            under.peek().is_some() && under.all(left_the_wallet)
        }
    }
}

/// The attempts of `dir` whose payment is held, readable ones only.
fn held_attempts(
    records: &Path,
    dir: &str,
    proposals: &[ProposalRecord],
) -> Vec<crate::send_record::Attempt> {
    crate::send_record::held_records(records, dir, left_by_name(proposals))
}

/// What is on record for each payment of a vault whose send is held, by the payment's id: the ONE
/// mapping from a record to the payments it names, for the reconcile pass and the screen alike.
/// `proposals` is every proposal of the vault, the ones that left the wallet included.
fn held_payments(
    records: &Path,
    dir: &str,
    proposals: &[ProposalRecord],
) -> crate::send_record::HeldMap {
    let ids: Vec<&str> = proposals.iter().map(|r| r.id.as_str()).collect();
    crate::send_record::held_by_proposal(records, dir, &ids, left_by_name(proposals))
}

/// The held sends of `vault_id`, once per request, for [`ProposalDto::with_store`]. Reads the record
/// files and the vault's proposals; never the wallet.
fn pending_for(
    cfg: &Config,
    store: &Store,
    vault_id: &str,
) -> Result<crate::send_record::HeldMap, Response> {
    let all = vault_proposals(store, vault_id)
        .map_err(|e| Response::json(500, &serde_json::json!({"error": "store", "detail": e})))?;
    Ok(held_payments(
        &send_records_dir(cfg),
        &crate::helper::proposal_file_stem(vault_id),
        &all,
    ))
}

/// A payment that left, as the book reads it: `Sent` or `Confirmed`.
fn left_the_wallet(r: &ProposalRecord) -> bool {
    use crate::proposal::ProposalState;
    matches!(r.state, ProposalState::Sent | ProposalState::Confirmed)
}

/// The payments whose send is on record and not settled, across every vault, for the boot line.
/// Reads the store and the record files; decides nothing.
fn boot_held_payments(cfg: &Config) -> Vec<crate::send_record::HeldPayment> {
    use std::collections::HashMap;
    let Ok(store) = open_store(cfg) else {
        return Vec::new();
    };
    // Per directory, not per vault: two vault ids can file under one name.
    let mut by_dir: HashMap<String, Vec<ProposalRecord>> = HashMap::new();
    for v in store.list_vaults().unwrap_or_default() {
        if let Ok(all) = store.list_all_proposals(&v.id) {
            by_dir
                .entry(crate::helper::proposal_file_stem(&v.id))
                .or_default()
                .extend(all.into_iter().filter(|r| r.vault_id == v.id));
        }
    }
    crate::send_record::unsettled_attempts_with(&send_records_dir(cfg), |vault, name| {
        by_dir.get(vault).is_some_and(|all| left_by_name(all)(name))
    })
}

/// The bridge's engine steps: the ceremony with this device's shares, then the broadcast. Driven only
/// by [`crate::send_record::send_with`], which records the attempt between the two.
struct BridgeSend<'a> {
    sc: &'a crate::send::SendConfig,
    plan: &'a crate::send::SpendPlan,
    approvers: &'a [String],
    records: &'a Path,
    vault: &'a str,
}

impl crate::send_record::SendSteps for BridgeSend<'_> {
    fn prepare(&self) -> Result<crate::send::SignedSend, crate::tools::ToolError> {
        crate::send::prepare_local(self.sc, self.plan, self.approvers)
    }
    fn broadcast(
        &self,
        signed: &crate::send::SignedSend,
    ) -> Result<String, crate::tools::ToolError> {
        crate::send::broadcast_signed(self.sc, signed)
    }
    fn settle_wallet(&self) -> Result<crate::helper::WalletView, crate::tools::ToolError> {
        bridge_wallet_view(self.sc, self.records, self.vault)
    }
    fn epoch_rules(&self) -> (konclave_seal::epochs::Table, bool) {
        bridge_epoch_rules()
    }
}

/// A bridge proposal as the send record sees it. Its records are filed under a file-safe form of the
/// vault id.
///
/// The store sits behind a cell so that one pass can hold several targets in turn (a reconcile that
/// finds two payments mined): each `mark_sent` borrows it for the one write and lets go.
struct BridgeTarget<'a, 's> {
    store: &'a std::cell::RefCell<&'s mut Store>,
    rec: ProposalRecord,
    vault: String,
}

impl crate::send_record::SendTarget for BridgeTarget<'_, '_> {
    fn vault_id(&self) -> &str {
        &self.vault
    }
    fn proposal_id(&self) -> &str {
        &self.rec.id
    }
    fn state(&self) -> String {
        // Sent and Confirmed both mean the payment left: nothing is sent again.
        if left_the_wallet(&self.rec) {
            return "sent".into();
        }
        format!("{:?}", self.rec.state).to_lowercase()
    }
    fn expiry_unix(&self) -> Option<i64> {
        self.rec.expiry_unix
    }
    /// The payment is on the network (or found mined): the proposal is `Sent` with its txid, whatever
    /// it reads now, as the coordinator records one.
    fn mark_sent(
        mut self,
        _dir: &Path,
        _a: &crate::send_record::Attempt,
        txid: &str,
    ) -> Vec<String> {
        self.rec.state = crate::proposal::ProposalState::Sent;
        self.rec.txid = Some(txid.to_string());
        match self.store.borrow_mut().update_proposal(&self.rec) {
            Ok(()) => Vec::new(),
            Err(e) => {
                let problem = format!("proposal record: {e}");
                // As the coordinator does: the payment may be on the network and the book does not
                // say so, which is worth a line (short vault id, no txid).
                crate::send_record::log(
                    &self.vault,
                    &self.rec.id,
                    &format!("a record of this payment was not written: {problem}"),
                );
                vec![problem]
            }
        }
    }
}

/// A send that failed before anything left. An address the wallet library refused for its expiry
/// is answered as the coordinator answers it (#1053), named by its line on a payroll; anything else
/// is the 502 it was.
fn prepare_failed(e: crate::tools::ToolError, plan: &crate::send::SpendPlan) -> Response {
    if let Some(d) = crate::send::destination_expired_of(&e) {
        let payroll = matches!(plan, crate::send::SpendPlan::Payroll { .. });
        return Response::json(422, &crate::send::destination_expired_body(d, payroll));
    }
    Response::json(
        502,
        &serde_json::json!({"error": "send failed", "detail": e.to_string()}),
    )
}

/// A real send from the bridge: through the one function that records an attempt before its
/// broadcast and settles an earlier one before anything is built.
fn send_for_real(
    cfg: &Config,
    sc: &crate::send::SendConfig,
    mut store: Store,
    rec: ProposalRecord,
    plan: &crate::send::SpendPlan,
) -> Response {
    use crate::send_record::{send_with, SendResult};
    let cell = std::cell::RefCell::new(&mut store);
    let records = send_records_dir(cfg);
    let vault = crate::helper::proposal_file_stem(&rec.vault_id);
    let id = rec.id.clone();
    let approvers = rec.approvals.clone();
    let steps = BridgeSend {
        sc,
        plan,
        approvers: &approvers,
        records: &records,
        vault: &vault,
    };
    let target = BridgeTarget {
        store: &cell,
        rec,
        vault: vault.clone(),
    };
    // No borrow of the cell is held across the send: the target takes it for its one write.
    let result = send_with(&records, target, &steps, |_| Ok::<(), ()>(()));
    let (txid, record_error) = match result {
        SendResult::Sent {
            txid, record_error, ..
        }
        | SendResult::AlreadySent { txid, record_error } => (txid, record_error),
        SendResult::NotReady { state } => return not_ready(&state),
        SendResult::Unsettled { .. } => {
            return Response::json(
                409,
                &serde_json::json!({"error": crate::send_record::UNSETTLED_TEXT, "state": "ready"}),
            )
        }
        SendResult::BroadcastFailed { txid, error } => {
            eprintln!("konclave serve: broadcast errored, the attempt stays on record: {error}");
            return Response::json(
                502,
                &serde_json::json!({"error": crate::send_record::BROADCAST_TEXT, "txid": txid}),
            );
        }
        SendResult::PrepareFailed(e) => return prepare_failed(e, plan),
        SendResult::RecordFailed(why) => {
            eprintln!("konclave serve: the send was not recorded, so nothing was sent: {why}");
            return Response::json(
                500,
                &serde_json::json!({"error": crate::send_record::RECORD_TEXT}),
            );
        }
        SendResult::NeedsNewSignature { .. } => {
            return Response::json(
                409,
                &serde_json::json!({"error": crate::send_record::UNSETTLED_TEXT, "state": "ready"}),
            )
        }
        SendResult::Refused(()) => return not_ready("refused"),
    };
    // A record that could not be written was logged where it failed (with the short vault id, no txid).
    // The payment left either way: the txid and any record error are in every answer, so a proposal
    // that still reads as before is never taken for one that was not sent.
    answer_with_proposal(
        cfg,
        &store,
        &id,
        Some(txid),
        record_error,
        serde_json::Map::new(),
    )
}

/// A short random hex id (public, non-secret) for a proposal or a beneficiary. When the OS RNG
/// fails it is the answer to send instead, and the caller writes nothing (#1044).
fn new_id() -> Result<String, Response> {
    crate::secrets::random_hex(8).map_err(|e| {
        Response::json(
            500,
            &serde_json::json!({"error": "rng", "detail": format!("could not generate an id: {e}")}),
        )
    })
}

/// Wall-clock unix seconds (for expiry). `None` if the clock is before the epoch.
fn now_unix() -> Option<i64> {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|d| d.as_secs() as i64)
}

// ---- static bundle (HashRouter → no SPA route fallback needed) ----

/// Serve a file from `web_dir`. `/` → `index.html`. Traversal (`..`) is rejected.
fn serve_static(web_dir: &Path, path: &str) -> Response {
    // Every served document carries the security headers (#268): the CSP is the backstop for the
    // key-share guarantee against an injected script, and it must ride the HTML the WASM signer runs
    // in. Applied here, at the one place that serves the app's documents.
    fn with_security(mut r: Response) -> Response {
        for (k, v) in crate::csp::security_headers() {
            r.headers.push((k.to_string(), v.to_string()));
        }
        r
    }
    let rel = if path == "/" {
        "index.html"
    } else {
        path.trim_start_matches('/')
    };
    if rel.split(['/', '\\']).any(|seg| seg == "..") {
        return with_security(Response::text(
            403,
            "text/plain; charset=utf-8",
            b"forbidden".to_vec(),
        ));
    }
    let full = web_dir.join(rel);
    with_security(match std::fs::read(&full) {
        Ok(bytes) => Response::text(200, content_type(&full), bytes),
        Err(_) => Response::text(
            404,
            "text/html; charset=utf-8",
            b"<!doctype html><meta charset=utf-8><title>404</title>\
              <body style=\"font-family:monospace;padding:2rem\">\
              404 - not found. Was the UI bundle built? \
              (<code>npm run build</code> in <code>ui/</code>)</body>"
                .to_vec(),
        ),
    })
}

fn content_type(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()) {
        Some("html") => "text/html; charset=utf-8",
        Some("js") | Some("mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("webmanifest") => "application/manifest+json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("map") => "application/json; charset=utf-8",
        _ => "application/octet-stream",
    }
}

// ---- demo seed (public material only; coherent with the real slice vault) ----

/// Group public key of the real slice vault (2-of-3 trusted-dealer, RedPallas).
pub const SLICE_GROUP: &str = "1539b0ec3bc70a98d5c0e436da0b103552544d77d6b199efc444cdbab9b6ac24";
/// The real vault's Orchard receive address - public material (you hand it out to be paid).
pub const SLICE_ADDRESS: &str = "u1vjgxlvz4ewnt43rkq6fzexpl639745spx369tc4j9n9l0qnt9rufxdt2pxe3jtku7lqv4gtzfqafxtf7gal5y9gmz84nkza6z5d406dr";

/// TEST-ONLY fixture: seed the slice vault so the HTTP tests have a coherent store to read.
/// Only PUBLIC material is used here (the Orchard address and the group pubkey); the UFVK
/// is never put in git. There is no runtime path to this: the binary never seeds sample
/// data into a user's database. Skips if a vault already exists.
#[cfg(test)]
pub(crate) fn seed_demo(store: &mut Store) -> Result<(), crate::store::StoreError> {
    use crate::proposal::{ProposalState, Quorum};
    if !store.list_vaults()?.is_empty() {
        return Ok(());
    }
    let vault = VaultRecord {
        id: "vault-slice".into(),
        name: "Tesouraria Comum".into(),
        quorum: Quorum::new(2, 3).unwrap(),
        group_pubkey: SLICE_GROUP.into(),
        orchard_address: SLICE_ADDRESS.into(),
        // View key is loaded from the wallet at runtime; never committed.
        ufvk: "(carregada da carteira em tempo de execução)".into(),
        server_url: Some("127.0.0.1:2744".into()),
    };
    store.save_vault(&vault)?;

    // The real vault members = the FROST group's 3 participants (public comm pubkeys).
    store.save_vault_members(
        "vault-slice",
        &[
            crate::store::Member {
                name: "Alice".into(),
                pubkey: "317db5938d246aa64c3a08b5e74051cae6261838f482e8335450bb606f4b7214".into(),
            },
            crate::store::Member {
                name: "Bob".into(),
                pubkey: "2ca6d7365a44205e38bd2135446b454b1e2762708ea554493f0dbc7a1294b73a".into(),
            },
            crate::store::Member {
                name: "Carol".into(),
                pubkey: "2fd84a5cdb55a0a93ddaea092362190db2ce61d2fd5eefee2d661b44422d5d5a".into(),
            },
        ],
    )?;

    // One example pending proposal, with a value that FITS the real vault balance
    // (~0.0009 ZEC) - so nothing on screen contradicts the on-chain reality.
    let example = ProposalRecord {
        id: "prop-exemplo-1".into(),
        vault_id: "vault-slice".into(),
        kind: ProposalKind::Payment,
        state: ProposalState::Awaiting,
        proposer: "Alice".into(),
        value_total: Zatoshis::from_u64(30_000).unwrap(), // 0.0003 ZEC
        memo: Some("adiantamento maio".into()),
        to_address: Some(SLICE_ADDRESS.into()),
        expiry_unix: Some(i64::MAX), // example: never expires
        txid: None,
        created_at: now_unix(),
        approvals: vec!["Alice".into()],
        refusals: vec![],
    };
    store.insert_proposal(&example)?;

    // A couple of example saved beneficiaries (address book).
    for (id, name, addr, memo) in [
        ("benef-1", "Prestador Infra", SLICE_ADDRESS, "infra mensal"),
        ("benef-2", "Design Estúdio", SLICE_ADDRESS, ""),
    ] {
        store.insert_beneficiary(&crate::store::Beneficiary {
            id: id.into(),
            vault_id: "vault-slice".into(),
            name: name.into(),
            address: addr.into(),
            memo: memo.into(),
        })?;
    }
    Ok(())
}

// ---- local-bridge security (anti CSRF / DNS-rebinding) ----

/// A fresh, unguessable per-run token. Injected into the served HTML and required back on
/// state-changing API requests (a header a cross-site page cannot forge). An error when the OS RNG
/// fails, so the bridge never runs behind a token anyone could compute (#1044).
fn new_session_token() -> Result<String, crate::secrets::SecretError> {
    crate::secrets::random_hex(24)
}

/// Does the `Host` (or an `Origin`'s host) point at our loopback? Accepts `localhost` /
/// `127.0.0.1`, with or without a port. A foreign/absent host is rejected - this is what
/// defeats DNS-rebinding (an attacker domain resolving to 127.0.0.1 still sends its own Host).
fn host_is_local(host: Option<&str>) -> bool {
    match host {
        Some(h) => {
            let name = h.rsplit_once(':').map(|(n, _)| n).unwrap_or(h);
            name.eq_ignore_ascii_case("localhost") || name == "127.0.0.1"
        }
        None => false,
    }
}

/// The host[:port] part of an `Origin` header (drops the scheme). `null`/malformed stays as-is
/// (and will fail `host_is_local`).
fn origin_host(origin: &str) -> Option<&str> {
    Some(
        origin
            .split_once("://")
            .map(|(_, rest)| rest)
            .unwrap_or(origin),
    )
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for i in 0..a.len() {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

/// Hand the session token to the SPA via the HTML it bootstraps from (window.__KONCLAVE_SESSION__).
fn inject_session(html: Vec<u8>, token: &str) -> Vec<u8> {
    match String::from_utf8(html) {
        Ok(s) => {
            let tag = format!("<script>window.__KONCLAVE_SESSION__={token:?}</script>");
            match s.find("</head>") {
                Some(pos) => format!("{}{}{}", &s[..pos], tag, &s[pos..]).into_bytes(),
                None => format!("{tag}{s}").into_bytes(),
            }
        }
        Err(e) => e.into_bytes(),
    }
}

/// Security wrapper around [`handle`]. Enforces the loopback `Host` (anti DNS-rebinding) on every
/// request and a per-session token on state-changing API calls (anti CSRF), then injects the token
/// into the served index.html. `handle` itself stays a pure router (kept directly testable).
///
/// Reads are protected by the Host gate + the browser same-origin policy (no CORS headers are ever
/// emitted), so only writes (POST) need the token - which also keeps the `<a download>` CSV export,
/// a plain GET, working.
#[allow(clippy::too_many_arguments)]
pub fn handle_secured(
    cfg: &Config,
    session_token: &str,
    method: &str,
    raw_path: &str,
    body: &[u8],
    host: Option<&str>,
    origin: Option<&str>,
    csrf_token: Option<&str>,
) -> Response {
    let mut resp = handle_secured_uncached(
        cfg,
        session_token,
        method,
        raw_path,
        body,
        host,
        origin,
        csrf_token,
    );
    no_store_for_api(raw_path, &mut resp);
    resp
}

/// No API answer is kept by the browser's HTTP cache: the reads carry the vault in the URL, and a
/// stored copy would outlive the session. The static page and its assets keep their caching. Every
/// answer the bridge sends goes through here (`handle_secured`, and the size refusal in `serve`).
fn no_store_for_api(raw_path: &str, resp: &mut Response) {
    if raw_path.starts_with("/api/") {
        resp.headers
            .push(("Cache-Control".into(), "no-store".into()));
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_secured_uncached(
    cfg: &Config,
    session_token: &str,
    method: &str,
    raw_path: &str,
    body: &[u8],
    host: Option<&str>,
    origin: Option<&str>,
    csrf_token: Option<&str>,
) -> Response {
    if !host_is_local(host) {
        return Response::json(403, &serde_json::json!({ "error": "bad_host" }));
    }
    let path = raw_path.split(['?', '#']).next().unwrap_or(raw_path);
    // Loopback-only session handoff for non-browser local clients (e.g. the Konclave MCP
    // server). A browser SPA reads its token from the injected `window.__KONCLAVE_SESSION__`,
    // but a headless local process has no HTML to parse. This GET hands it the same per-run
    // token so it can make authenticated POSTs. It is safe:
    //   - the loopback `Host` gate above already ran (defeats DNS-rebinding), and
    //   - no CORS headers are ever emitted, so the browser same-origin policy stops any
    //     cross-origin web page from reading the response body.
    // A local non-browser process is already trusted (it has full loopback access and could
    // POST regardless); this only spares it from scraping the HTML. Read-only, no state change.
    if method == "GET" && path == "/api/session" {
        return Response::json(200, &serde_json::json!({ "session": session_token }));
    }
    // The blind mailbox is public-by-design: it carries only opaque/encrypted bytes between
    // devices and is meant to be reached cross-origin (a hosted relay has no session at all).
    // So it is exempt from the per-session CSRF token - the Host gate below still applies. It
    // changes no vault state; the worst a forged POST can do is add bounded noise to a room
    // whose random code it does not know.
    let is_relay = path.starts_with("/api/relay/");
    if method == "POST" && path.starts_with("/api/") && !is_relay {
        if let Some(o) = origin {
            if !host_is_local(origin_host(o)) {
                return Response::json(403, &serde_json::json!({ "error": "bad_origin" }));
            }
        }
        match csrf_token {
            // An empty token is never a valid one, whatever the request carries.
            Some(t) if !session_token.is_empty() && constant_time_eq(t, session_token) => {}
            _ => {
                return Response::json(403, &serde_json::json!({ "error": "missing_or_bad_token" }))
            }
        }
    }
    let resp = handle(cfg, method, raw_path, body);
    if (path == "/" || path == "/index.html")
        && resp.status == 200
        && resp.content_type.starts_with("text/html")
    {
        let ct = resp.content_type.clone();
        let headers = resp.headers.clone();
        let mut rewrapped = Response::text(200, &ct, inject_session(resp.body, session_token));
        rewrapped.headers = headers; // keep the security headers through the session-token inject
        return rewrapped;
    }
    resp
}

// ---- socket loop (thin) ----

/// Bind **127.0.0.1** only and serve requests serially (single local user).
pub fn serve(cfg: Config, port: u16) -> std::io::Result<()> {
    // Before binding: with no session token the bridge does not start at all (#1044).
    let session_token =
        new_session_token().map_err(|e| std::io::Error::other(format!("no session token: {e}")))?;
    let addr = format!("127.0.0.1:{port}");
    // A read and write timeout on every accepted connection, and a deadline on each body below:
    // the loop is serial, so one connection that stops sending would otherwise stop the bridge.
    let listener = konclave_http::body::listen(&addr)?;
    let server = tiny_http::Server::from_listener(listener, None)
        .map_err(|e| std::io::Error::other(e.to_string()))?;
    eprintln!(
        "konclave serve → http://{addr}  (web: {}, db: {})",
        cfg.web_dir.display(),
        cfg.db_path
    );
    // Payments whose send is on record and not settled: nothing is decided here, the next send or
    // reconcile settles each one. Counts only, no ids.
    let held = boot_held_payments(&cfg);
    eprintln!(
        "send records: {} held payment(s), {} of them with an unreadable record",
        held.len(),
        held.iter().filter(|h| h.unreadable).count()
    );
    // The loop never ends on purpose; if it does, by a panic or otherwise, the process exits with
    // the same failure code as the public servers' workers.
    konclave_http::run_in_place("konclave serve", || serve_on(&server, &cfg, &session_token))
}

/// The body of a bridge request, or the answer to give instead. A protocol upgrade is refused
/// before anything is read (`400`); an announced or actual body over [`konclave_http::MAX_BODY`] is
/// `413`; a body that stops arriving is `408`; and a connection that fails while the body is read
/// is `400`, never an empty body handed to the handler as if the request had none.
fn bridge_body(
    reader: &mut dyn std::io::Read,
    announced: Option<usize>,
    upgrade: bool,
) -> Result<Vec<u8>, Response> {
    use konclave_http::body::BodyRefusal;
    use konclave_http::MAX_BODY;
    let refuse = |r: BodyRefusal| {
        Response::text(
            r.status(),
            "application/json; charset=utf-8",
            r.json().as_bytes().to_vec(),
        )
    };
    let too_large = || Response::json(413, &serde_json::json!({ "error": "payload too large" }));
    if upgrade {
        return Err(Response::json(
            400,
            &serde_json::json!({ "error": "upgrade not supported" }),
        ));
    }
    if announced.is_some_and(|n| n as u64 > MAX_BODY) {
        return Err(too_large());
    }
    match konclave_http::body::read_body(reader, MAX_BODY + 1, konclave_http::body::BODY_DEADLINE) {
        Ok(body) if body.len() as u64 > MAX_BODY => Err(too_large()),
        Ok(body) => Ok(body),
        Err(e) => Err(refuse(BodyRefusal::from(e))),
    }
}

/// The bridge's request loop, apart from binding, so a test can drive it on a port of its own.
fn serve_on(server: &tiny_http::Server, cfg: &Config, session_token: &str) {
    for mut req in server.incoming_requests() {
        let method = req.method().as_str().to_string();
        let url = req.url().to_string();
        let (mut host, mut origin, mut token) = (None, None, None);
        for h in req.headers() {
            let f = h.field.as_str().as_str();
            if f.eq_ignore_ascii_case("host") {
                host = Some(h.value.as_str().to_string());
            } else if f.eq_ignore_ascii_case("origin") {
                origin = Some(h.value.as_str().to_string());
            } else if f.eq_ignore_ascii_case("x-konclave-session") {
                token = Some(h.value.as_str().to_string());
            }
        }
        // Bounded body (#1088): the handler never receives more than 2 MiB, whether the request
        // announces its length or not. A protocol upgrade hands the reader the raw connection,
        // and the bridge has no use for one. Both are decided in `bridge_body`.
        let upgrade = req.headers().iter().any(|h| {
            h.field.equiv("Connection") && h.value.as_str().to_ascii_lowercase().contains("upgrade")
        });
        let announced = req.body_length();
        let resp = match bridge_body(req.as_reader(), announced, upgrade) {
            Err(mut refused) => {
                no_store_for_api(&url, &mut refused);
                refused
            }
            Ok(body) => handle_secured(
                cfg,
                session_token,
                &method,
                &url,
                &body,
                host.as_deref(),
                origin.as_deref(),
                token.as_deref(),
            ),
        };
        let header =
            tiny_http::Header::from_bytes(&b"Content-Type"[..], resp.content_type.as_bytes())
                .expect("valid header");
        let extra = resp.headers.clone();
        let mut response = tiny_http::Response::from_data(resp.body)
            .with_status_code(resp.status)
            .with_header(header);
        // Emit every header the handler set - the security headers (#268) ride here; without this
        // the CSP would never reach the browser.
        for (k, v) in &extra {
            if let Ok(h) = tiny_http::Header::from_bytes(k.as_bytes(), v.as_bytes()) {
                response = response.with_header(h);
            }
        }
        let _ = req.respond(response);
    }
}

/// Reconcile a vault's cached proposals against the on-chain state the wallets last saw
/// (multi-device reconciliation, §8 - on-chain wins). Reads the shielded spendable (Orchard +
/// Ironwood) **and** the wallet's mined txids (`list-tx`) as each wallet stands at its last sync -
/// the balance wallet and, for held sends, the ceremony wallet - then applies the pure [`crate::reconcile`] decision through
/// [`Store::reconcile_proposals`]: the balance half invalidates (`Superseded`) reservations the
/// spendable, as of the balance wallet's last sync, can no longer fund, and `confirmed_txids` promotes a locally-`Sent`
/// proposal to `Confirmed`. It does not sync: it reads the ceremony wallet as of that wallet's last
/// sync, so a settle that needs the chain as it is now syncs first.
///
/// `records` is where the sends' records are kept (`None` reads none): a payment whose send is on
/// record and not settled is held, never superseded. `ceremony` is the wallet those sends were made
/// from: with it, a held payment whose transaction it shows mined is recorded as sent first. Without
/// it the payment is held and nothing is promoted.
pub fn reconcile_vault(
    store: &mut Store,
    wallet: &dyn WalletReader,
    records: Option<&Path>,
    ceremony: Option<&dyn WalletReader>,
    vault_id: &str,
) -> Result<crate::reconcile::ReconcileReport, String> {
    let mut held_ids = std::collections::HashSet::new();
    let mut mined: Vec<String> = Vec::new();
    if let Some(records) = records {
        let dir = crate::helper::proposal_file_stem(vault_id);
        // A payment whose send is on record is not a reservation the chain may take back: it may be
        // on the network already. Those that the ceremony wallet shows mined are recorded as sent
        // first (`promote_from`, the one decider the coordinator uses too), so they read Confirmed
        // below. Without a ceremony wallet nothing can be promoted, but the payment is still held.
        let all = vault_proposals(store, vault_id)?;
        let attempts = held_attempts(records, &dir, &all);
        if let (Some(ceremony), false) = (ceremony, attempts.is_empty()) {
            // The wallet the send used, not the balance wallet, which may be another or absent.
            match ceremony.confirmed_txids() {
                Ok(m) => mined = m,
                Err(e) => eprintln!(
                    "konclave serve: could not read the ceremony wallet of vault {} as of its last sync, to settle sends: {}",
                    crate::helper::short_id(&dir),
                    crate::helper::loggable(vault_id, &e)
                ),
            }
            let cell = std::cell::RefCell::new(&mut *store);
            crate::send_record::promote_from(records, &mined, attempts, |id| {
                // The bridge promotes only a payment that reads ready, superseded or expired: a
                // rejected, awaiting or draft one is left as it is (the hosted coordinator offers
                // every proposal it has).
                let rec = all.iter().find(|r| {
                    use crate::proposal::ProposalState as S;
                    r.id == id && matches!(r.state, S::Ready | S::Superseded | S::Expired)
                })?;
                Some(BridgeTarget {
                    store: &cell,
                    rec: rec.clone(),
                    vault: dir.clone(),
                })
            });
        }
        // Held now: what is still on record and not sent, a record that cannot be read included (it
        // refuses every send for its proposal, and nothing says the payment did not go out).
        let all = vault_proposals(store, vault_id)?;
        held_ids = held_payments(records, &dir, &all).into_keys().collect();
    }
    let bal = wallet.balance()?;
    let mut confirmed_txids = wallet.confirmed_txids()?;
    // What the ceremony wallet showed mined counts too, so a payment just recorded as sent is
    // confirmed in this pass and not the next.
    confirmed_txids.extend(mined);
    let snapshot = crate::reconcile::ChainSnapshot {
        // Include the Ironwood pool: post-NU6.3 a vault's spendable lives there, and reconciling
        // against Orchard-only would read 0 and wrongly supersede live reservations.
        spendable: bal.shielded_spendable(),
        confirmed_txids,
    };
    store
        .reconcile_proposals(vault_id, &snapshot, &held_ids)
        .map_err(|e| e.to_string())
}

fn reconcile_report_json(report: &crate::reconcile::ReconcileReport) -> serde_json::Value {
    use crate::reconcile::Outcome;
    let changes: Vec<serde_json::Value> = report
        .changes()
        .map(|d| {
            let (outcome, reason) = match &d.outcome {
                Outcome::Confirm => ("confirm", None),
                Outcome::Invalidate { reason } => ("invalidate", Some(reason.clone())),
                Outcome::Unchanged => ("unchanged", None),
            };
            serde_json::json!({ "id": d.id, "outcome": outcome, "reason": reason })
        })
        .collect();
    serde_json::json!({
        "diverged": report.diverged(),
        "reserved_live": report.reserved_live.as_u64(),
        "over_reserved": report.over_reserved.as_u64(),
        "changes": changes,
    })
}

/// The wallet the bridge's sends were made from, when a send path is wired. It is not the balance
/// wallet, which may be another or absent, and it is the one that shows a send mined.
fn ceremony_wallet(cfg: &Config) -> Option<LiveWallet> {
    cfg.ceremony.as_ref().map(|sc| LiveWallet {
        devtool: sc.devtool.clone(),
        wallet_dir: sc.wallet_dir.clone(),
        server: sc.lightwalletd.clone(),
    })
}

/// `POST /api/vault/reconcile` - reconcile this vault's proposals against what the balance wallet
/// and the ceremony wallet show as of their last sync (§8, on-chain wins); it syncs neither. Needs a
/// live wallet; returns the reconciliation report so the UI can show
/// what the chain changed (a payment another device already sent, a now-unfundable reservation).
fn reconcile_handler(cfg: &Config, want: Option<&str>) -> Response {
    let wallet = match cfg.wallet.as_ref() {
        Some(w) => w,
        None => return bad("reconciliation needs a live wallet balance", "no wallet"),
    };
    let mut store = match open_store(cfg) {
        Ok(s) => s,
        Err(r) => return r,
    };
    let vault_id = match resolve_vault_id(&store, want) {
        Ok(Some(id)) => id,
        Ok(None) => return bad("no vault on this device", "no vault"),
        Err(r) => return r,
    };
    // The records of earlier sends are read whether or not a send path is wired: a payment whose
    // send is on record is held either way. Only the promotion needs the wallet the sends used.
    let records = send_records_dir(cfg);
    let ceremony = ceremony_wallet(cfg);
    match reconcile_vault(
        &mut store,
        wallet.as_ref(),
        Some(records.as_path()),
        ceremony.as_ref().map(|w| w as &dyn WalletReader),
        &vault_id,
    ) {
        Ok(report) => Response::json(200, &reconcile_report_json(&report)),
        Err(e) => Response::json(500, &serde_json::json!({"error": "reconcile", "detail": e})),
    }
}

#[cfg(test)]
mod tests {

    /// #1053. The local bridge answers an expired destination as the coordinator does, by its line
    /// on a payroll, and leaves any other failure the 502 it was.
    #[test]
    fn the_bridge_answers_an_expired_destination_as_the_coordinator_does() {
        use crate::send::{DestinationExpired, Expiry, PayrollDest, SpendPlan};
        let d = DestinationExpired {
            line: 0,
            expiry: Expiry::ExpiresTooSoon,
        };
        let failed = |code: i32, stdout: String| crate::tools::ToolError::NonZero {
            program: "konclave-signer".into(),
            code: Some(code),
            stderr: String::new(),
            stdout,
        };
        let payroll = SpendPlan::Payroll {
            lines: vec![PayrollDest {
                address: "u1x".into(),
                value_zat: 1,
                memo: None,
            }],
        };
        let r = super::prepare_failed(failed(4, d.to_line()), &payroll);
        assert_eq!(r.status, 422);
        let b: serde_json::Value = serde_json::from_slice(&r.body).unwrap();
        assert_eq!(b, crate::send::destination_expired_body(d, true));
        assert_eq!(b["line"], 1);
        assert_eq!(
            super::prepare_failed(failed(1, d.to_line()), &payroll).status,
            502
        );
    }

    #[test]
    fn the_served_page_carries_a_content_security_policy() {
        // #268: the document that runs the WASM signer must ship a CSP that blocks inline script.
        // Serving no CSP (as it did) leaves the key-share guarantee with no backstop against XSS.
        let dir = std::env::temp_dir().join(format!("konclave-csp-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        std::fs::write(dir.join("index.html"), b"<!doctype html><title>x</title>").unwrap();
        let r = serve_static(&dir, "/");
        let csp = r
            .headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("content-security-policy"))
            .map(|(_, v)| v.clone());
        let _ = std::fs::remove_dir_all(&dir);
        let csp = csp.expect("the served page must carry a Content-Security-Policy header");
        assert!(
            crate::csp::blocks_inline_script(&csp),
            "the served CSP must block inline script"
        );
        assert!(
            crate::csp::allows_wasm(&csp),
            "the served CSP must allow the WASM signer"
        );
    }
    use super::*;

    /// No API answer of the local bridge may be kept by the browser's HTTP cache, a refusal
    /// included; the page itself is not affected.
    #[test]
    fn no_api_answer_may_be_kept_by_the_browser_cache() {
        let cfg = cfg_with(tmp_db(), None);
        let cache = |r: &Response| {
            r.headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case("Cache-Control"))
                .map(|(_, v)| v.clone())
        };
        let ok = handle_secured(
            &cfg,
            "tok",
            "GET",
            "/api/health",
            b"",
            Some("127.0.0.1:8787"),
            None,
            None,
        );
        let refused = handle_secured(
            &cfg,
            "tok",
            "GET",
            "/api/health",
            b"",
            Some("evil.example"),
            None,
            None,
        );
        assert_eq!(cache(&ok).as_deref(), Some("no-store"));
        assert_eq!(cache(&refused).as_deref(), Some("no-store"));
    }

    /// Starts the bridge's real request loop on a port of its own, writes `request` (in pieces, so a
    /// body can stream), and returns the head of the answer, lowercased.
    fn bridge_answer_head(pieces: &[&[u8]]) -> String {
        use std::io::{Read, Write};
        let server = tiny_http::Server::http("127.0.0.1:0").expect("bind");
        let addr = server.server_addr().to_ip().expect("ip address");
        std::thread::spawn(move || {
            serve_on(
                &server,
                &cfg_with(tmp_db(), None),
                &new_session_token().unwrap(),
            )
        });
        let mut conn = std::net::TcpStream::connect(addr).expect("connect");
        conn.set_read_timeout(Some(std::time::Duration::from_secs(10)))
            .expect("timeout");
        for piece in pieces {
            // The server may answer and stop reading before the last piece; that is not a failure.
            if conn.write_all(piece).is_err() {
                break;
            }
        }
        let mut head = Vec::new();
        let mut byte = [0u8; 1];
        while !head.ends_with(b"\r\n\r\n") {
            conn.read_exact(&mut byte).expect("read the answer head");
            head.push(byte[0]);
        }
        String::from_utf8_lossy(&head).to_ascii_lowercase()
    }

    /// The bridge serves one request at a time, so a connection that announced a body and then
    /// stopped sending held the whole bridge. It now ends at the socket timeout and the next
    /// request is answered.
    #[test]
    fn a_body_that_stops_arriving_does_not_stop_the_bridge() {
        use std::io::{Read, Write};
        use std::time::{Duration, Instant};
        let listener =
            konclave_http::body::listen_with_timeout("127.0.0.1:0", Duration::from_millis(300))
                .unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tiny_http::Server::from_listener(listener, None).unwrap();
        std::thread::spawn(move || {
            serve_on(
                &server,
                &cfg_with(tmp_db(), None),
                &new_session_token().unwrap(),
            )
        });
        let mut stalled = std::net::TcpStream::connect(addr).unwrap();
        stalled
            .write_all(b"POST /api/x HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 4096\r\n\r\n{")
            .unwrap();
        std::thread::sleep(Duration::from_millis(100));
        let t = Instant::now();
        let mut c = std::net::TcpStream::connect(addr).unwrap();
        c.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        c.write_all(b"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
            .unwrap();
        let mut got = [0u8; 32];
        let n = c.read(&mut got).unwrap_or(0);
        assert!(n > 0 && got.starts_with(b"HTTP/1.1 "), "no answer");
        assert!(t.elapsed() < Duration::from_secs(3));
        drop(stalled);
    }

    /// A connection that fails while its body is read gets `400`, and the handler never runs on
    /// the empty body it would otherwise have been given.
    #[test]
    fn a_body_the_connection_fails_to_deliver_is_refused_not_read_as_empty() {
        struct Broken;
        impl std::io::Read for Broken {
            fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
                Err(std::io::ErrorKind::ConnectionReset.into())
            }
        }
        let refused =
            bridge_body(&mut Broken, Some(64), false).expect_err("a failed read is refused");
        assert_eq!(refused.status, 400);
        assert_eq!(
            refused.body,
            konclave_http::body::BodyRefusal::Unreadable
                .json()
                .as_bytes()
        );
        // A body that stops arriving keeps its 408, with the same bytes as before.
        struct Stalled;
        impl std::io::Read for Stalled {
            fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
                Err(std::io::ErrorKind::TimedOut.into())
            }
        }
        let slow =
            bridge_body(&mut Stalled, Some(64), false).expect_err("a stalled body is refused");
        assert_eq!(slow.status, 408);
        assert_eq!(slow.content_type, "application/json; charset=utf-8");
        assert_eq!(
            slow.body,
            br#"{"error":"the request body took too long to arrive"}"#.to_vec()
        );
        // The other answers keep their codes.
        assert_eq!(
            bridge_body(&mut &b"{}"[..], Some(2), false).ok(),
            Some(b"{}".to_vec())
        );
        assert_eq!(
            bridge_body(&mut &b""[..], None, true)
                .err()
                .map(|r| r.status),
            Some(400)
        );
        let over = konclave_http::MAX_BODY as usize + 1;
        assert_eq!(
            bridge_body(&mut &b""[..], Some(over), false)
                .err()
                .map(|r| r.status),
            Some(413)
        );
    }

    /// A bridge that receives no connection for longer than the socket timeout still answers the
    /// next one: a quiet stretch never ends it.
    #[test]
    fn a_quiet_bridge_still_answers_the_next_request() {
        use std::io::{Read, Write};
        use std::time::Duration;
        let listener =
            konclave_http::body::listen_with_timeout("127.0.0.1:0", Duration::from_millis(200))
                .unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tiny_http::Server::from_listener(listener, None).unwrap();
        std::thread::spawn(move || {
            serve_on(
                &server,
                &cfg_with(tmp_db(), None),
                &new_session_token().unwrap(),
            )
        });
        std::thread::sleep(Duration::from_millis(700));
        let mut c = std::net::TcpStream::connect(addr).unwrap();
        c.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        c.write_all(b"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
            .unwrap();
        let mut got = [0u8; 32];
        let n = c.read(&mut got).unwrap_or(0);
        assert!(n > 0 && got.starts_with(b"HTTP/1.1 "), "no answer");
    }

    /// A chunked body announces no length, so the size limit has to hold while reading it: over
    /// 2 MiB is refused with `413` like a body that announces its length.
    #[test]
    fn a_chunked_body_over_the_limit_is_refused() {
        let chunk = vec![b'a'; 64 * 1024];
        let mut framed = format!("{:x}\r\n", chunk.len()).into_bytes();
        framed.extend_from_slice(&chunk);
        framed.extend_from_slice(b"\r\n");
        let mut pieces: Vec<&[u8]> = vec![
            b"POST /api/proposals HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n",
        ];
        // 33 chunks of 64 KiB: 2 MiB and one chunk more.
        for _ in 0..33 {
            pieces.push(&framed);
        }
        pieces.push(b"0\r\n\r\n");
        let head = bridge_answer_head(&pieces);
        assert!(head.starts_with("http/1.1 413"), "{head}");
        assert!(head.contains("\r\ncache-control: no-store\r\n"), "{head}");
    }

    /// A chunked body of `size` bytes, framed in 64 KiB chunks, posted to an API route.
    fn chunked_post(size: usize) -> Vec<u8> {
        let mut out =
            b"POST /api/proposals HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n"
                .to_vec();
        let mut left = size;
        while left > 0 {
            let n = left.min(64 * 1024);
            out.extend_from_slice(format!("{n:x}\r\n").as_bytes());
            out.extend(std::iter::repeat_n(b'a', n));
            out.extend_from_slice(b"\r\n");
            left -= n;
        }
        out.extend_from_slice(b"0\r\n\r\n");
        out
    }

    /// The limit is inclusive: a chunked body of exactly 2 MiB reaches the handler, one byte more
    /// is refused.
    #[test]
    fn a_chunked_body_is_held_to_the_limit_at_its_edge() {
        let max = konclave_http::MAX_BODY as usize;
        let at = bridge_answer_head(&[&chunked_post(max)]);
        assert!(at.starts_with("http/1.1 403"), "exactly the limit: {at}");
        let over = bridge_answer_head(&[&chunked_post(max + 1)]);
        assert!(over.starts_with("http/1.1 413"), "one byte over: {over}");
    }

    /// The bound holds while the body is still arriving: a chunked body that has passed the limit
    /// and never ends is refused once the limit is crossed, not read until the sender stops.
    #[test]
    fn an_unfinished_chunked_body_over_the_limit_is_refused_while_it_streams() {
        let max = konclave_http::MAX_BODY as usize;
        let mut request = chunked_post(max + 64 * 1024);
        // Drop the final chunk: the connection stays open and the body never ends.
        request.truncate(request.len() - b"0\r\n\r\n".len());
        let head = bridge_answer_head(&[&request]);
        assert!(head.starts_with("http/1.1 413"), "{head}");
    }

    /// The bound does not refuse a chunked body under the limit: it reaches the handler.
    #[test]
    fn a_chunked_body_under_the_limit_reaches_the_handler() {
        let head = bridge_answer_head(&[
            b"POST /api/proposals HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n",
            b"2\r\n{}\r\n0\r\n\r\n",
        ]);
        // 403 is the session-token check in handle_secured: the size and upgrade checks let it through.
        assert!(head.starts_with("http/1.1 403"), "{head}");
    }

    /// The bridge has no use for a protocol upgrade, and such a request hands the reader the raw
    /// connection: it is refused before anything is read, rather than held open.
    #[test]
    fn an_upgrade_request_is_refused_without_reading() {
        let head = bridge_answer_head(&[
            b"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
        ]);
        assert!(head.starts_with("http/1.1 400"), "{head}");
        assert!(head.contains("\r\ncache-control: no-store\r\n"), "{head}");
    }

    /// A browser asks for an upgrade with several tokens in one header (`keep-alive, Upgrade`), and
    /// tiny_http hands over the raw connection whenever the header contains the word.
    #[test]
    fn an_upgrade_among_other_connection_tokens_is_refused() {
        let head = bridge_answer_head(&[
            b"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive, Upgrade\r\nUpgrade: websocket\r\n\r\n",
        ]);
        assert!(head.starts_with("http/1.1 400"), "{head}");
    }

    /// The size refusal is answered in `serve` before any handler runs, so it is checked through
    /// the real loop: an API request announcing more than 2 MiB gets `413` and `no-store`.
    #[test]
    fn the_size_refusal_is_not_kept_by_the_browser_cache() {
        let request = format!(
            "POST /api/proposals HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: {}\r\n\r\n",
            3 * 1024 * 1024
        );
        let head = bridge_answer_head(&[request.as_bytes()]);
        assert!(head.starts_with("http/1.1 413"), "{head}");
        assert!(head.contains("\r\ncache-control: no-store\r\n"), "{head}");
    }

    struct FakeWallet {
        result: Result<Balance, String>,
    }
    impl WalletReader for FakeWallet {
        fn info(&self) -> Result<ChainInfo, String> {
            Err("not used".into())
        }
        fn balance(&self) -> Result<Balance, String> {
            self.result.clone()
        }
    }

    // A wallet that also reports mined txids, for the reconcile Confirm half.
    struct FakeWalletTx {
        balance: Balance,
        confirmed: Vec<String>,
    }
    impl WalletReader for FakeWalletTx {
        fn info(&self) -> Result<ChainInfo, String> {
            Err("not used".into())
        }
        fn balance(&self) -> Result<Balance, String> {
            Ok(self.balance.clone())
        }
        fn confirmed_txids(&self) -> Result<Vec<String>, String> {
            Ok(self.confirmed.clone())
        }
    }

    /// A path for a test's database with nothing left at it from an earlier process: the database,
    /// its journal files and the record directory beside it. Process ids repeat across runs, so a
    /// path made of the pid and a counter can name a directory an earlier run filled.
    fn fresh_db_path(dir: &std::path::Path, pid: u32, id: u64) -> String {
        let p = dir.join(format!("konclave-test-{pid}-{id}.db"));
        let name = p.to_string_lossy().into_owned();
        for suffix in ["", "-wal", "-shm", "-journal"] {
            let _ = std::fs::remove_file(format!("{name}{suffix}"));
        }
        let _ = std::fs::remove_dir_all(format!("{name}.sends"));
        name
    }

    fn tmp_db() -> String {
        // A unique temp path per test - a process-wide counter is collision-free even
        // under cargo's parallel test threads.
        use std::sync::atomic::{AtomicU64, Ordering};
        static N: AtomicU64 = AtomicU64::new(0);
        let id = N.fetch_add(1, Ordering::Relaxed);
        fresh_db_path(&std::env::temp_dir(), std::process::id(), id)
    }

    #[test]
    fn a_test_database_path_starts_with_nothing_an_earlier_process_left_at_it() {
        let dir = std::env::temp_dir().join(format!("konclave-fresh-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let name = dir
            .join("konclave-test-1-1.db")
            .to_string_lossy()
            .into_owned();
        std::fs::write(&name, b"old").unwrap();
        std::fs::write(format!("{name}-wal"), b"old").unwrap();
        std::fs::create_dir_all(format!("{name}.sends/vault/send-attempts")).unwrap();
        std::fs::write(format!("{name}.sends/vault/send-attempts/p.json"), b"{}").unwrap();
        let fresh = fresh_db_path(&dir, 1, 1);
        assert_eq!(fresh, name);
        assert!(!std::path::Path::new(&fresh).exists(), "the old database");
        assert!(
            !std::path::Path::new(&format!("{name}-wal")).exists(),
            "the old journal"
        );
        assert!(
            !std::path::Path::new(&format!("{name}.sends")).exists(),
            "the old send records"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn cfg_with(db: String, wallet: Option<Box<dyn WalletReader>>) -> Config {
        Config::new(std::env::temp_dir(), db, wallet, None)
    }

    fn body_json(r: &Response) -> serde_json::Value {
        serde_json::from_slice(&r.body).expect("json body")
    }

    // A wallet that reports a transaction history, for the /api/transactions parity route (#211).
    struct FakeWalletHist {
        txs: Vec<crate::wallet::WalletTx>,
    }
    impl WalletReader for FakeWalletHist {
        fn info(&self) -> Result<ChainInfo, String> {
            Err("not used".into())
        }
        fn balance(&self) -> Result<Balance, String> {
            Err("not used".into())
        }
        fn transactions(&self) -> Result<Vec<crate::wallet::WalletTx>, String> {
            Ok(self.txs.clone())
        }
    }

    #[test]
    fn transactions_route_empty_without_wallet() {
        let cfg = cfg_with(tmp_db(), None);
        let r = handle(&cfg, "GET", "/api/transactions", b"");
        assert_eq!(r.status, 200);
        assert_eq!(body_json(&r)["transactions"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn transactions_route_returns_history() {
        use crate::wallet::WalletTx;
        let txs = vec![
            WalletTx {
                txid: "aa".into(),
                mined_height: None,
            },
            WalletTx {
                txid: "bb".into(),
                mined_height: Some(100),
            },
        ];
        let cfg = cfg_with(tmp_db(), Some(Box::new(FakeWalletHist { txs })));
        let r = handle(&cfg, "GET", "/api/transactions", b"");
        assert_eq!(r.status, 200);
        let arr = body_json(&r)["transactions"].as_array().unwrap().clone();
        assert_eq!(arr.len(), 2);
        assert_eq!(arr[0]["txid"], "aa");
        assert_eq!(arr[0]["mined_height"], serde_json::Value::Null);
        assert_eq!(arr[1]["txid"], "bb");
        assert_eq!(arr[1]["mined_height"], 100);
    }

    // ---- multi-device reconciliation trigger (§8) ----

    fn bal(orchard: u64) -> Balance {
        Balance {
            chain_tip_height: 1,
            orchard_spendable: Zatoshis::from_u64(orchard).unwrap(),
            ironwood_spendable: Zatoshis::ZERO,
            sapling_spendable: Zatoshis::ZERO,
            transparent_spendable: Zatoshis::ZERO,
            total: Zatoshis::from_u64(orchard).unwrap(),
        }
    }

    fn seed_reservation(db: &str, id: &str, value: u64) {
        let mut store = Store::open(db).unwrap();
        if store.list_vaults().unwrap().is_empty() {
            store
                .save_vault(&VaultRecord {
                    id: "v".into(),
                    name: "V".into(),
                    quorum: crate::proposal::Quorum::new(2, 3).unwrap(),
                    group_pubkey: "g".into(),
                    orchard_address: "a".into(),
                    ufvk: "u".into(),
                    server_url: None,
                })
                .unwrap();
        }
        store
            .insert_proposal(&ProposalRecord {
                id: id.into(),
                vault_id: "v".into(),
                kind: ProposalKind::Payment,
                state: crate::proposal::ProposalState::Ready,
                proposer: "alice".into(),
                value_total: Zatoshis::from_u64(value).unwrap(),
                memo: None,
                to_address: Some("u1x".into()),
                expiry_unix: None,
                txid: None,
                created_at: Some(1),
                approvals: vec![],
                refusals: vec![],
            })
            .unwrap();
    }

    #[test]
    fn reconcile_vault_supersedes_a_reservation_the_chain_cannot_fund() {
        let db = tmp_db();
        seed_reservation(&db, "big", 80_000);
        let mut store = Store::open(&db).unwrap();
        let wallet = FakeWallet {
            result: Ok(bal(50_000)),
        };

        let report = reconcile_vault(&mut store, &wallet, None, None, "v").unwrap();

        assert!(report.diverged());
        assert_eq!(report.over_reserved.as_u64(), 30_000);
        assert_eq!(
            store.get_proposal("big").unwrap().unwrap().state,
            crate::proposal::ProposalState::Superseded
        );
    }

    fn seed_sent(db: &str, txid: &str) {
        let mut store = Store::open(db).unwrap();
        if store.list_vaults().unwrap().is_empty() {
            store
                .save_vault(&VaultRecord {
                    id: "v".into(),
                    name: "V".into(),
                    quorum: crate::proposal::Quorum::new(2, 3).unwrap(),
                    group_pubkey: "g".into(),
                    orchard_address: "a".into(),
                    ufvk: "u".into(),
                    server_url: None,
                })
                .unwrap();
        }
        store
            .insert_proposal(&ProposalRecord {
                id: "sent".into(),
                vault_id: "v".into(),
                kind: ProposalKind::Payment,
                state: crate::proposal::ProposalState::Sent,
                proposer: "alice".into(),
                value_total: Zatoshis::from_u64(10_000).unwrap(),
                memo: None,
                to_address: Some("u1x".into()),
                expiry_unix: None,
                txid: Some(txid.into()),
                created_at: Some(1),
                approvals: vec![],
                refusals: vec![],
            })
            .unwrap();
    }

    #[test]
    fn reconcile_vault_promotes_a_sent_proposal_whose_txid_is_mined() {
        let db = tmp_db();
        seed_sent(&db, "deadbeefcafef00d");
        let mut store = Store::open(&db).unwrap();
        // the wallet reports that txid as mined -> the Sent proposal is promoted to Confirmed.
        let wallet = FakeWalletTx {
            balance: bal(0),
            confirmed: vec!["deadbeefcafef00d".into()],
        };

        let report = reconcile_vault(&mut store, &wallet, None, None, "v").unwrap();

        assert!(report.diverged());
        assert_eq!(
            store.get_proposal("sent").unwrap().unwrap().state,
            crate::proposal::ProposalState::Confirmed
        );
    }

    #[test]
    fn reconcile_vault_leaves_a_sent_proposal_whose_txid_is_not_yet_mined() {
        let db = tmp_db();
        seed_sent(&db, "deadbeefcafef00d");
        let mut store = Store::open(&db).unwrap();
        // wallet lists no mined txids -> the Sent proposal stays Sent (balance is ample, no supersede).
        let wallet = FakeWalletTx {
            balance: bal(1_000_000),
            confirmed: vec![],
        };

        reconcile_vault(&mut store, &wallet, None, None, "v").unwrap();

        assert_eq!(
            store.get_proposal("sent").unwrap().unwrap().state,
            crate::proposal::ProposalState::Sent
        );
    }

    // ---- a payment whose send is on record (held) ----

    use crate::proposal::ProposalState as St;

    fn records_of(db: &str) -> PathBuf {
        PathBuf::from(format!("{db}.sends"))
    }

    /// A proposal of `vault` in `state`, creating the vault on first use.
    fn seed_proposal(db: &str, vault: &str, id: &str, state: St, value: u64, created_at: i64) {
        let mut store = Store::open(db).unwrap();
        if store.get_vault(vault).unwrap().is_none() {
            store
                .save_vault(&VaultRecord {
                    id: vault.into(),
                    name: "V".into(),
                    quorum: crate::proposal::Quorum::new(2, 3).unwrap(),
                    group_pubkey: "g".into(),
                    orchard_address: "a".into(),
                    ufvk: "u".into(),
                    server_url: None,
                })
                .unwrap();
        }
        store
            .insert_proposal(&ProposalRecord {
                id: id.into(),
                vault_id: vault.into(),
                kind: ProposalKind::Payment,
                state,
                proposer: "alice".into(),
                value_total: Zatoshis::from_u64(value).unwrap(),
                memo: None,
                to_address: Some("u1x".into()),
                expiry_unix: None,
                txid: None,
                created_at: Some(created_at),
                approvals: vec![],
                refusals: vec![],
            })
            .unwrap();
    }

    const TX_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa11";
    const TX_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb22";

    /// The record a send leaves before it broadcasts, filed under `vault`'s file-safe name.
    fn seed_attempt(db: &str, vault: &str, proposal: &str, txid: &str) {
        crate::send_record::record_attempt(
            &records_of(db),
            &crate::send_record::Attempt {
                version: 1,
                proposal_id: proposal.into(),
                vault_id: crate::helper::proposal_file_stem(vault),
                txid: txid.into(),
                reported_txid: None,
                sighash: "ab".repeat(32),
                signatures: vec![],
                expiry_height: 0,
                branch_id: None,
                recorded_at_unix: 1,
            },
        )
        .unwrap();
    }

    fn state_of(store: &Store, id: &str) -> St {
        store.get_proposal(id).unwrap().unwrap().state
    }

    /// Reconcile `vault` as the handler does with a ceremony: `spendable` on the balance wallet,
    /// `mined` on the ceremony wallet.
    fn reconcile_held(db: &str, vault: &str, spendable: u64, mined: &[&str]) -> Store {
        let mut store = Store::open(db).unwrap();
        let wallet = FakeWalletTx {
            balance: bal(spendable),
            confirmed: vec![],
        };
        let ceremony = FakeWalletTx {
            balance: bal(0),
            confirmed: mined.iter().map(|t| t.to_string()).collect(),
        };
        let records = records_of(db);
        reconcile_vault(
            &mut store,
            &wallet,
            Some(records.as_path()),
            Some(&ceremony as &dyn WalletReader),
            vault,
        )
        .unwrap();
        store
    }

    #[test]
    fn a_ready_payment_with_its_send_on_record_is_not_superseded_while_it_is_not_mined() {
        let db = tmp_db();
        seed_proposal(&db, "v", "p1", St::Ready, 80_000, 1);
        seed_attempt(&db, "v", "p1", TX_A);
        let store = reconcile_held(&db, "v", 10_000, &[]);
        assert_eq!(state_of(&store, "p1"), St::Ready);

        // The pair: the same proposal with no send on record is superseded.
        let db = tmp_db();
        seed_proposal(&db, "v", "p1", St::Ready, 80_000, 1);
        let store = reconcile_held(&db, "v", 10_000, &[]);
        assert_eq!(state_of(&store, "p1"), St::Superseded);
    }

    #[test]
    fn a_ready_payment_found_mined_is_sent_and_then_confirmed_in_the_same_pass() {
        let db = tmp_db();
        seed_proposal(&db, "v", "p1", St::Ready, 80_000, 1);
        seed_attempt(&db, "v", "p1", TX_A);
        let store = reconcile_held(&db, "v", 0, &[TX_A]);
        let p = store.get_proposal("p1").unwrap().unwrap();
        assert_eq!(p.state, St::Confirmed);
        assert_eq!(p.txid.as_deref(), Some(TX_A));
    }

    #[test]
    fn a_record_that_cannot_be_read_holds_the_payment_as_well() {
        let db = tmp_db();
        seed_proposal(&db, "v", "p1", St::Ready, 80_000, 1);
        let dir = crate::send_record::attempts_dir(&records_of(&db), "v");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("p1.json"), "{ not json").unwrap();
        let store = reconcile_held(&db, "v", 10_000, &[TX_A]);
        assert_eq!(state_of(&store, "p1"), St::Ready);
    }

    #[test]
    fn a_payment_the_book_called_superseded_or_expired_is_sent_when_its_send_is_found_mined() {
        let db = tmp_db();
        seed_proposal(&db, "v", "p1", St::Superseded, 50_000, 1);
        seed_proposal(&db, "v", "p2", St::Expired, 50_000, 2);
        seed_attempt(&db, "v", "p1", TX_A);
        seed_attempt(&db, "v", "p2", TX_B);
        let store = reconcile_held(&db, "v", 0, &[TX_A, TX_B]);
        assert_eq!(state_of(&store, "p1"), St::Confirmed);
        assert_eq!(state_of(&store, "p2"), St::Confirmed);
    }

    #[test]
    fn a_mined_payment_does_not_cost_a_newer_one_its_place() {
        // `p1` went out and took the notes; `p2` fits in what is left. Counting `p1` as a live
        // reservation would have superseded `p2` in its place.
        let db = tmp_db();
        seed_proposal(&db, "v", "p1", St::Ready, 50_000, 1);
        seed_proposal(&db, "v", "p2", St::Ready, 50_000, 2);
        seed_attempt(&db, "v", "p1", TX_A);
        let store = reconcile_held(&db, "v", 50_000, &[TX_A]);
        assert_eq!(state_of(&store, "p1"), St::Confirmed);
        assert_eq!(state_of(&store, "p2"), St::Ready);
    }

    #[test]
    fn two_mined_payments_of_one_vault_are_both_recorded() {
        let db = tmp_db();
        seed_proposal(&db, "v", "p1", St::Ready, 10_000, 1);
        seed_proposal(&db, "v", "p2", St::Ready, 10_000, 2);
        seed_attempt(&db, "v", "p1", TX_A);
        seed_attempt(&db, "v", "p2", TX_B);
        let store = reconcile_held(&db, "v", 0, &[TX_A, TX_B]);
        assert_eq!(state_of(&store, "p1"), St::Confirmed);
        assert_eq!(state_of(&store, "p2"), St::Confirmed);
    }

    #[test]
    fn a_record_filed_under_a_name_two_vaults_share_settles_only_its_own_vaults_proposal() {
        // `v1` and `v_1` are one directory name. The attempt is for `v1`'s `p1`; reconciling `v_1`
        // must not promote it, though the record is there and its transaction is mined.
        let db = tmp_db();
        seed_proposal(&db, "v1", "p1", St::Ready, 10_000, 1);
        seed_proposal(&db, "v_1", "q1", St::Ready, 10_000, 1);
        seed_attempt(&db, "v1", "p1", TX_A);
        let store = reconcile_held(&db, "v_1", 1_000_000, &[TX_A]);
        assert_eq!(
            state_of(&store, "p1"),
            St::Ready,
            "another vault's proposal"
        );
        assert_eq!(state_of(&store, "q1"), St::Ready);
    }

    #[test]
    fn a_ceremony_wallet_that_cannot_be_read_leaves_the_payment_held() {
        struct Down;
        impl WalletReader for Down {
            fn info(&self) -> Result<ChainInfo, String> {
                Err("down".into())
            }
            fn balance(&self) -> Result<Balance, String> {
                Err("down".into())
            }
            fn confirmed_txids(&self) -> Result<Vec<String>, String> {
                Err("down".into())
            }
        }
        let db = tmp_db();
        seed_proposal(&db, "v", "p1", St::Ready, 80_000, 1);
        seed_attempt(&db, "v", "p1", TX_A);
        let mut store = Store::open(&db).unwrap();
        let wallet = FakeWallet {
            result: Ok(bal(10_000)),
        };
        let records = records_of(&db);
        reconcile_vault(
            &mut store,
            &wallet,
            Some(records.as_path()),
            Some(&Down as &dyn WalletReader),
            "v",
        )
        .unwrap();
        assert_eq!(state_of(&store, "p1"), St::Ready);
    }

    #[test]
    fn a_record_for_one_id_does_not_settle_another_that_files_under_the_same_stem() {
        // `p1` and `p_1` are one file name. The attempt is for `p1`; `p_1` is a different payment.
        // Either could be listed first, so both orders are run.
        for (first, second) in [(1, 2), (2, 1)] {
            let db = tmp_db();
            seed_proposal(&db, "v", "p1", St::Ready, 10_000, first);
            seed_proposal(&db, "v", "p_1", St::Ready, 10_000, second);
            seed_attempt(&db, "v", "p1", TX_A);
            let store = reconcile_held(&db, "v", 1_000_000, &[TX_A]);
            assert_eq!(state_of(&store, "p1"), St::Confirmed);
            let other = store.get_proposal("p_1").unwrap().unwrap();
            assert_eq!(other.state, St::Ready, "order {first},{second}");
            assert_eq!(other.txid, None, "it took the other payment's txid");
        }
    }

    /// Writes `p1.json` under the vault's send records so it cannot be read.
    fn seed_unreadable_record(db: &str, vault: &str, stem: &str) {
        let dir = crate::send_record::attempts_dir(
            &records_of(db),
            &crate::helper::proposal_file_stem(vault),
        );
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(format!("{stem}.json")), "{ not json").unwrap();
    }

    #[test]
    fn an_unreadable_record_holds_the_other_payment_under_its_stem_when_one_id_equals_the_stem() {
        // `p1` has left; `p_1` files under the same stem and has not. The file `p1.json` cannot be
        // read, so it may be either payment's: `p_1` stays held and is not superseded.
        let db = tmp_db();
        seed_proposal(&db, "v", "p1", St::Sent, 10_000, 1);
        seed_proposal(&db, "v", "p_1", St::Ready, 80_000, 2);
        seed_unreadable_record(&db, "v", "p1");
        let store = reconcile_held(&db, "v", 0, &[]);
        assert_eq!(state_of(&store, "p_1"), St::Ready);
    }

    #[test]
    fn an_unreadable_record_is_settled_only_when_every_payment_under_its_stem_has_left() {
        // `p_1` has left, `p__1` has not: one that is sent does not settle the file for the other.
        let db = tmp_db();
        seed_proposal(&db, "v", "p_1", St::Sent, 10_000, 1);
        seed_proposal(&db, "v", "p__1", St::Ready, 80_000, 2);
        seed_unreadable_record(&db, "v", "p1");
        let store = reconcile_held(&db, "v", 0, &[]);
        assert_eq!(state_of(&store, "p__1"), St::Ready);
        // And when both have left, nothing is held for it.
        let db = tmp_db();
        seed_proposal(&db, "v", "p_1", St::Sent, 10_000, 1);
        seed_proposal(&db, "v", "p__1", St::Confirmed, 10_000, 2);
        seed_proposal(&db, "v", "q", St::Ready, 80_000, 3);
        seed_unreadable_record(&db, "v", "p1");
        let store = reconcile_held(&db, "v", 0, &[]);
        assert_eq!(state_of(&store, "q"), St::Superseded);
    }

    #[test]
    fn the_boot_list_names_an_unreadable_record_whose_stem_equals_a_sent_id() {
        let db = tmp_db();
        seed_proposal(&db, "v", "p1", St::Sent, 10_000, 1);
        seed_proposal(&db, "v", "p_1", St::Ready, 10_000, 2);
        seed_unreadable_record(&db, "v", "p1");
        let held = boot_held_payments(&cfg_with(db, None));
        assert_eq!(held.len(), 1, "{held:?}");
        assert!(held[0].unreadable);
    }

    #[test]
    fn the_boot_list_names_an_unreadable_record_with_no_payment_under_its_stem() {
        let db = tmp_db();
        seed_proposal(&db, "v", "other", St::Sent, 10_000, 1);
        seed_unreadable_record(&db, "v", "ghost");
        let held = boot_held_payments(&cfg_with(db, None));
        assert_eq!(held.len(), 1, "{held:?}");
        assert!(held[0].unreadable && held[0].proposal == "ghost");
    }

    #[test]
    fn the_boot_list_reads_each_vaults_own_proposals() {
        // `a` holds a payment; `b` has a finished one. Each record is judged by its own vault.
        let db = tmp_db();
        seed_proposal(&db, "a", "held", St::Ready, 10_000, 1);
        seed_proposal(&db, "b", "done", St::Sent, 10_000, 2);
        seed_attempt(&db, "a", "held", TX_A);
        seed_attempt(&db, "b", "done", TX_B);
        let held = boot_held_payments(&cfg_with(db, None));
        assert_eq!(held.len(), 1, "{held:?}");
        assert_eq!(held[0].proposal, "held");
    }

    #[test]
    fn the_boot_list_names_a_record_whose_payment_is_not_in_the_book() {
        // No proposal by that id: the record is held (named), and a sent payment that merely files
        // under the same stem does not settle it.
        let db = tmp_db();
        seed_proposal(&db, "v", "p_1", St::Sent, 10_000, 1);
        seed_attempt(&db, "v", "p1", TX_A);
        seed_attempt(&db, "v", "ghost", TX_B);
        let held = boot_held_payments(&cfg_with(db, None));
        let names: Vec<&str> = held.iter().map(|h| h.proposal.as_str()).collect();
        assert_eq!(names, ["ghost", "p1"], "{held:?}");
    }

    #[test]
    fn a_held_payment_does_not_hold_another_that_files_under_the_same_stem() {
        // The held `p1` takes no reservation; `p_1` is not held, and the notes cannot fund it.
        let db = tmp_db();
        seed_proposal(&db, "v", "p1", St::Ready, 80_000, 1);
        seed_proposal(&db, "v", "p_1", St::Ready, 80_000, 2);
        seed_attempt(&db, "v", "p1", TX_A);
        let store = reconcile_held(&db, "v", 10_000, &[]);
        assert_eq!(state_of(&store, "p1"), St::Ready);
        assert_eq!(state_of(&store, "p_1"), St::Superseded);
    }

    #[test]
    fn a_held_payment_with_an_underscore_in_its_id_is_the_one_held() {
        let db = tmp_db();
        seed_proposal(&db, "v", "p1", St::Ready, 80_000, 1);
        seed_proposal(&db, "v", "p_1", St::Ready, 80_000, 2);
        seed_attempt(&db, "v", "p_1", TX_A);
        let store = reconcile_held(&db, "v", 10_000, &[]);
        assert_eq!(state_of(&store, "p_1"), St::Ready);
        assert_eq!(state_of(&store, "p1"), St::Superseded);
    }

    #[test]
    fn two_vaults_that_share_a_name_do_not_share_a_payment() {
        // `v1`/`p1` and `v_1`/`p_1` file under the same names. The attempt is `v1`'s.
        let db = tmp_db();
        seed_proposal(&db, "v1", "p1", St::Ready, 10_000, 1);
        seed_proposal(&db, "v_1", "p_1", St::Ready, 10_000, 1);
        seed_attempt(&db, "v1", "p1", TX_A);
        let store = reconcile_held(&db, "v_1", 1_000_000, &[TX_A]);
        let other = store.get_proposal("p_1").unwrap().unwrap();
        assert_eq!(other.state, St::Ready);
        assert_eq!(other.txid, None, "it took another vault's txid");
        assert_eq!(state_of(&store, "p1"), St::Ready);
    }

    #[test]
    fn only_a_ready_superseded_or_expired_payment_is_recorded_sent_when_mined() {
        let db = tmp_db();
        for (id, st) in [
            ("rej", St::Rejected),
            ("awa", St::Awaiting),
            ("exp", St::Expired),
            ("dra", St::Draft),
            ("can", St::Cancelled),
        ] {
            seed_proposal(&db, "v", id, st, 10_000, 1);
            seed_attempt(&db, "v", id, TX_A);
        }
        let store = reconcile_held(&db, "v", 1_000_000, &[TX_A]);
        assert_eq!(state_of(&store, "rej"), St::Rejected);
        assert_eq!(state_of(&store, "awa"), St::Awaiting);
        assert_eq!(state_of(&store, "dra"), St::Draft);
        assert_eq!(state_of(&store, "can"), St::Cancelled);
        assert_eq!(state_of(&store, "exp"), St::Confirmed);
    }

    #[test]
    fn a_payment_with_its_send_on_record_is_held_without_a_ceremony_wallet_too() {
        let db = tmp_db();
        seed_proposal(&db, "v", "p1", St::Ready, 80_000, 1);
        seed_attempt(&db, "v", "p1", TX_A);
        let mut store = Store::open(&db).unwrap();
        let wallet = FakeWallet {
            result: Ok(bal(10_000)),
        };
        let records = records_of(&db);
        reconcile_vault(&mut store, &wallet, Some(records.as_path()), None, "v").unwrap();
        assert_eq!(state_of(&store, "p1"), St::Ready);
    }

    /// The route reads the ceremony wallet's mined list, not only the balance wallet's.
    #[cfg(unix)]
    #[test]
    fn the_reconcile_route_records_a_payment_the_ceremony_wallet_shows_mined() {
        let dir = std::env::temp_dir().join(format!("konclave-route-mined-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let _guard = SendDir(dir.clone());
        let list = format!("echo '[{{\"txid\":\"{TX_A}\",\"mined_height\":7}}]'");
        let (sc, _log, listener) = scripted_ceremony(&dir, "exit 1", &list);
        let db = tmp_db();
        seed_proposal(&db, "v", "p1", St::Ready, 80_000, 1);
        seed_attempt(&db, "v", "p1", TX_A);
        let mut cfg = cfg_with(
            db.clone(),
            Some(Box::new(FakeWallet { result: Ok(bal(0)) })),
        );
        cfg.ceremony = Some(sc);
        let r = handle(&cfg, "POST", "/api/vault/reconcile", b"");
        assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
        let store = Store::open(&db).unwrap();
        assert_eq!(state_of(&store, "p1"), St::Confirmed);
        drop(listener);
    }

    /// The route holds a payment whose send is on record when no send path is wired.
    #[test]
    fn the_reconcile_route_holds_a_payment_on_record_with_no_send_path() {
        let db = tmp_db();
        seed_proposal(&db, "v", "p1", St::Ready, 80_000, 1);
        seed_attempt(&db, "v", "p1", TX_A);
        let cfg = cfg_with(
            db.clone(),
            Some(Box::new(FakeWallet {
                result: Ok(bal(10_000)),
            })),
        );
        let r = handle(&cfg, "POST", "/api/vault/reconcile", b"");
        assert_eq!(r.status, 200);
        let store = Store::open(&db).unwrap();
        assert_eq!(state_of(&store, "p1"), St::Ready);
    }

    #[test]
    fn the_boot_list_names_a_held_payment_and_not_a_finished_one() {
        let db = tmp_db();
        seed_proposal(&db, "v", "held", St::Ready, 10_000, 1);
        seed_proposal(&db, "v", "done", St::Sent, 10_000, 2);
        seed_proposal(&db, "v", "conf", St::Confirmed, 10_000, 3);
        seed_attempt(&db, "v", "held", TX_A);
        seed_attempt(&db, "v", "done", TX_B);
        seed_attempt(&db, "v", "conf", TX_B);
        let cfg = cfg_with(db, None);
        let held = boot_held_payments(&cfg);
        assert_eq!(held.len(), 1, "{held:?}");
        assert_eq!(held[0].proposal, "held");
        assert!(!held[0].unreadable);
    }

    #[test]
    fn reconcile_endpoint_returns_the_report_and_persists() {
        let db = tmp_db();
        seed_reservation(&db, "big", 80_000);
        let cfg = cfg_with(
            db.clone(),
            Some(Box::new(FakeWallet {
                result: Ok(bal(50_000)),
            })),
        );

        let r = handle(&cfg, "POST", "/api/vault/reconcile", b"");
        assert_eq!(r.status, 200);
        let j = body_json(&r);
        assert_eq!(j["diverged"], true);
        assert_eq!(j["over_reserved"], 30_000);
        assert_eq!(j["changes"][0]["outcome"], "invalidate");

        // The divergence was persisted, not just reported.
        let store = Store::open(&db).unwrap();
        assert_eq!(
            store.get_proposal("big").unwrap().unwrap().state,
            crate::proposal::ProposalState::Superseded
        );
    }

    #[test]
    fn reconcile_endpoint_without_a_wallet_is_a_clear_400() {
        let cfg = seeded_cfg(None);
        let r = handle(&cfg, "POST", "/api/vault/reconcile", b"");
        assert_eq!(r.status, 400);
        assert_eq!(body_json(&r)["error"], "no wallet");
    }

    // ---- local-bridge security gate (anti CSRF / DNS-rebinding) ----

    #[test]
    fn security_rejects_foreign_host() {
        let cfg = cfg_with(tmp_db(), None);
        let r = handle_secured(
            &cfg,
            "tok",
            "GET",
            "/api/health",
            b"",
            Some("evil.com"),
            None,
            None,
        );
        assert_eq!(r.status, 403);
        assert_eq!(body_json(&r)["error"], "bad_host");
    }

    #[test]
    fn security_rejects_absent_host() {
        let cfg = cfg_with(tmp_db(), None);
        let r = handle_secured(&cfg, "tok", "GET", "/api/health", b"", None, None, None);
        assert_eq!(r.status, 403);
    }

    #[test]
    fn security_allows_reads_on_local_host_without_token() {
        // Reads are safe under the Host gate + same-origin policy, so no token is required
        // (this keeps the `<a download>` CSV export, a plain GET, working).
        let cfg = cfg_with(tmp_db(), None);
        let r = handle_secured(
            &cfg,
            "tok",
            "GET",
            "/api/health",
            b"",
            Some("127.0.0.1:4762"),
            None,
            None,
        );
        assert_eq!(r.status, 200);
        assert_eq!(body_json(&r)["status"], "ok");
    }

    #[test]
    fn session_endpoint_returns_the_token_on_loopback_get() {
        // A non-browser local client (the MCP server) fetches the per-run token here instead
        // of scraping the injected HTML. Loopback-only: the Host gate guards it.
        let cfg = cfg_with(tmp_db(), None);
        let r = handle_secured(
            &cfg,
            "s3cr3t",
            "GET",
            "/api/session",
            b"",
            Some("127.0.0.1:4762"),
            None,
            None,
        );
        assert_eq!(r.status, 200);
        assert_eq!(body_json(&r)["session"], "s3cr3t");
        // Foreign Host is still refused (the loopback gate runs first).
        let foreign = handle_secured(
            &cfg,
            "s3cr3t",
            "GET",
            "/api/session",
            b"",
            Some("evil.com"),
            None,
            None,
        );
        assert_eq!(foreign.status, 403);
        assert_eq!(body_json(&foreign)["error"], "bad_host");
    }

    #[test]
    fn security_post_requires_the_session_token() {
        let cfg = cfg_with(tmp_db(), None);
        let none = handle_secured(
            &cfg,
            "tok",
            "POST",
            "/api/payroll/preview",
            b"{}",
            Some("localhost"),
            None,
            None,
        );
        assert_eq!(none.status, 403);
        assert_eq!(body_json(&none)["error"], "missing_or_bad_token");
        let bad = handle_secured(
            &cfg,
            "tok",
            "POST",
            "/api/payroll/preview",
            b"{}",
            Some("localhost"),
            None,
            Some("nope"),
        );
        assert_eq!(bad.status, 403);
        // A bridge holding an empty token accepts no request, not even one that sends it (#1044).
        let empty = handle_secured(
            &cfg,
            "",
            "POST",
            "/api/payroll/preview",
            b"{}",
            Some("localhost"),
            None,
            Some(""),
        );
        assert_eq!(empty.status, 403);
    }

    #[test]
    fn relay_post_is_exempt_from_the_csrf_token_but_not_the_host_gate() {
        let cfg = cfg_with(tmp_db(), None);
        // The blind mailbox is public-by-design: a POST with NO token still goes through.
        let ok = handle_secured(
            &cfg,
            "tok",
            "POST",
            "/api/relay/ROOM1",
            br#"{"from":"a","data":"opaque"}"#,
            Some("localhost"),
            None,
            None,
        );
        assert_eq!(
            ok.status, 200,
            "relay POST must not require the session token"
        );
        assert_eq!(body_json(&ok)["seq"], 1);
        // But a non-local Host is still refused (anti DNS-rebinding stays in force).
        let bad_host = handle_secured(
            &cfg,
            "tok",
            "POST",
            "/api/relay/ROOM1",
            br#"{"from":"a","data":"opaque"}"#,
            Some("evil.example.com"),
            None,
            None,
        );
        assert_eq!(bad_host.status, 403);
        assert_eq!(body_json(&bad_host)["error"], "bad_host");
    }

    #[test]
    fn security_post_with_token_passes_the_gate() {
        let cfg = cfg_with(tmp_db(), None);
        let ok = handle_secured(
            &cfg,
            "tok",
            "POST",
            "/api/payroll/preview",
            b"",
            Some("localhost"),
            Some("http://localhost:4762"),
            Some("tok"),
        );
        // Gate passed → the real handler ran; its status is never our 403 gate response.
        assert_ne!(ok.status, 403);
    }

    #[test]
    fn security_post_rejects_foreign_origin() {
        let cfg = cfg_with(tmp_db(), None);
        let r = handle_secured(
            &cfg,
            "tok",
            "POST",
            "/api/payroll/preview",
            b"{}",
            Some("localhost"),
            Some("http://evil.com"),
            Some("tok"),
        );
        assert_eq!(r.status, 403);
        assert_eq!(body_json(&r)["error"], "bad_origin");
    }

    #[test]
    fn host_and_token_matchers() {
        assert!(host_is_local(Some("localhost")));
        assert!(host_is_local(Some("localhost:4762")));
        assert!(host_is_local(Some("127.0.0.1:4762")));
        assert!(!host_is_local(Some("evil.com")));
        assert!(!host_is_local(Some("evil.com:4762")));
        assert!(!host_is_local(None));
        assert!(constant_time_eq("abc", "abc"));
        assert!(!constant_time_eq("abc", "abd"));
        assert!(!constant_time_eq("a", "ab"));
    }

    #[test]
    fn session_token_is_injected_into_html() {
        let html = b"<html><head><title>x</title></head><body></body></html>".to_vec();
        let out = String::from_utf8(inject_session(html, "deadbeef")).unwrap();
        assert!(out.contains("window.__KONCLAVE_SESSION__=\"deadbeef\""));
        assert!(out.find("__KONCLAVE_SESSION__").unwrap() < out.find("</head>").unwrap());
    }

    #[test]
    fn delete_unlocked_vault_requires_the_typed_name() {
        // The seeded demo vault has no passphrase; deletion must still be confirmed by typing
        // its exact name, enforced server-side (M3) - not only in the UI.
        let cfg = seeded_cfg(None);
        let none = handle(&cfg, "POST", "/api/vault/delete", b"{}");
        assert_eq!(none.status, 401);
        assert_eq!(body_json(&none)["error"], "confirm_required");

        let wrong = handle(
            &cfg,
            "POST",
            "/api/vault/delete",
            br#"{"confirm_name":"Errado"}"#,
        );
        assert_eq!(wrong.status, 401);

        let ok = handle(
            &cfg,
            "POST",
            "/api/vault/delete",
            br#"{"confirm_name":"Tesouraria Comum"}"#,
        );
        assert_eq!(ok.status, 200);
        assert_eq!(body_json(&ok)["ok"], true);
    }

    #[test]
    fn health_is_ok() {
        let cfg = cfg_with(tmp_db(), None);
        let r = handle(&cfg, "GET", "/api/health", b"");
        assert_eq!(r.status, 200);
        assert_eq!(body_json(&r)["status"], "ok");
    }

    #[test]
    fn unsupported_method_is_405() {
        let cfg = cfg_with(tmp_db(), None);
        let r = handle(&cfg, "PUT", "/api/health", b"");
        assert_eq!(r.status, 405);
    }

    #[test]
    fn unknown_api_is_404_json() {
        let cfg = cfg_with(tmp_db(), None);
        let r = handle(&cfg, "GET", "/api/nope", b"");
        assert_eq!(r.status, 404);
        assert_eq!(body_json(&r)["error"], "unknown endpoint");
    }

    #[test]
    fn vaults_are_isolated_by_query_param() {
        use crate::proposal::Quorum;
        let db = tmp_db();
        {
            let store = Store::open(&db).unwrap();
            for (vid, nm, benef) in [
                ("vault-a", "Cofre A", "Ana"),
                ("vault-b", "Cofre B", "Bruno"),
            ] {
                store
                    .save_vault(&VaultRecord {
                        id: vid.into(),
                        name: nm.into(),
                        quorum: Quorum::new(2, 3).unwrap(),
                        group_pubkey: format!("{vid}-gp"),
                        orchard_address: "u1demo".into(),
                        ufvk: String::new(),
                        server_url: None,
                    })
                    .unwrap();
                store
                    .insert_beneficiary(&crate::store::Beneficiary {
                        id: format!("{vid}-b"),
                        vault_id: vid.into(),
                        name: benef.into(),
                        address: SLICE_ADDRESS.into(),
                        memo: String::new(),
                    })
                    .unwrap();
            }
        }
        let cfg = cfg_with(db, None);

        // Each vault sees only its own people - no cross-vault leakage.
        let b = handle(&cfg, "GET", "/api/beneficiaries?vault=vault-b", b"");
        let list = body_json(&b)["beneficiaries"].as_array().unwrap().clone();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["name"], "Bruno");
        let a = handle(&cfg, "GET", "/api/beneficiaries?vault=vault-a", b"");
        assert_eq!(body_json(&a)["beneficiaries"][0]["name"], "Ana");

        // The vault endpoint honours the selection.
        let v = handle(&cfg, "GET", "/api/vault?vault=vault-b", b"");
        assert_eq!(body_json(&v)["vault"]["name"], "Cofre B");

        // An explicit unknown ?vault=<id> is a 404 - it must NOT fall back to the first
        // vault (L3), so a stale/guessed id can't land a request on the wrong vault.
        let f = handle(&cfg, "GET", "/api/vault?vault=nope", b"");
        assert_eq!(f.status, 404);
        assert_eq!(body_json(&f)["error"], "unknown vault");
    }

    #[test]
    fn vault_unlock_checks_the_passphrase() {
        use crate::proposal::Quorum;
        let db = tmp_db();
        {
            let store = Store::open(&db).unwrap();
            store
                .save_vault(&VaultRecord {
                    id: "v-lock".into(),
                    name: "Cofre".into(),
                    quorum: Quorum::new(2, 3).unwrap(),
                    group_pubkey: "gp".into(),
                    orchard_address: "u1".into(),
                    ufvk: String::new(),
                    server_url: None,
                })
                .unwrap();
            let salt = crate::secrets::generate_salt().unwrap();
            let key = crate::secrets::derive_key("cedro-barco-pedra-chave", &salt).unwrap();
            let verifier = crate::secrets::make_verifier(&key).unwrap();
            store.set_vault_lock("v-lock", &salt, &verifier).unwrap();
        }
        let cfg = cfg_with(db, None);

        // The vault reports itself locked.
        let v = handle(&cfg, "GET", "/api/vault?vault=v-lock", b"");
        assert_eq!(body_json(&v)["vault"]["locked"], true);

        // The right word unlocks; the wrong word is rejected (401), never leaking a key.
        let ok = handle(
            &cfg,
            "POST",
            "/api/vault/unlock?vault=v-lock",
            br#"{"passphrase":"cedro-barco-pedra-chave"}"#,
        );
        assert_eq!(ok.status, 200);
        assert_eq!(body_json(&ok)["ok"], true);
        let no = handle(
            &cfg,
            "POST",
            "/api/vault/unlock?vault=v-lock",
            br#"{"passphrase":"cedro-barco-pedra-monte"}"#,
        );
        assert_eq!(no.status, 401);
    }

    #[test]
    fn unlock_is_rate_limited_after_repeated_wrong_words() {
        use crate::proposal::Quorum;
        let db = tmp_db();
        {
            let store = Store::open(&db).unwrap();
            store
                .save_vault(&VaultRecord {
                    id: "v-lock".into(),
                    name: "Cofre".into(),
                    quorum: Quorum::new(2, 3).unwrap(),
                    group_pubkey: "gp".into(),
                    orchard_address: "u1".into(),
                    ufvk: String::new(),
                    server_url: None,
                })
                .unwrap();
            let salt = crate::secrets::generate_salt().unwrap();
            let key = crate::secrets::derive_key("cedro-barco-pedra-chave", &salt).unwrap();
            let verifier = crate::secrets::make_verifier(&key).unwrap();
            store.set_vault_lock("v-lock", &salt, &verifier).unwrap();
        }
        let cfg = cfg_with(db, None);

        // Exhaust the allowance with wrong words (401 each).
        for _ in 0..UNLOCK_MAX_FAILS {
            let r = handle(
                &cfg,
                "POST",
                "/api/vault/unlock?vault=v-lock",
                br#"{"passphrase":"cedro-barco-pedra-monte"}"#,
            );
            assert_eq!(r.status, 401);
        }
        // Now locked out: even the RIGHT word is refused (429) - no key check happens.
        let r = handle(
            &cfg,
            "POST",
            "/api/vault/unlock?vault=v-lock",
            br#"{"passphrase":"cedro-barco-pedra-chave"}"#,
        );
        assert_eq!(r.status, 429);
        assert_eq!(body_json(&r)["error"], "too many attempts");
    }

    #[test]
    fn vault_delete_requires_passphrase_then_removes() {
        use crate::proposal::Quorum;
        let db = tmp_db();
        {
            let store = Store::open(&db).unwrap();
            for id in ["v-locked", "v-plain"] {
                store
                    .save_vault(&VaultRecord {
                        id: id.into(),
                        name: id.into(),
                        quorum: Quorum::new(2, 3).unwrap(),
                        group_pubkey: "gp".into(),
                        orchard_address: "u1".into(),
                        ufvk: String::new(),
                        server_url: None,
                    })
                    .unwrap();
            }
            let salt = crate::secrets::generate_salt().unwrap();
            let key = crate::secrets::derive_key("cedro-barco-pedra-chave", &salt).unwrap();
            store
                .set_vault_lock(
                    "v-locked",
                    &salt,
                    &crate::secrets::make_verifier(&key).unwrap(),
                )
                .unwrap();
        }
        let cfg = cfg_with(db, None);

        // Wrong word cannot delete a locked vault.
        let no = handle(
            &cfg,
            "POST",
            "/api/vault/delete?vault=v-locked",
            br#"{"passphrase":"cedro-barco-pedra-monte"}"#,
        );
        assert_eq!(no.status, 401);
        assert_eq!(
            handle(&cfg, "GET", "/api/vault?vault=v-locked", b"").status,
            200
        );
        assert_eq!(
            body_json(&handle(&cfg, "GET", "/api/vault?vault=v-locked", b""))["vault"]["id"],
            "v-locked"
        );

        // Right word deletes it.
        let ok = handle(
            &cfg,
            "POST",
            "/api/vault/delete?vault=v-locked",
            br#"{"passphrase":"cedro-barco-pedra-chave"}"#,
        );
        assert_eq!(ok.status, 200);
        // An unlocked vault deletes only when its name is typed back (M3): a bare request
        // is refused server-side, not just in the UI.
        let refused = handle(&cfg, "POST", "/api/vault/delete?vault=v-plain", b"{}");
        assert_eq!(refused.status, 401);
        let ok2 = handle(
            &cfg,
            "POST",
            "/api/vault/delete?vault=v-plain",
            br#"{"confirm_name":"v-plain"}"#,
        );
        assert_eq!(ok2.status, 200);
        // Nothing left.
        assert!(
            body_json(&handle(&cfg, "GET", "/api/vaults", b""))["vaults"]
                .as_array()
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn vault_empty_then_seeded() {
        let db = tmp_db();
        let cfg = cfg_with(db.clone(), None);

        // Empty DB → vault is null.
        let r = handle(&cfg, "GET", "/api/vault", b"");
        assert_eq!(r.status, 200);
        assert!(body_json(&r)["vault"].is_null());

        // Seed, then it appears with quorum + address, no secret fields.
        let mut store = Store::open(&db).unwrap();
        seed_demo(&mut store).unwrap();
        drop(store);

        let r = handle(&cfg, "GET", "/api/vault", b"");
        let v = &body_json(&r)["vault"];
        assert_eq!(v["name"], "Tesouraria Comum");
        assert_eq!(v["threshold"], 2);
        assert_eq!(v["total"], 3);
        assert!(v["orchard_address"].as_str().unwrap().starts_with("u1"));
        // The UFVK is NEVER served over the bridge (M1) - it decrypts the whole tx graph + memos.
        assert!(v.get("ufvk").is_none());
    }

    #[test]
    fn beneficiaries_list_add_delete() {
        let cfg = seeded_cfg(None);
        // Seeded with two examples.
        let r = handle(&cfg, "GET", "/api/beneficiaries", b"");
        assert_eq!(r.status, 200);
        assert_eq!(body_json(&r)["beneficiaries"].as_array().unwrap().len(), 2);

        // Add one.
        let a = handle(
            &cfg,
            "POST",
            "/api/beneficiaries",
            br#"{"name":"Nova","address":"u1nova","memo":"x"}"#,
        );
        assert_eq!(a.status, 201);
        let id = body_json(&a)["beneficiary"]["id"]
            .as_str()
            .unwrap()
            .to_string();
        assert_eq!(
            body_json(&handle(&cfg, "GET", "/api/beneficiaries", b""))["beneficiaries"]
                .as_array()
                .unwrap()
                .len(),
            3
        );

        // Bad address rejected.
        let bad = handle(
            &cfg,
            "POST",
            "/api/beneficiaries",
            br#"{"name":"X","address":"nope"}"#,
        );
        assert_eq!(bad.status, 400);

        // Delete.
        let d = handle(
            &cfg,
            "POST",
            &format!("/api/beneficiaries/{id}/delete"),
            b"",
        );
        assert_eq!(d.status, 200);
        assert_eq!(
            body_json(&handle(&cfg, "GET", "/api/beneficiaries", b""))["beneficiaries"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
    }

    #[test]
    fn vault_includes_member_list() {
        let db = tmp_db();
        let mut store = Store::open(&db).unwrap();
        seed_demo(&mut store).unwrap();
        drop(store);
        let cfg = cfg_with(db, None);
        let r = handle(&cfg, "GET", "/api/vault", b"");
        let v = &body_json(&r)["vault"];
        let members = v["member_list"].as_array().unwrap();
        assert_eq!(members.len(), 3);
        assert_eq!(members[0]["name"], "Alice");
        assert!(members[0]["pubkey"].as_str().unwrap().len() >= 8);
    }

    #[test]
    fn proposals_reflect_seed_with_zec_strings() {
        let db = tmp_db();
        let mut store = Store::open(&db).unwrap();
        seed_demo(&mut store).unwrap();
        drop(store);

        let cfg = cfg_with(db, None);
        let r = handle(&cfg, "GET", "/api/proposals", b"");
        assert_eq!(r.status, 200);
        let ps = body_json(&r)["proposals"].as_array().unwrap().clone();
        assert_eq!(ps.len(), 1);
        // The example payment fits the real balance, formatted as a ZEC string.
        let payment = ps.iter().find(|p| p["kind"] == "payment").unwrap();
        assert_eq!(payment["value_zec"], "0.00030000");
        assert_eq!(payment["proposer"], "Alice");
        assert_eq!(payment["approvals_count"], 1);
    }

    #[test]
    fn balance_unconfigured_is_explicit() {
        let cfg = cfg_with(tmp_db(), None);
        let r = handle(&cfg, "GET", "/api/balance", b"");
        assert_eq!(r.status, 200);
        assert_eq!(body_json(&r)["configured"], false);
    }

    #[test]
    fn balance_live_reports_spendable_and_pending() {
        let bal = Balance {
            chain_tip_height: 3_396_338,
            orchard_spendable: Zatoshis::from_u64(0).unwrap(),
            ironwood_spendable: Zatoshis::ZERO,
            sapling_spendable: Zatoshis::ZERO,
            transparent_spendable: Zatoshis::ZERO,
            total: Zatoshis::from_u64(100_000).unwrap(),
        };
        let cfg = cfg_with(tmp_db(), Some(Box::new(FakeWallet { result: Ok(bal) })));
        let r = handle(&cfg, "GET", "/api/balance", b"");
        assert_eq!(r.status, 200);
        let j = body_json(&r);
        assert_eq!(j["configured"], true);
        assert_eq!(j["total_zec"], "0.00100000");
        // Nothing spendable yet → the whole balance is pending.
        assert_eq!(j["pending_zat"], 100_000);
        assert_eq!(j["spendable_zat"], 0);
    }

    #[test]
    fn balance_tool_failure_is_502() {
        let cfg = cfg_with(
            tmp_db(),
            Some(Box::new(FakeWallet {
                result: Err("node offline".into()),
            })),
        );
        let r = handle(&cfg, "GET", "/api/balance", b"");
        assert_eq!(r.status, 502);
        assert_eq!(body_json(&r)["error"], "wallet");
    }

    #[test]
    fn static_traversal_is_forbidden() {
        let cfg = cfg_with(tmp_db(), None);
        let r = handle(&cfg, "GET", "/../../etc/passwd", b"");
        assert_eq!(r.status, 403);
    }

    #[test]
    fn missing_static_is_404_html() {
        let cfg = cfg_with(tmp_db(), None);
        let r = handle(&cfg, "GET", "/definitely-not-here.js", b"");
        assert_eq!(r.status, 404);
        assert!(r.content_type.contains("text/html"));
    }

    // ---- create proposal (POST /api/proposals) ----

    fn seeded_cfg(wallet: Option<Box<dyn WalletReader>>) -> Config {
        let db = tmp_db();
        let mut store = Store::open(&db).unwrap();
        seed_demo(&mut store).unwrap();
        drop(store);
        cfg_with(db, wallet)
    }

    /// With nothing open, the list does not read the vault's history: a history row that cannot be
    /// read does not turn an empty desk into an error.
    #[test]
    fn an_empty_desk_answers_without_reading_the_history() {
        let db = tmp_db();
        let mut store = Store::open(&db).unwrap();
        seed_demo(&mut store).unwrap();
        drop(store);
        let conn = rusqlite::Connection::open(&db).unwrap();
        conn.execute("UPDATE proposals SET state = 'refused'", [])
            .unwrap();
        drop(conn);
        break_the_listing_of_the_vaults_proposals(&db);
        let cfg = cfg_with(db, None);
        let r = handle(&cfg, "GET", "/api/proposals", b"");
        assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
        assert!(body_json(&r)["proposals"].as_array().unwrap().is_empty());
    }

    #[test]
    fn create_proposal_happy_path_awaiting() {
        let cfg = seeded_cfg(None);
        let body = br#"{"proposer":"Ana","to_address":"u1recipientxxxxxxxxxxxxxxxxxxxxxxxx","value_zec":"0.25","memo":"reembolso"}"#;
        let r = handle(&cfg, "POST", "/api/proposals", body);
        assert_eq!(r.status, 201);
        let j = body_json(&r);
        assert_eq!(j["state"], "awaiting"); // 2-of-3 vault → needs one more
        assert_eq!(j["value_zec"], "0.25000000");
        assert_eq!(j["proposer"], "Ana");
        assert_eq!(j["approvals_count"], 1);
        assert_eq!(j["is_public"], false);
        assert!(j["id"].as_str().unwrap().len() >= 8);

        // It is now listed as open.
        let list = handle(&cfg, "GET", "/api/proposals", b"");
        let n = body_json(&list)["proposals"].as_array().unwrap().len();
        assert_eq!(n, 2); // 1 seeded + 1 new
    }

    #[test]
    fn a_create_without_randomness_answers_500_and_writes_nothing() {
        // #1044: a failed RNG used to give the id 0000000000000000, and the store upserted it.
        use crate::secrets::with_failing_rng;
        let cfg = seeded_cfg(None);
        let count = |path: &str, key: &str| {
            body_json(&handle(&cfg, "GET", path, b""))[key]
                .as_array()
                .unwrap()
                .len()
        };
        let (proposals, beneficiaries) = (
            count("/api/proposals", "proposals"),
            count("/api/beneficiaries", "beneficiaries"),
        );
        let creates: [(&str, &[u8]); 3] = [
            (
                "/api/proposals",
                br#"{"proposer":"Ana","to_address":"u1recipientxxxxxxxxxxxxxxxxxxxxxxxx","value_zec":"0.25"}"#,
            ),
            (
                "/api/payroll",
                br#"{"proposer":"Ana","lines":[{"label":"Alice","address":"u1alice","value_zec":"0.0003"}]}"#,
            ),
            (
                "/api/beneficiaries",
                br#"{"name":"Nova","address":"u1nova","memo":"x"}"#,
            ),
        ];
        for (path, body) in creates {
            let r = with_failing_rng(|| handle(&cfg, "POST", path, body));
            assert_eq!(r.status, 500, "{path}");
            assert_eq!(body_json(&r)["error"], "rng", "{path}");
        }
        assert_eq!(count("/api/proposals", "proposals"), proposals);
        assert_eq!(count("/api/beneficiaries", "beneficiaries"), beneficiaries);
        // With the RNG back, the same create goes through.
        let r = handle(&cfg, "POST", "/api/proposals", creates[0].1);
        assert_eq!(r.status, 201);
    }

    #[test]
    fn serve_does_not_start_without_randomness() {
        // A started bridge never returns, so an answer within the timeout is a refusal to start.
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let r = crate::secrets::with_failing_rng(|| serve(cfg_with(tmp_db(), None), port));
            let _ = tx.send(r);
        });
        let e = rx
            .recv_timeout(std::time::Duration::from_secs(10))
            .expect("the bridge started without a session token")
            .expect_err("the bridge started without a session token");
        assert!(e.to_string().contains("no session token"), "{e}");
    }

    #[test]
    fn create_proposal_zero_value_is_400() {
        let cfg = seeded_cfg(None);
        let body = br#"{"proposer":"Ana","to_address":"u1abc","value_zec":"0"}"#;
        let r = handle(&cfg, "POST", "/api/proposals", body);
        assert_eq!(r.status, 400);
        assert_eq!(body_json(&r)["error"], "invalid amount");
    }

    #[test]
    fn create_proposal_unknown_address_is_400() {
        let cfg = seeded_cfg(None);
        let body = br#"{"proposer":"Ana","to_address":"not-an-address","value_zec":"0.1"}"#;
        let r = handle(&cfg, "POST", "/api/proposals", body);
        assert_eq!(r.status, 400);
        assert_eq!(body_json(&r)["error"], "invalid address");
    }

    #[test]
    fn create_proposal_memo_on_transparent_is_400() {
        let cfg = seeded_cfg(None);
        // t1… is transparent → a memo is meaningless and rejected.
        let body = br#"{"proposer":"Ana","to_address":"t1transparentxxxxxxxxxxxxxxxxxx","value_zec":"0.1","memo":"segredo"}"#;
        let r = handle(&cfg, "POST", "/api/proposals", body);
        assert_eq!(r.status, 400);
        assert_eq!(body_json(&r)["error"], "invalid memo");
    }

    #[test]
    fn create_proposal_transparent_is_flagged_public() {
        let cfg = seeded_cfg(None);
        let body = br#"{"proposer":"Ana","to_address":"t1transparentxxxxxxxxxxxxxxxxxx","value_zec":"0.1"}"#;
        let r = handle(&cfg, "POST", "/api/proposals", body);
        assert_eq!(r.status, 201);
        assert_eq!(body_json(&r)["is_public"], true);
    }

    #[test]
    fn create_proposal_overspend_is_400_when_wallet_live() {
        // Live wallet with only 100_000 zat total → proposing 1 ZEC must be refused.
        let bal = Balance {
            chain_tip_height: 1,
            orchard_spendable: Zatoshis::from_u64(100_000).unwrap(),
            ironwood_spendable: Zatoshis::ZERO,
            sapling_spendable: Zatoshis::ZERO,
            transparent_spendable: Zatoshis::ZERO,
            total: Zatoshis::from_u64(100_000).unwrap(),
        };
        let cfg = seeded_cfg(Some(Box::new(FakeWallet { result: Ok(bal) })));
        // Real Orchard address so the authoritative check passes and the OVERSPEND guard
        // is what fires (a fake `u1abc` would now be rejected as malformed first).
        let body =
            format!(r#"{{"proposer":"Ana","to_address":"{SLICE_ADDRESS}","value_zec":"1.0"}}"#);
        let r = handle(&cfg, "POST", "/api/proposals", body.as_bytes());
        assert_eq!(r.status, 400);
        assert_eq!(body_json(&r)["error"], "insufficient funds");
    }

    // Real mainnet vectors for the authoritative address guard (audit M2 / §8).
    const SAPLING_ADDR: &str =
        "zs1qqqqqqqqqqqqqqqqqqcguyvaw2vjk4sdyeg0lc970u659lvhqq7t0np6hlup5lusxle75c8v35z";
    const TESTNET_UA: &str = "utest10c5kutapazdnf8ztl3pu43nkfsjx89fy3uuff8tsmxm6s86j37pe7uz94z5jhkl49pqe8yz75rlsaygexk6jpaxwx0esjr8wm5ut7d5s";

    fn live_cfg() -> Config {
        let bal = Balance {
            chain_tip_height: 1,
            orchard_spendable: Zatoshis::from_u64(100_000_000).unwrap(),
            ironwood_spendable: Zatoshis::ZERO,
            sapling_spendable: Zatoshis::ZERO,
            transparent_spendable: Zatoshis::ZERO,
            total: Zatoshis::from_u64(100_000_000).unwrap(),
        };
        seeded_cfg(Some(Box::new(FakeWallet { result: Ok(bal) })))
    }

    #[test]
    fn create_proposal_rejects_sapling_dest_with_live_wallet() {
        // §8: a Sapling address handed to an Orchard vault would lock the funds.
        let cfg = live_cfg();
        let body =
            format!(r#"{{"proposer":"Ana","to_address":"{SAPLING_ADDR}","value_zec":"0.001"}}"#);
        let r = handle(&cfg, "POST", "/api/proposals", body.as_bytes());
        assert_eq!(r.status, 400);
        assert_eq!(body_json(&r)["error"], "unpayable address");
    }

    #[test]
    fn create_proposal_rejects_malformed_unified_with_live_wallet() {
        // `u1recipient…` passes the prefix heuristic but is not a real address - the exact
        // gap the authoritative decode closes on the fund-moving path.
        let cfg = live_cfg();
        let body =
            br#"{"proposer":"Ana","to_address":"u1recipientxxxxxxxxxxxxxxxxxxxxxxxx","value_zec":"0.001"}"#;
        let r = handle(&cfg, "POST", "/api/proposals", body);
        assert_eq!(r.status, 400);
        assert_eq!(body_json(&r)["error"], "invalid address");
    }

    #[test]
    fn create_proposal_rejects_testnet_dest_with_live_wallet() {
        let cfg = live_cfg();
        let body =
            format!(r#"{{"proposer":"Ana","to_address":"{TESTNET_UA}","value_zec":"0.001"}}"#);
        let r = handle(&cfg, "POST", "/api/proposals", body.as_bytes());
        assert_eq!(r.status, 400);
        assert_eq!(body_json(&r)["error"], "invalid address");
    }

    #[test]
    fn create_proposal_accepts_real_orchard_dest_with_live_wallet() {
        // The positive control: a real Orchard UA passes the authoritative gate.
        let cfg = live_cfg();
        let body =
            format!(r#"{{"proposer":"Ana","to_address":"{SLICE_ADDRESS}","value_zec":"0.001"}}"#);
        let r = handle(&cfg, "POST", "/api/proposals", body.as_bytes());
        assert_eq!(r.status, 201);
    }

    #[test]
    fn payroll_rejects_sapling_line_with_live_wallet() {
        let cfg = live_cfg();
        let body = format!(
            r#"{{"proposer":"Ana","lines":[{{"address":"{SLICE_ADDRESS}","value_zec":"0.001"}},{{"address":"{SAPLING_ADDR}","value_zec":"0.001"}}]}}"#
        );
        let r = handle(&cfg, "POST", "/api/payroll", body.as_bytes());
        assert_eq!(r.status, 400);
        assert_eq!(body_json(&r)["error"], "invalid line");
    }

    // #1187, #1186: Revision 2 addresses with an Orchard receiver, built by zcash_address from the
    // Orchard receiver of `SpendingKey::from_bytes([7; 32])` (konclave-seal/tests/verdict.rs) and a
    // fixed P2PKH. Public keys: send nothing to them.
    const ZU_ORCHARD: &str = "zu1hy9eg8r42mygq28gh74ychuzdlh3nt99rnvtyz0c5frj86uqnvk6h7wxss28ygq2jllp6xu4ejzgzejnus6c6rys79z24z9xwg7qyw83";
    const TU_P2PKH_ORCHARD: &str = "tu13x64p4ms7ym5shfj5a996daattyg4kzum5459yecy6e257xshpld3w25jnhjh3uamd59syxqt7ylqd5yhh8jka2wrcsdgspezlvyae455pht3kj3mz70mvaz505ay7kujnkm72xste6";
    // ZIP 320's own example.
    const TEX_ADDR: &str = "tex1s2rt77ggv6q989lr49rkgzmh5slsksa9khdgte";

    #[test]
    fn a_revision_2_address_with_an_orchard_receiver_is_accepted_with_live_wallet() {
        // The prefix heuristic called these "unrecognized" before any real decode ran.
        let cfg = live_cfg();
        for a in [ZU_ORCHARD, TU_P2PKH_ORCHARD] {
            let body = format!(
                r#"{{"proposer":"Ana","to_address":"{a}","value_zec":"0.001","memo":"x"}}"#
            );
            let r = handle(&cfg, "POST", "/api/proposals", body.as_bytes());
            assert_eq!(r.status, 201, "{a}: {}", body_json(&r));
            assert_eq!(body_json(&r)["is_public"], false, "{a}");
        }
        let body = format!(
            r#"{{"proposer":"Ana","lines":[{{"address":"{ZU_ORCHARD}","value_zec":"0.001"}},{{"address":"{TU_P2PKH_ORCHARD}","value_zec":"0.001"}}]}}"#
        );
        let r = handle(&cfg, "POST", "/api/payroll", body.as_bytes());
        assert_eq!(r.status, 201, "{}", body_json(&r));
    }

    #[test]
    fn a_valid_address_the_vault_cannot_pay_is_refused_by_name_not_as_invalid() {
        let cfg = live_cfg();
        for (a, reason) in [
            (TEX_ADDR, "tex_address"),
            (SAPLING_ADDR, "sapling_destination"),
            (TESTNET_UA, "wrong_network"),
        ] {
            let body = format!(r#"{{"proposer":"Ana","to_address":"{a}","value_zec":"0.001"}}"#);
            let r = handle(&cfg, "POST", "/api/proposals", body.as_bytes());
            assert_eq!(r.status, 400, "{a}");
            let v = body_json(&r);
            assert_eq!(v["reason"], reason, "{a}: {v}");
            if reason != "wrong_network" {
                assert_ne!(v["error"], "invalid address", "{a}: {v}");
            }
            let body = format!(
                r#"{{"proposer":"Ana","lines":[{{"address":"{a}","value_zec":"0.001"}}]}}"#
            );
            let r = handle(&cfg, "POST", "/api/payroll", body.as_bytes());
            assert_eq!(r.status, 400, "{a}");
            assert_eq!(body_json(&r)["reason"], reason, "{a}");
            let body = format!(r#"{{"name":"Nova","address":"{a}"}}"#);
            let r = handle(&cfg, "POST", "/api/beneficiaries", body.as_bytes());
            assert_eq!(r.status, 400, "{a}");
            assert_eq!(body_json(&r)["reason"], reason, "{a}");
        }
    }

    #[test]
    fn create_proposal_no_vault_is_400() {
        let cfg = cfg_with(tmp_db(), None); // empty DB, no vault
        let body = br#"{"proposer":"Ana","to_address":"u1abc","value_zec":"0.1"}"#;
        let r = handle(&cfg, "POST", "/api/proposals", body);
        assert_eq!(r.status, 400);
        assert_eq!(body_json(&r)["error"], "no vault");
    }

    #[test]
    fn create_proposal_malformed_json_is_400() {
        let cfg = seeded_cfg(None);
        let r = handle(&cfg, "POST", "/api/proposals", b"{not json");
        assert_eq!(r.status, 400);
        assert_eq!(body_json(&r)["error"], "bad request");
    }

    // ---- vote on a proposal (POST /api/proposals/{id}/approve|refuse) ----

    fn create_one(cfg: &Config) -> String {
        let body = br#"{"proposer":"Ana","to_address":"u1recipient","value_zec":"0.001"}"#;
        let r = handle(cfg, "POST", "/api/proposals", body);
        assert_eq!(r.status, 201);
        body_json(&r)["id"].as_str().unwrap().to_string()
    }

    #[test]
    fn approve_reaches_quorum_ready() {
        let cfg = seeded_cfg(None);
        let id = create_one(&cfg); // Ana proposed → 1 approval, 2-of-3 → awaiting
        let r = handle(
            &cfg,
            "POST",
            &format!("/api/proposals/{id}/approve"),
            br#"{"member":"Bruno"}"#,
        );
        assert_eq!(r.status, 200);
        let j = body_json(&r);
        assert_eq!(j["proposal"]["state"], "ready");
        assert_eq!(j["proposal"]["approvals_count"], 2);
        // #575: the stance rows the app reads, the same shape the coordinator answers with.
        let rows = j["proposal"]["stances"].as_array().expect("stances");
        let approved: Vec<&str> = rows
            .iter()
            .filter(|s| s["stance"] == "approved" && s["counted"] == true)
            .map(|s| s["name"].as_str().unwrap())
            .collect();
        assert_eq!(approved, vec!["Ana", "Bruno"]);
    }

    #[test]
    fn conflicting_vote_is_409() {
        let cfg = seeded_cfg(None);
        let id = create_one(&cfg);
        // Ana already approved (as proposer); Ana refusing is a conflict.
        let r = handle(
            &cfg,
            "POST",
            &format!("/api/proposals/{id}/refuse"),
            br#"{"member":"Ana"}"#,
        );
        assert_eq!(r.status, 409);
        assert_eq!(body_json(&r)["error"], "vote rejected");
    }

    #[test]
    fn refusals_making_quorum_unreachable_reject() {
        let cfg = seeded_cfg(None);
        let id = create_one(&cfg); // 2-of-3, Ana approved
        let r1 = handle(
            &cfg,
            "POST",
            &format!("/api/proposals/{id}/refuse"),
            br#"{"member":"Bruno"}"#,
        );
        assert_eq!(body_json(&r1)["proposal"]["state"], "awaiting"); // still reachable
        let r2 = handle(
            &cfg,
            "POST",
            &format!("/api/proposals/{id}/refuse"),
            br#"{"member":"Carla"}"#,
        );
        assert_eq!(body_json(&r2)["proposal"]["state"], "rejected"); // now unreachable
    }

    #[test]
    fn vote_on_missing_proposal_is_404() {
        let cfg = seeded_cfg(None);
        let r = handle(
            &cfg,
            "POST",
            "/api/proposals/deadbeef/approve",
            br#"{"member":"Bruno"}"#,
        );
        assert_eq!(r.status, 404);
    }

    #[test]
    fn get_single_proposal_and_404() {
        let cfg = seeded_cfg(None);
        let id = create_one(&cfg);
        let r = handle(&cfg, "GET", &format!("/api/proposals/{id}"), b"");
        assert_eq!(r.status, 200);
        assert_eq!(body_json(&r)["proposal"]["id"], id);
        let miss = handle(&cfg, "GET", "/api/proposals/nope", b"");
        assert_eq!(miss.status, 404);
    }

    // ---- ledger + CSV export (accounting track) ----

    #[test]
    fn ledger_json_lists_all_proposals() {
        let cfg = seeded_cfg(None);
        let r = handle(&cfg, "GET", "/api/ledger", b"");
        assert_eq!(r.status, 200);
        assert_eq!(body_json(&r)["ledger"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn ledger_csv_has_header_and_rows() {
        let cfg = seeded_cfg(None);
        let r = handle(&cfg, "GET", "/api/ledger.csv", b"");
        assert_eq!(r.status, 200);
        assert!(r.content_type.contains("text/csv"));
        let text = String::from_utf8(r.body).unwrap();
        assert!(text.starts_with("documento,data,tipo,estado,proposto_por,aprovadores,beneficiario,valor_zec,memo,destino,txid"));
        assert!(text.contains("pagamento"));
        assert!(text.lines().count() >= 2); // header + >=1 seeded row
    }

    #[test]
    fn iso_date_is_correct() {
        assert_eq!(super::iso_date(0), "1970-01-01");
        assert_eq!(super::iso_date(1_767_225_600), "2026-01-01");
        assert_eq!(super::iso_date(1_735_689_600), "2025-01-01");
    }

    #[test]
    fn ledger_csv_itemizes_payroll_into_n_rows() {
        let cfg = seeded_cfg(None); // seeded: 1 payment
        let body = br#"{"proposer":"Ana","lines":[{"label":"Alice","address":"u1alice","value_zec":"0.0003","memo":"maio"},{"label":"Bob","address":"u1bob","value_zec":"0.0002"}]}"#;
        assert_eq!(handle(&cfg, "POST", "/api/payroll", body).status, 201);

        let r = handle(&cfg, "GET", "/api/ledger.csv", b"");
        let text = String::from_utf8(r.body).unwrap();
        // header + 1 payment + 2 payroll beneficiary rows.
        assert_eq!(text.lines().count(), 4);
        assert!(text.contains("Alice") && text.contains("Bob"));
        assert_eq!(text.matches(",folha,").count(), 2); // each beneficiary is its own entry
    }

    #[test]
    fn csv_field_escapes_commas_and_quotes() {
        assert_eq!(csv_field("plain"), "plain");
        assert_eq!(csv_field("a,b"), "\"a,b\"");
        assert_eq!(csv_field("she said \"hi\""), "\"she said \"\"hi\"\"\"");
    }

    // ---- payroll (N outputs, one approval) ----

    #[test]
    fn payroll_preview_from_csv_reports_lines_errors_summary() {
        let cfg = seeded_cfg(None);
        let body =
            br#"{"csv":"Alice,u1alice,0.0003,maio\nBob,u1bob,0.0002,\nCarol,u1carol,oops,x"}"#;
        let r = handle(&cfg, "POST", "/api/payroll/preview", body);
        assert_eq!(r.status, 200);
        let j = body_json(&r);
        assert_eq!(j["lines"].as_array().unwrap().len(), 2); // Alice + Bob
        assert_eq!(j["errors"].as_array().unwrap().len(), 1); // Carol: bad amount
        assert_eq!(j["summary"]["count"], 2);
        assert_eq!(j["summary"]["total_zec"], "0.00050000");
    }

    #[test]
    fn payroll_create_stores_lines_and_single_get_returns_them() {
        let cfg = seeded_cfg(None);
        let body = br#"{"proposer":"Ana","lines":[{"label":"Alice","address":"u1alice","value_zec":"0.0003","memo":"maio"},{"address":"u1bob","value_zec":"0.0002"}]}"#;
        let r = handle(&cfg, "POST", "/api/payroll", body);
        assert_eq!(r.status, 201);
        let j = body_json(&r);
        assert_eq!(j["proposal"]["kind"], "payroll");
        assert_eq!(j["proposal"]["value_zec"], "0.00050000");
        assert_eq!(j["lines"].as_array().unwrap().len(), 2);

        let id = j["proposal"]["id"].as_str().unwrap().to_string();
        let g = handle(&cfg, "GET", &format!("/api/proposals/{id}"), b"");
        assert_eq!(g.status, 200);
        assert_eq!(body_json(&g)["lines"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn payroll_empty_is_400() {
        let cfg = seeded_cfg(None);
        let r = handle(
            &cfg,
            "POST",
            "/api/payroll",
            br#"{"proposer":"Ana","lines":[]}"#,
        );
        assert_eq!(r.status, 400);
    }

    #[test]
    fn payroll_bad_line_is_400() {
        let cfg = seeded_cfg(None);
        let r = handle(
            &cfg,
            "POST",
            "/api/payroll",
            br#"{"proposer":"Ana","lines":[{"address":"nao-e-endereco","value_zec":"0.1"}]}"#,
        );
        assert_eq!(r.status, 400);
        assert_eq!(body_json(&r)["error"], "invalid line");
    }

    #[test]
    fn payroll_overspend_is_400_with_live_wallet() {
        let bal = Balance {
            chain_tip_height: 1,
            orchard_spendable: Zatoshis::from_u64(100_000).unwrap(),
            ironwood_spendable: Zatoshis::ZERO,
            sapling_spendable: Zatoshis::ZERO,
            transparent_spendable: Zatoshis::ZERO,
            total: Zatoshis::from_u64(100_000).unwrap(),
        };
        let cfg = seeded_cfg(Some(Box::new(FakeWallet { result: Ok(bal) })));
        // Real Orchard addresses so the OVERSPEND aggregate is what fires (fakes would be
        // rejected as malformed first).
        let body = format!(
            r#"{{"proposer":"Ana","lines":[{{"address":"{SLICE_ADDRESS}","value_zec":"1.0"}},{{"address":"{SLICE_ADDRESS}","value_zec":"1.0"}}]}}"#
        );
        let r = handle(&cfg, "POST", "/api/payroll", body.as_bytes());
        assert_eq!(r.status, 400);
        assert_eq!(body_json(&r)["error"], "payroll invalid");
    }

    #[test]
    fn payroll_send_attempts_ceremony_and_502_on_missing_tools() {
        let db = tmp_db();
        let mut store = Store::open(&db).unwrap();
        seed_demo(&mut store).unwrap();
        drop(store);
        let mut cfg = cfg_with(db, None);
        cfg.ceremony = Some(dummy_ceremony()); // fake tool paths

        let r = handle(
            &cfg,
            "POST",
            "/api/payroll",
            br#"{"proposer":"Alice","lines":[{"address":"u1a","value_zec":"0.0002"}]}"#,
        );
        assert_eq!(r.status, 201);
        let id = body_json(&r)["proposal"]["id"]
            .as_str()
            .unwrap()
            .to_string();
        let a = handle(
            &cfg,
            "POST",
            &format!("/api/proposals/{id}/approve"),
            br#"{"member":"Bob"}"#,
        );
        assert_eq!(body_json(&a)["proposal"]["state"], "ready");
        // Payroll now goes through the multi-output engine; with dummy tool paths the
        // build step fails and surfaces a clean 502 (not a silent success, not a 501).
        let s = handle(
            &cfg,
            "POST",
            &format!("/api/proposals/{id}/send"),
            br#"{"dry_run":false}"#,
        );
        assert_eq!(s.status, 502);
        assert_eq!(body_json(&s)["error"], "send failed");
    }

    /// Removes its directory when dropped, panics included.
    #[cfg(unix)]
    struct SendDir(std::path::PathBuf);
    #[cfg(unix)]
    impl Drop for SendDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// A ceremony whose tools are scripts in `dir`: the signer builds, extracts and injects a real
    /// signed vector, one member ("Alice") signs alone, and the engine answers `pczt send` and every
    /// wallet command with `send` and `wallet` (shell bodies). Every signer call is logged.
    #[cfg(unix)]
    fn scripted_ceremony(
        dir: &std::path::Path,
        send: &str,
        wallet: &str,
    ) -> (
        crate::send::SendConfig,
        std::path::PathBuf,
        std::net::TcpListener,
    ) {
        const VECTOR: &[u8] =
            include_bytes!("../../konclave-signer/tests/vectors/ironwood_single_spend.proven.pczt");
        const PROVEN: &[u8] = include_bytes!(
            "../../konclave-signer/tests/vectors/ironwood_zero_value_spend.proven.pczt"
        );
        std::fs::create_dir_all(dir).unwrap();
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
                "case \"$1 $4\" in \"pczt prove\") cat >/dev/null; cat {};; \"pczt send\") cat >/dev/null; {send};; wallet*) {wallet};; *) exit 1;; esac",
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
                vector.display(),
            ),
        );
        let frost = script(
            "frost-client",
            "cat >/dev/null\nif [ \"$1\" = coordinator ]; then out=; prev=; for a in \"$@\"; do [ \"$prev\" = -o ] && out=\"$a\"; prev=\"$a\"; done; head -c 64 /dev/zero > \"$out\"; fi".to_string(),
        );
        let frostd = script("frostd", "sleep 30".to_string());
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let sc: crate::send::SendConfig = serde_json::from_value(serde_json::json!({
            "devtool": devtool, "wallet_dir": dir.join("wallet"), "lightwalletd": "zec.rocks:443",
            "account": "acc", "konclave_signer": signer, "frostd": frostd, "frost_client": frost,
            "members": [{"name": "Alice", "pubkey": "aa", "config": "/c"}], "threshold": 1,
            "group": SLICE_GROUP, "frostd_cert": "c", "frostd_key": "k", "frostd_ip": "127.0.0.1",
            "frostd_port": port, "server_url": "s", "work_dir": dir.join("work"),
        }))
        .unwrap();
        (sc, log, listener)
    }

    /// A ready payroll on the seeded vault; returns its id.
    fn ready_payroll(cfg: &Config) -> String {
        let r = handle(
            cfg,
            "POST",
            "/api/payroll",
            br#"{"proposer":"Alice","lines":[{"address":"u1a","value_zec":"0.0002"}]}"#,
        );
        assert_eq!(r.status, 201);
        let id = body_json(&r)["proposal"]["id"]
            .as_str()
            .unwrap()
            .to_string();
        let a = handle(
            cfg,
            "POST",
            &format!("/api/proposals/{id}/approve"),
            br#"{"member":"Bob"}"#,
        );
        assert_eq!(body_json(&a)["proposal"]["state"], "ready");
        id
    }

    /// The next Send of a proposal builds nothing until the earlier attempt is settled against the
    /// chain.
    #[cfg(unix)]
    #[test]
    fn a_repeated_send_is_answered_in_order() {
        let dir = std::env::temp_dir().join(format!("konclave-held-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let _guard = SendDir(dir.clone());
        let (sc, log, listener) =
            scripted_ceremony(&dir, "echo 'Sending transaction...'; exit 1", "exit 1");
        let db = tmp_db();
        let mut store = Store::open(&db).unwrap();
        seed_demo(&mut store).unwrap();
        drop(store);
        let mut cfg = cfg_with(db, None);
        cfg.ceremony = Some(sc);
        let id = ready_payroll(&cfg);
        let send = format!("/api/proposals/{id}/send");

        let first = handle(&cfg, "POST", &send, br#"{"dry_run":false}"#);
        assert_eq!(
            first.status,
            502,
            "{}",
            String::from_utf8_lossy(&first.body)
        );
        assert_eq!(
            body_json(&first)["error"],
            crate::send_record::BROADCAST_TEXT
        );
        let second = handle(&cfg, "POST", &send, br#"{"dry_run":false}"#);
        assert_eq!(
            second.status,
            409,
            "{}",
            String::from_utf8_lossy(&second.body)
        );
        assert_eq!(
            body_json(&second)["error"],
            crate::send_record::UNSETTLED_TEXT
        );
        let builds = std::fs::read_to_string(&log)
            .unwrap_or_default()
            .lines()
            .filter(|l| l.starts_with("build-payroll"))
            .count();
        assert_eq!(builds, 1, "one build for one approval");
        let p = handle(&cfg, "GET", &format!("/api/proposals/{id}"), b"");
        assert_eq!(body_json(&p)["proposal"]["state"], "ready");
        drop(listener);
    }

    /// A proposal already sent, or found mined, is not sent again.
    #[cfg(unix)]
    #[test]
    fn a_finished_proposal_keeps_its_state() {
        let dir = std::env::temp_dir().join(format!("konclave-sent-again-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let _guard = SendDir(dir.clone());
        let txid = "cd".repeat(32);
        let (sc, log, listener) = scripted_ceremony(
            &dir,
            &format!("echo 'Sending transaction...'; echo {txid}"),
            "exit 1",
        );
        let db = tmp_db();
        let mut store = Store::open(&db).unwrap();
        seed_demo(&mut store).unwrap();
        drop(store);
        let mut cfg = cfg_with(db.clone(), None);
        cfg.ceremony = Some(sc);
        for state in [
            crate::proposal::ProposalState::Sent,
            crate::proposal::ProposalState::Confirmed,
        ] {
            let id = ready_payroll(&cfg);
            let mut store = Store::open(&db).unwrap();
            let mut rec = store.get_proposal(&id).unwrap().unwrap();
            rec.state = state;
            rec.txid = Some(txid.clone());
            store.update_proposal(&rec).unwrap();
            drop(store);

            let r = handle(
                &cfg,
                "POST",
                &format!("/api/proposals/{id}/send"),
                br#"{"dry_run":false}"#,
            );
            assert_eq!(
                r.status,
                409,
                "{state:?}: {}",
                String::from_utf8_lossy(&r.body)
            );
            assert_eq!(body_json(&r)["error"], "not ready", "{state:?}");
            let p = handle(&cfg, "GET", &format!("/api/proposals/{id}"), b"");
            assert_eq!(
                body_json(&p)["proposal"]["txid"],
                txid.as_str(),
                "{state:?}"
            );
        }
        let builds = std::fs::read_to_string(&log)
            .unwrap_or_default()
            .lines()
            .filter(|l| l.starts_with("build-payroll"))
            .count();
        assert_eq!(builds, 0);
        drop(listener);
    }

    /// A rehearsal signs and stops: nothing goes to the network and nothing is put on record.
    #[cfg(unix)]
    #[test]
    fn a_dry_run_answers_as_a_dry_run() {
        let dir = std::env::temp_dir().join(format!("konclave-rehearse-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let _guard = SendDir(dir.clone());
        let marker = dir.join("went-out");
        let (sc, _log, listener) = scripted_ceremony(
            &dir,
            &format!("touch {}; echo {}", marker.display(), "ab".repeat(32)),
            "exit 1",
        );
        let db = tmp_db();
        let mut store = Store::open(&db).unwrap();
        seed_demo(&mut store).unwrap();
        drop(store);
        let mut cfg = cfg_with(db, None);
        cfg.ceremony = Some(sc);
        let id = ready_payroll(&cfg);

        let r = handle(
            &cfg,
            "POST",
            &format!("/api/proposals/{id}/send"),
            br#"{"dry_run":true}"#,
        );
        assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
        assert_eq!(body_json(&r)["dry_run"], true);
        assert!(!marker.exists(), "a dry run reached the network");
        let records = std::fs::read_dir(send_records_dir(&cfg))
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|v| std::fs::read_dir(v.path().join("send-attempts")).ok())
            .flatten()
            .count();
        assert_eq!(records, 0, "a dry run is not put on record");
        let p = handle(&cfg, "GET", &format!("/api/proposals/{id}"), b"");
        assert_eq!(body_json(&p)["proposal"]["state"], "ready");
        drop(listener);
    }

    /// A send that goes out marks the proposal sent with the txid the engine reported, and a second
    /// Send builds nothing.
    #[cfg(unix)]
    #[test]
    fn a_send_records_its_txid() {
        let dir = std::env::temp_dir().join(format!("konclave-sent-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let _guard = SendDir(dir.clone());
        // The id of the signed vector, as the engine reports it for those bytes.
        let txid = "b00389cb8e27c8cd7d293dc21578c88e216703e54a47371313220c2026e12d33".to_string();
        let (sc, log, listener) = scripted_ceremony(
            &dir,
            &format!("echo 'Sending transaction...'; echo {txid}"),
            "exit 1",
        );
        let db = tmp_db();
        let mut store = Store::open(&db).unwrap();
        seed_demo(&mut store).unwrap();
        drop(store);
        let mut cfg = cfg_with(db, None);
        cfg.ceremony = Some(sc);
        let id = ready_payroll(&cfg);
        let send = format!("/api/proposals/{id}/send");

        let first = handle(&cfg, "POST", &send, br#"{"dry_run":false}"#);
        assert_eq!(
            first.status,
            200,
            "{}",
            String::from_utf8_lossy(&first.body)
        );
        let b = body_json(&first);
        assert_eq!(b["txid"], txid.as_str());
        assert_eq!(b["proposal"]["state"], "sent");
        assert_eq!(b["proposal"]["txid"], txid.as_str());
        let records = send_records_dir(&cfg);
        let on_record = std::fs::read_dir(&records)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|v| std::fs::read_dir(v.path().join("send-attempts")).ok())
            .flatten()
            .flatten()
            .filter_map(|f| std::fs::read_to_string(f.path()).ok())
            .filter(|t| t.contains(&txid))
            .count();
        assert_eq!(on_record, 1, "the send is on record with its txid");
        let second = handle(&cfg, "POST", &send, br#"{"dry_run":false}"#);
        assert_eq!(
            second.status,
            409,
            "{}",
            String::from_utf8_lossy(&second.body)
        );
        let builds = std::fs::read_to_string(&log)
            .unwrap_or_default()
            .lines()
            .filter(|l| l.starts_with("build-payroll"))
            .count();
        assert_eq!(builds, 1);
        drop(listener);
    }

    /// A send that went out but whose proposal could not be marked sent says so: the answer carries
    /// the txid and the record error beside the proposal as it still reads, so the screen does not
    /// take an unchanged proposal for an unsent payment.
    #[cfg(unix)]
    #[test]
    fn a_send_that_went_out_but_was_not_recorded_says_so() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("konclave-unrecorded-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let _guard = SendDir(dir.clone());
        let db_dir = dir.join("db");
        std::fs::create_dir_all(&db_dir).unwrap();
        let db = db_dir.join("bridge.db").to_string_lossy().into_owned();
        let txid = "b00389cb8e27c8cd7d293dc21578c88e216703e54a47371313220c2026e12d33".to_string();
        // The broadcast succeeds and, as it does, the database's folder stops taking new files, so
        // the write that marks the proposal sent fails while the proposal can still be read.
        let (sc, _log, listener) = scripted_ceremony(
            &dir,
            &format!("chmod 555 {}; echo {txid}", db_dir.display()),
            "exit 1",
        );
        let mut store = Store::open(&db).unwrap();
        seed_demo(&mut store).unwrap();
        drop(store);
        let mut cfg = cfg_with(db, None);
        cfg.ceremony = Some(sc);
        let id = ready_payroll(&cfg);

        let r = handle(
            &cfg,
            "POST",
            &format!("/api/proposals/{id}/send"),
            br#"{"dry_run":false}"#,
        );
        let probe = std::fs::write(db_dir.join("probe"), b"").is_ok();
        std::fs::set_permissions(&db_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(
            !probe,
            "this test needs a folder it cannot write to (it is running as root)"
        );
        assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
        let b = body_json(&r);
        assert_eq!(b["txid"], txid.as_str());
        assert!(
            b["record_error"].as_str().is_some_and(|e| !e.is_empty()),
            "the record error is in the answer: {b}"
        );
        assert_eq!(
            b["proposal"]["state"], "ready",
            "the proposal as it still reads"
        );
        drop(listener);
    }

    // ---- send guards (the ceremony itself is validated live, not in unit tests) ----

    fn dummy_ceremony() -> crate::send::SendConfig {
        // The group MUST match the seeded vault (SLICE_GROUP) so the vault-binding guard in
        // send_proposal passes and the ceremony is actually attempted.
        serde_json::from_str(&format!(
            r#"{{"devtool":"/x","wallet_dir":"/w","lightwalletd":"z:443","account":"a",
                "konclave_signer":"/ks","frostd":"/fd","frost_client":"/fc",
                "members":[{{"name":"Alice","pubkey":"aa","config":"a.toml"}},
                           {{"name":"Bob","pubkey":"bb","config":"b.toml"}},
                           {{"name":"Carol","pubkey":"cc","config":"c.toml"}}],
                "threshold":2,"group":"{SLICE_GROUP}","frostd_cert":"c.pem","frostd_key":"k.pem",
                "server_url":"127.0.0.1:2744","work_dir":"/tmp/w"}}"#,
        ))
        .unwrap()
    }

    #[test]
    fn send_refuses_a_proposal_from_a_vault_the_ceremony_is_not_configured_for() {
        use crate::proposal::{ProposalState, Quorum};
        use crate::store::{ProposalRecord, VaultRecord};
        let db = tmp_db();
        let mut store = Store::open(&db).unwrap();
        seed_demo(&mut store).unwrap();
        // A second vault with a DIFFERENT group key than the configured ceremony (SLICE_GROUP).
        store
            .save_vault(&VaultRecord {
                id: "vault-other".into(),
                name: "Other".into(),
                quorum: Quorum::new(2, 3).unwrap(),
                group_pubkey: "00".repeat(32), // != SLICE_GROUP
                orchard_address: SLICE_ADDRESS.into(),
                ufvk: "u".into(),
                server_url: None,
            })
            .unwrap();
        // A Ready proposal on that other vault.
        store
            .insert_proposal(&ProposalRecord {
                id: "p-other".into(),
                vault_id: "vault-other".into(),
                kind: ProposalKind::Payment,
                state: ProposalState::Ready,
                proposer: "Alice".into(),
                value_total: Zatoshis::from_u64(1000).unwrap(),
                memo: None,
                to_address: Some(SLICE_ADDRESS.into()),
                expiry_unix: None,
                txid: None,
                created_at: Some(0),
                approvals: vec!["Alice".into(), "Bob".into()],
                refusals: vec![],
            })
            .unwrap();
        drop(store);
        let mut cfg = cfg_with(db, None);
        cfg.ceremony = Some(dummy_ceremony()); // configured for SLICE_GROUP, not vault-other

        let s = handle(
            &cfg,
            "POST",
            "/api/proposals/p-other/send",
            br#"{"dry_run":false}"#,
        );
        assert_eq!(
            s.status, 409,
            "a send from a vault the ceremony isn't configured for must be refused"
        );
        assert_eq!(body_json(&s)["error"], "vault not signable here");
    }

    #[test]
    fn settle_refuses_a_proposal_from_a_vault_the_ceremony_is_not_configured_for() {
        use crate::proposal::{ProposalState, Quorum};
        use crate::store::{ProposalRecord, VaultRecord};
        let db = tmp_db();
        let mut store = Store::open(&db).unwrap();
        seed_demo(&mut store).unwrap();
        // A second vault with a DIFFERENT group key than the configured ceremony (SLICE_GROUP).
        store
            .save_vault(&VaultRecord {
                id: "vault-other".into(),
                name: "Other".into(),
                quorum: Quorum::new(2, 3).unwrap(),
                group_pubkey: "00".repeat(32), // != SLICE_GROUP
                orchard_address: SLICE_ADDRESS.into(),
                ufvk: "u".into(),
                server_url: None,
            })
            .unwrap();
        // A Ready proposal on that other vault.
        store
            .insert_proposal(&ProposalRecord {
                id: "p-other".into(),
                vault_id: "vault-other".into(),
                kind: ProposalKind::Payment,
                state: ProposalState::Ready,
                proposer: "Alice".into(),
                value_total: Zatoshis::from_u64(1000).unwrap(),
                memo: None,
                to_address: Some(SLICE_ADDRESS.into()),
                expiry_unix: None,
                txid: None,
                created_at: Some(0),
                approvals: vec!["Alice".into(), "Bob".into()],
                refusals: vec![],
            })
            .unwrap();
        drop(store);
        let mut cfg = cfg_with(db, None);
        cfg.ceremony = Some(dummy_ceremony()); // configured for SLICE_GROUP, not vault-other

        let s = handle(&cfg, "POST", "/api/proposals/p-other/settle", b"");
        assert_eq!(
            s.status, 409,
            "a settle against a vault the ceremony isn't configured for must be refused"
        );
        assert_eq!(body_json(&s)["error"], "vault not signable here");
    }

    #[test]
    fn dkg_refuses_a_quorum_of_one() {
        // frost-core refuses min_signers < 2 (#589); the bridge used to accept 1-of-n here and
        // only fail inside the ceremony, as a 502.
        let mut cfg = seeded_cfg(None);
        cfg.ceremony = Some(dummy_ceremony());
        let body = br#"{"name":"Caixa","threshold":1,"members":["Ana","Bia"]}"#;
        let r = handle(&cfg, "POST", "/api/vault/dkg", body);
        assert_eq!(r.status, 400);
        assert_eq!(body_json(&r)["error"], "invalid quorum");
    }

    #[test]
    fn send_without_ceremony_config_is_501() {
        let cfg = seeded_cfg(None); // ceremony: None
        let r = handle(
            &cfg,
            "POST",
            "/api/proposals/anything/send",
            br#"{"dry_run":false}"#,
        );
        assert_eq!(r.status, 501);
        assert_eq!(body_json(&r)["error"], "ceremony not configured");
    }

    #[test]
    fn send_on_non_ready_proposal_is_409() {
        let db = tmp_db();
        let mut store = Store::open(&db).unwrap();
        seed_demo(&mut store).unwrap();
        drop(store);
        let mut cfg = cfg_with(db, None);
        cfg.ceremony = Some(dummy_ceremony());
        let id = create_one(&cfg); // awaiting (2-of-3, only proposer approved)
        let r = handle(
            &cfg,
            "POST",
            &format!("/api/proposals/{id}/send"),
            br#"{"dry_run":false}"#,
        );
        assert_eq!(r.status, 409);
        assert_eq!(body_json(&r)["error"], "not ready");
    }

    #[test]
    fn a_dry_run_needs_a_ready_proposal() {
        let db = tmp_db();
        let mut store = Store::open(&db).unwrap();
        seed_demo(&mut store).unwrap();
        drop(store);
        let mut cfg = cfg_with(db, None);
        cfg.ceremony = Some(dummy_ceremony());
        let id = create_one(&cfg);
        let r = handle(
            &cfg,
            "POST",
            &format!("/api/proposals/{id}/send"),
            br#"{"dry_run":true}"#,
        );
        assert_eq!(r.status, 409, "{}", String::from_utf8_lossy(&r.body));
        assert_eq!(body_json(&r)["error"], "not ready");
    }

    /// An earlier attempt is settled before a new send, whatever the proposal reads by now.
    #[cfg(unix)]
    #[test]
    fn the_bridge_send_follows_the_coordinators_steps() {
        for (n, state, want) in [
            (
                0,
                crate::proposal::ProposalState::Expired,
                crate::send_record::UNSETTLED_TEXT,
            ),
            (1, crate::proposal::ProposalState::Confirmed, "not ready"),
        ] {
            let dir =
                std::env::temp_dir().join(format!("konclave-earlier-{n}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            let _guard = SendDir(dir.clone());
            let (sc, log, listener) =
                scripted_ceremony(&dir, "echo 'Sending transaction...'; exit 1", "exit 1");
            let db = tmp_db();
            let mut store = Store::open(&db).unwrap();
            seed_demo(&mut store).unwrap();
            drop(store);
            let mut cfg = cfg_with(db.clone(), None);
            cfg.ceremony = Some(sc);
            let id = ready_payroll(&cfg);
            let send = format!("/api/proposals/{id}/send");
            let first = handle(&cfg, "POST", &send, br#"{"dry_run":false}"#);
            assert_eq!(
                first.status,
                502,
                "{}",
                String::from_utf8_lossy(&first.body)
            );
            let mut store = Store::open(&db).unwrap();
            let mut rec = store.get_proposal(&id).unwrap().unwrap();
            rec.state = state;
            store.update_proposal(&rec).unwrap();
            drop(store);
            let second = handle(&cfg, "POST", &send, br#"{"dry_run":false}"#);
            assert_eq!(
                second.status,
                409,
                "{state:?} {}",
                String::from_utf8_lossy(&second.body)
            );
            assert_eq!(body_json(&second)["error"], want, "{state:?}");
            let builds = std::fs::read_to_string(&log)
                .unwrap_or_default()
                .lines()
                .filter(|l| l.starts_with("build-payroll"))
                .count();
            assert_eq!(builds, 1, "{state:?}");
            drop(listener);
        }
    }

    // A send body that does not read as a SendReq, or does not say dry_run, must not fall
    // back to a real send. Each of these reaches a Ready proposal with a ceremony configured,
    // so without the check the ceremony is attempted (the 502 of the fake tools).
    #[test]
    fn send_with_a_body_that_does_not_parse_is_400_and_sends_nothing() {
        for body in [
            &b""[..],
            b"{}",
            br#"{"dry_run":null}"#,
            b"{not json",
            br#"{"dry_run":"true"}"#,
            br#"{"dryRun":true}"#,
            br#"["dry_run"]"#,
        ] {
            let db = tmp_db();
            let mut store = Store::open(&db).unwrap();
            seed_demo(&mut store).unwrap();
            drop(store);
            let mut cfg = cfg_with(db, None);
            cfg.ceremony = Some(dummy_ceremony());
            let r = handle(
                &cfg,
                "POST",
                "/api/payroll",
                br#"{"proposer":"Alice","lines":[{"address":"u1a","value_zec":"0.0002"}]}"#,
            );
            let id = body_json(&r)["proposal"]["id"]
                .as_str()
                .unwrap()
                .to_string();
            let a = handle(
                &cfg,
                "POST",
                &format!("/api/proposals/{id}/approve"),
                br#"{"member":"Bob"}"#,
            );
            assert_eq!(body_json(&a)["proposal"]["state"], "ready");

            let s = handle(&cfg, "POST", &format!("/api/proposals/{id}/send"), body);
            let shown = String::from_utf8_lossy(body);
            assert_eq!(s.status, 400, "body {shown} must be refused, not sent");
            assert_eq!(body_json(&s)["error"], "invalid send request");
            let g = handle(&cfg, "GET", &format!("/api/proposals/{id}"), b"");
            assert_eq!(body_json(&g)["proposal"]["state"], "ready", "body {shown}");
            // The control: a body that says what it wants still reaches the ceremony (the fake
            // tools fail it with 502), so the 400 above is the parse, not something earlier.
            for ok in [&br#"{"dry_run":true}"#[..], br#"{"dry_run":false}"#] {
                let c = handle(&cfg, "POST", &format!("/api/proposals/{id}/send"), ok);
                assert_eq!(c.status, 502, "{}", String::from_utf8_lossy(ok));
            }
        }
    }

    #[test]
    fn send_on_missing_proposal_is_404() {
        let mut cfg = seeded_cfg(None);
        cfg.ceremony = Some(dummy_ceremony());
        let r = handle(
            &cfg,
            "POST",
            "/api/proposals/deadbeef/send",
            br#"{"dry_run":false}"#,
        );
        assert_eq!(r.status, 404);
    }

    // #1017: the fee estimate takes the number of outputs, so the DTO says it. A payroll's count is
    // its saved lines; when it cannot be read it is absent, which a consumer must read as unknown.
    fn record_of(id: &str, kind: ProposalKind) -> ProposalRecord {
        ProposalRecord {
            id: id.into(),
            vault_id: "v".into(),
            kind,
            state: crate::proposal::ProposalState::Awaiting,
            proposer: "alice".into(),
            value_total: Zatoshis::from_u64(10_000).unwrap(),
            memo: None,
            to_address: None,
            expiry_unix: None,
            txid: None,
            created_at: Some(1),
            approvals: vec![],
            refusals: vec![],
        }
    }

    #[test]
    fn the_proposal_dto_carries_how_many_outputs_it_pays() {
        use crate::payroll::PayrollLine;
        let mut store = Store::open_in_memory().unwrap();
        store
            .save_vault(&VaultRecord {
                id: "v".into(),
                name: "V".into(),
                quorum: crate::proposal::Quorum::new(2, 3).unwrap(),
                group_pubkey: "g".into(),
                orchard_address: "a".into(),
                ufvk: "u".into(),
                server_url: None,
            })
            .unwrap();
        let line = |a: &str| PayrollLine {
            label: None,
            address: a.into(),
            value: Zatoshis::from_u64(5_000).unwrap(),
            memo: String::new(),
        };
        let payment = record_of("pay", ProposalKind::Payment);
        let payroll = record_of("roll", ProposalKind::Payroll);
        let empty = record_of("empty", ProposalKind::Payroll);
        for r in [&payment, &payroll, &empty] {
            store.insert_proposal(r).unwrap();
        }
        store
            .save_payroll_lines("roll", &[line("u1a"), line("u1b"), line("u1c")])
            .unwrap();

        let json = |r: ProposalRecord| {
            serde_json::to_value(ProposalDto::with_store(r, &store, &Default::default())).unwrap()
        };
        assert_eq!(json(payment)["destinations"], 1);
        assert_eq!(json(payroll)["destinations"], 3);
        // A payroll with no readable lines is unknown, never 1.
        assert!(json(empty)["destinations"].is_null());
    }

    // The handlers, not only the constructor: a handler that builds the DTO another way would
    // show a payroll with no count, and the cost of every open payroll would read as unknown.
    #[test]
    fn the_list_and_the_ledger_carry_a_payrolls_line_count() {
        use crate::payroll::PayrollLine;
        let db = tmp_db();
        {
            let mut store = Store::open(&db).unwrap();
            store
                .save_vault(&VaultRecord {
                    id: "v".into(),
                    name: "V".into(),
                    quorum: crate::proposal::Quorum::new(2, 3).unwrap(),
                    group_pubkey: "g".into(),
                    orchard_address: "a".into(),
                    ufvk: "u".into(),
                    server_url: None,
                })
                .unwrap();
            store
                .insert_proposal(&record_of("roll", ProposalKind::Payroll))
                .unwrap();
            let line = |a: &str| PayrollLine {
                label: None,
                address: a.into(),
                value: Zatoshis::from_u64(5_000).unwrap(),
                memo: String::new(),
            };
            store
                .save_payroll_lines("roll", &[line("u1a"), line("u1b"), line("u1c")])
                .unwrap();
        }
        let cfg = cfg_with(db, None);
        for (path, key) in [("/api/proposals", "proposals"), ("/api/ledger", "ledger")] {
            let r = handle(&cfg, "GET", path, b"");
            assert_eq!(r.status, 200, "{path}");
            let v = body_json(&r);
            assert_eq!(v[key][0]["destinations"], 3, "{path}");
        }
    }

    // ---- a send that is on record and not settled, as the bridge tells the screen ----

    /// The record a send leaves, with an expiry height, for the vault the demo seeds.
    fn record_send_of(cfg: &Config, proposal: &str, txid: &str, expiry_height: u32) {
        crate::send_record::record_attempt(
            &send_records_dir(cfg),
            &crate::send_record::Attempt {
                version: 1,
                proposal_id: proposal.into(),
                vault_id: crate::helper::proposal_file_stem("vault-slice"),
                txid: txid.into(),
                reported_txid: None,
                sighash: "ab".repeat(32),
                signatures: vec![],
                expiry_height,
                branch_id: None,
                recorded_at_unix: 1,
            },
        )
        .unwrap();
    }

    /// A wallet script: the chain is at `tip` and `mined` are on it. Every call is logged to `marker`.
    #[cfg(unix)]
    fn wallet_body(marker: &std::path::Path, tip: u64, mined: &[&str]) -> String {
        let list: Vec<String> = mined
            .iter()
            .map(|t| format!("{{\"txid\":\"{t}\",\"mined_height\":7}}"))
            .collect();
        format!(
            "echo \"$*\" >> {}; case \"$*\" in *balance*) echo '{{\"chain_tip_height\":{tip},\"orchard_spendable\":0,\"sapling_spendable\":0,\"total\":0,\"transparent_spendable\":0}}';; *list-tx*) echo '[{}]';; *) exit 0;; esac",
            marker.display(),
            list.join(",")
        )
    }

    /// A bridge with a ready payroll whose send is on record (it may be on the network). Returns the
    /// config, the payroll's id, the log of the signer, the file the engine's send touches, the file
    /// every wallet call touches, and what keeps the listener open.
    #[cfg(unix)]
    struct HeldBridge {
        cfg: Config,
        id: String,
        signer_log: std::path::PathBuf,
        sent_marker: std::path::PathBuf,
        wallet_log: std::path::PathBuf,
        _dir: SendDir,
        _listener: std::net::TcpListener,
    }

    #[cfg(unix)]
    fn held_bridge(name: &str, tip: u64, mined: &[&str], expiry_height: u32) -> HeldBridge {
        held_bridge_with(name, expiry_height, |log| wallet_body(log, tip, mined))
    }

    /// [`held_bridge`] with the wallet's script chosen by the test (`log` is the file every call touches).
    #[cfg(unix)]
    fn held_bridge_with(
        name: &str,
        expiry_height: u32,
        wallet: impl Fn(&std::path::Path) -> String,
    ) -> HeldBridge {
        let dir = std::env::temp_dir().join(format!("konclave-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let guard = SendDir(dir.clone());
        std::fs::create_dir_all(&dir).unwrap();
        let sent_marker = dir.join("broadcast-ran");
        let wallet_log = dir.join("wallet.log");
        let (sc, signer_log, listener) = scripted_ceremony(
            &dir,
            &format!("touch {}; exit 1", sent_marker.display()),
            &wallet(&wallet_log),
        );
        let db = tmp_db();
        let mut store = Store::open(&db).unwrap();
        seed_demo(&mut store).unwrap();
        drop(store);
        let mut cfg = cfg_with(db, None);
        cfg.ceremony = Some(sc);
        let id = ready_payroll(&cfg);
        record_send_of(&cfg, &id, TX_A, expiry_height);
        HeldBridge {
            cfg,
            id,
            signer_log,
            sent_marker,
            wallet_log,
            _dir: guard,
            _listener: listener,
        }
    }

    #[cfg(unix)]
    fn nothing_was_built_or_sent(b: &HeldBridge) {
        let builds = std::fs::read_to_string(&b.signer_log)
            .unwrap_or_default()
            .lines()
            .filter(|l| l.starts_with("build-payroll"))
            .count();
        assert_eq!(builds, 0, "settling builds nothing");
        assert!(!b.sent_marker.exists(), "settling broadcasts nothing");
    }

    #[cfg(unix)]
    #[test]
    fn a_held_send_is_on_the_proposal_in_the_list_and_alone_and_no_read_asks_the_wallet() {
        let b = held_bridge("pending-reads", 1_000, &[], 5_000_000);
        let one = handle(&b.cfg, "GET", &format!("/api/proposals/{}", b.id), b"");
        let sp = &body_json(&one)["proposal"]["send_pending"];
        assert_eq!(sp["txid"], TX_A);
        assert_eq!(sp["unreadable"], false);
        assert_eq!(body_json(&one)["proposal"]["state"], "ready");

        let list = handle(&b.cfg, "GET", "/api/proposals", b"");
        let pa = body_json(&list)["proposals"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == b.id.as_str())
            .unwrap()
            .clone();
        assert_eq!(pa["send_pending"]["txid"], TX_A);
        let other = body_json(&list)["proposals"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] != b.id.as_str())
            .cloned()
            .expect("the list has a second proposal to compare with");
        assert!(
            other.get("send_pending").is_none(),
            "only the held one carries it"
        );
        let ledger = handle(&b.cfg, "GET", "/api/ledger", b"");
        let row = body_json(&ledger)["ledger"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == b.id.as_str())
            .cloned()
            .expect("the ledger lists the held payment");
        assert_eq!(row["send_pending"]["txid"], TX_A, "the ledger says it too");
        assert!(
            !b.wallet_log.exists(),
            "a GET reads files and the book, never the wallet"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_record_that_cannot_be_read_is_pending_with_no_txid() {
        let b = held_bridge("pending-unreadable", 1_000, &[], 5_000_000);
        let file = std::fs::read_dir(send_records_dir(&b.cfg))
            .unwrap()
            .flatten()
            .flat_map(|v| {
                std::fs::read_dir(v.path().join("send-attempts"))
                    .unwrap()
                    .flatten()
            })
            .next()
            .unwrap()
            .path();
        std::fs::write(&file, b"{not json").unwrap();
        let one = handle(&b.cfg, "GET", &format!("/api/proposals/{}", b.id), b"");
        let sp = &body_json(&one)["proposal"]["send_pending"];
        assert_eq!(sp["unreadable"], true, "{sp}");
        assert_eq!(sp["directory"], false, "one record, not the directory");
        assert!(sp["txid"].is_null());
    }

    #[cfg(unix)]
    #[test]
    fn a_vote_answers_with_the_held_send_still_on_the_proposal() {
        let dir =
            std::env::temp_dir().join(format!("konclave-pending-vote-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let _guard = SendDir(dir.clone());
        let db = tmp_db();
        let mut store = Store::open(&db).unwrap();
        seed_demo(&mut store).unwrap();
        drop(store);
        let cfg = cfg_with(db, None);
        let r = handle(
            &cfg,
            "POST",
            "/api/payroll",
            br#"{"proposer":"Alice","lines":[{"address":"u1a","value_zec":"0.0002"}]}"#,
        );
        let id = body_json(&r)["proposal"]["id"]
            .as_str()
            .unwrap()
            .to_string();
        record_send_of(&cfg, &id, TX_A, 5_000_000);
        let a = handle(
            &cfg,
            "POST",
            &format!("/api/proposals/{id}/approve"),
            br#"{"member":"Bob"}"#,
        );
        assert_eq!(a.status, 200);
        assert_eq!(body_json(&a)["proposal"]["send_pending"]["txid"], TX_A);
    }

    #[cfg(unix)]
    #[test]
    fn settling_a_send_found_mined_records_it_sent_and_builds_nothing() {
        let b = held_bridge("settle-mined", 1_000, &[TX_A], 5_000_000);
        let r = handle(
            &b.cfg,
            "POST",
            &format!("/api/proposals/{}/settle", b.id),
            b"",
        );
        assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
        let j = body_json(&r);
        assert_eq!(j["proposal"]["state"], "sent");
        assert!(j["proposal"].get("send_pending").is_none());
        assert_eq!(j["txid"], TX_A);
        nothing_was_built_or_sent(&b);
    }

    #[cfg(unix)]
    #[test]
    fn settling_a_send_that_can_still_be_mined_changes_nothing() {
        let b = held_bridge("settle-possible", 1_000, &[], 5_000_000);
        let r = handle(
            &b.cfg,
            "POST",
            &format!("/api/proposals/{}/settle", b.id),
            b"",
        );
        assert_eq!(r.status, 409, "{}", String::from_utf8_lossy(&r.body));
        assert_eq!(body_json(&r)["error"], crate::send_record::UNSETTLED_TEXT);
        let one = handle(&b.cfg, "GET", &format!("/api/proposals/{}", b.id), b"");
        assert_eq!(body_json(&one)["proposal"]["state"], "ready");
        assert_eq!(body_json(&one)["proposal"]["send_pending"]["txid"], TX_A);
        nothing_was_built_or_sent(&b);
    }

    /// What a refused settle says and why, so the screen can tell "wait" from "nothing will change".
    #[cfg(unix)]
    fn settle_refusal(b: &HeldBridge) -> serde_json::Value {
        let r = handle(
            &b.cfg,
            "POST",
            &format!("/api/proposals/{}/settle", b.id),
            b"",
        );
        assert_eq!(r.status, 409, "{}", String::from_utf8_lossy(&r.body));
        let j = body_json(&r);
        assert_eq!(j["error"], crate::send_record::UNSETTLED_TEXT);
        nothing_was_built_or_sent(b);
        j
    }

    fn record_file_of(b: &HeldBridge) -> PathBuf {
        std::fs::read_dir(send_records_dir(&b.cfg))
            .unwrap()
            .flatten()
            .flat_map(|v| {
                std::fs::read_dir(v.path().join("send-attempts"))
                    .unwrap()
                    .flatten()
            })
            .next()
            .unwrap()
            .path()
    }

    #[cfg(unix)]
    #[test]
    fn a_settle_refused_because_the_send_can_still_be_mined_says_until_when() {
        let b = held_bridge("settle-reason-possible", 1_000, &[], 5_000_000);
        let j = settle_refusal(&b);
        assert_eq!(j["reason"], "still_possible");
        assert_eq!(j["until_height"], 5_000_000);
    }

    #[cfg(unix)]
    #[test]
    fn a_settle_refused_because_the_record_cannot_be_read_says_so_and_asks_no_wallet() {
        let b = held_bridge("settle-reason-unreadable", 1_000, &[], 5_000_000);
        let file = record_file_of(&b);
        std::fs::write(&file, b"{not json").unwrap();
        let j = settle_refusal(&b);
        assert_eq!(j["reason"], "unreadable");
        assert!(j.get("until_height").is_none());
        assert_eq!(std::fs::read(&file).unwrap(), b"{not json");
        assert!(
            !b.wallet_log.exists(),
            "an unreadable record asks no wallet"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_settle_refused_because_the_wallet_could_not_be_read_says_nothing_was_learned() {
        let b = held_bridge_with("settle-reason-wallet", 5_000_000, |_| "exit 1".into());
        let j = settle_refusal(&b);
        assert_eq!(j["reason"], "wallet_unread");
    }

    #[cfg(unix)]
    #[test]
    fn a_settle_refused_because_a_dead_send_could_not_be_archived_says_so() {
        use std::os::unix::fs::PermissionsExt;
        // SAFETY: geteuid has no preconditions and no side effects.
        if unsafe { libc::geteuid() } == 0 {
            eprintln!("SKIPPED: running as root, which renames inside a directory of mode 500");
            return;
        }
        let b = held_bridge("settle-reason-archive", 1_000_000, &[], 100);
        let dir = record_file_of(&b).parent().unwrap().to_path_buf();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        let j = settle_refusal(&b);
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(j["reason"], "archive_failed");
    }

    #[cfg(unix)]
    #[test]
    fn an_unreadable_record_directory_fails_closed_on_every_route() {
        use std::os::unix::fs::PermissionsExt;
        // SAFETY: geteuid has no preconditions and no side effects.
        if unsafe { libc::geteuid() } == 0 {
            eprintln!("SKIPPED: running as root, which reads a directory of mode 000");
            return;
        }
        let b = held_bridge("dir-unreadable-routes", 1_000_000, &[], 100);
        let at = record_file_of(&b).parent().unwrap().to_path_buf();
        std::fs::set_permissions(&at, std::fs::Permissions::from_mode(0o000)).unwrap();
        let one = handle(&b.cfg, "GET", &format!("/api/proposals/{}", b.id), b"");
        let list = handle(&b.cfg, "GET", "/api/proposals", b"");
        let settle = handle(
            &b.cfg,
            "POST",
            &format!("/api/proposals/{}/settle", b.id),
            b"",
        );
        let send = handle(
            &b.cfg,
            "POST",
            &format!("/api/proposals/{}/send", b.id),
            br#"{"dry_run":false}"#,
        );
        std::fs::set_permissions(&at, std::fs::Permissions::from_mode(0o700)).unwrap();
        let sp = body_json(&one)["proposal"]["send_pending"].clone();
        assert_eq!(sp["unreadable"], true, "{sp}");
        assert_eq!(sp["directory"], true, "the directory cannot be read: {sp}");
        assert!(sp["txid"].is_null());
        let row = body_json(&list)["proposals"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == b.id.as_str())
            .cloned()
            .unwrap();
        assert_eq!(row["send_pending"]["unreadable"], true);
        assert_eq!(
            settle.status,
            409,
            "{}",
            String::from_utf8_lossy(&settle.body)
        );
        assert_eq!(send.status, 409, "{}", String::from_utf8_lossy(&send.body));
        nothing_was_built_or_sent(&b);
    }

    #[cfg(unix)]
    #[test]
    fn an_unreadable_record_directory_does_not_supersede_a_reservation_when_the_vault_is_reconciled(
    ) {
        use std::os::unix::fs::PermissionsExt;
        // SAFETY: geteuid has no preconditions and no side effects.
        if unsafe { libc::geteuid() } == 0 {
            eprintln!("SKIPPED: running as root, which reads a directory of mode 000");
            return;
        }
        let db = tmp_db();
        seed_proposal(&db, "v", "p1", St::Ready, 80_000, 1);
        seed_attempt(&db, "v", "p1", TX_A);
        let dir = crate::send_record::attempts_dir(&records_of(&db), "v");
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o000)).unwrap();
        // The balance cannot fund it, which would supersede a payment nothing holds.
        let store = reconcile_held(&db, "v", 10_000, &[]);
        let st = state_of(&store, "p1");
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(
            st,
            St::Ready,
            "an unreadable directory holds, it does not supersede"
        );
    }

    #[cfg(unix)]
    #[test]
    fn settling_twice_and_a_send_on_a_superseded_payment_with_a_live_record() {
        let b = held_bridge("settle-twice", 1_000_000, &[], 100);
        let path = format!("/api/proposals/{}/settle", b.id);
        assert_eq!(handle(&b.cfg, "POST", &path, b"").status, 200);
        let again = handle(&b.cfg, "POST", &path, b"");
        assert_eq!(
            again.status,
            200,
            "{}",
            String::from_utf8_lossy(&again.body)
        );
        assert_eq!(body_json(&again)["proposal"]["state"], "ready");
        nothing_was_built_or_sent(&b);

        // Superseded while its send is still possible: neither a send nor a dry run builds anything.
        let c = held_bridge("superseded-live", 1_000, &[], 5_000_000);
        let mut store = Store::open(&c.cfg.db_path).unwrap();
        let mut rec = store.get_proposal(&c.id).unwrap().unwrap();
        rec.state = crate::proposal::ProposalState::Superseded;
        store.update_proposal(&rec).unwrap();
        drop(store);
        for body in [&br#"{"dry_run":false}"#[..], &br#"{"dry_run":true}"#[..]] {
            let s = handle(
                &c.cfg,
                "POST",
                &format!("/api/proposals/{}/send", c.id),
                body,
            );
            assert_eq!(s.status, 409, "{}", String::from_utf8_lossy(&s.body));
        }
        nothing_was_built_or_sent(&c);
    }

    /// Put the payment's expiry in the past, as the clock would after the window.
    #[cfg(unix)]
    fn pass_the_expiry(cfg: &Config, id: &str) {
        let mut store = Store::open(&cfg.db_path).unwrap();
        let mut rec = store.get_proposal(id).unwrap().unwrap();
        rec.expiry_unix = Some(1);
        store.update_proposal(&rec).unwrap();
    }

    #[cfg(unix)]
    fn state_in_the_book(cfg: &Config, id: &str) -> crate::proposal::ProposalState {
        Store::open(&cfg.db_path)
            .unwrap()
            .get_proposal(id)
            .unwrap()
            .unwrap()
            .state
    }

    #[cfg(unix)]
    #[test]
    fn a_ready_payment_past_its_expiry_reads_expired_and_send_refuses_it() {
        let dir = std::env::temp_dir().join(format!("konclave-ready-past-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let _guard = SendDir(dir.clone());
        let sent_marker = dir.join("broadcast-ran");
        std::fs::create_dir_all(&dir).unwrap();
        let (sc, signer_log, _listener) = scripted_ceremony(
            &dir,
            &format!("touch {}; exit 1", sent_marker.display()),
            "exit 1",
        );
        let db = tmp_db();
        let mut store = Store::open(&db).unwrap();
        seed_demo(&mut store).unwrap();
        drop(store);
        let mut cfg = cfg_with(db, None);
        cfg.ceremony = Some(sc);
        let id = ready_payroll(&cfg);
        pass_the_expiry(&cfg, &id);

        let r = handle(
            &cfg,
            "POST",
            &format!("/api/proposals/{id}/send"),
            br#"{"dry_run":false}"#,
        );
        assert_eq!(r.status, 409, "{}", String::from_utf8_lossy(&r.body));
        let j = body_json(&r);
        assert_eq!(j["error"], "not ready");
        assert!(j["detail"].as_str().unwrap().contains("expired"), "{j}");
        assert_eq!(
            state_in_the_book(&cfg, &id),
            crate::proposal::ProposalState::Expired
        );
        let builds = std::fs::read_to_string(&signer_log)
            .unwrap_or_default()
            .lines()
            .filter(|l| l.starts_with("build-payroll"))
            .count();
        assert_eq!(builds, 0, "nothing was built");
        assert!(!sent_marker.exists(), "nothing was sent");
    }

    #[cfg(unix)]
    #[test]
    fn a_ready_payment_with_a_send_on_record_keeps_its_state_past_its_expiry() {
        let b = held_bridge("held-past-expiry", 1_000, &[], 5_000_000);
        pass_the_expiry(&b.cfg, &b.id);
        let one = handle(&b.cfg, "GET", &format!("/api/proposals/{}", b.id), b"");
        assert_eq!(body_json(&one)["proposal"]["state"], "ready");
        assert_eq!(body_json(&one)["proposal"]["send_pending"]["txid"], TX_A);
        // Not mined, and still possible: the send answers as it did, builds nothing.
        let s = handle(
            &b.cfg,
            "POST",
            &format!("/api/proposals/{}/send", b.id),
            br#"{"dry_run":false}"#,
        );
        assert_eq!(s.status, 409);
        assert_eq!(body_json(&s)["error"], crate::send_record::UNSETTLED_TEXT);
        nothing_was_built_or_sent(&b);
    }

    #[cfg(unix)]
    #[test]
    fn a_ready_payment_past_its_expiry_stays_ready_while_the_records_cannot_be_read() {
        use std::os::unix::fs::PermissionsExt;
        // SAFETY: geteuid has no preconditions and no side effects.
        if unsafe { libc::geteuid() } == 0 {
            eprintln!("SKIPPED: running as root, which reads a directory of mode 000");
            return;
        }
        let b = held_bridge("unread-past-expiry", 1_000_000, &[], 100);
        pass_the_expiry(&b.cfg, &b.id);
        let at = record_file_of(&b).parent().unwrap().to_path_buf();
        std::fs::set_permissions(&at, std::fs::Permissions::from_mode(0o000)).unwrap();
        let one = handle(&b.cfg, "GET", &format!("/api/proposals/{}", b.id), b"");
        std::fs::set_permissions(&at, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(body_json(&one)["proposal"]["state"], "ready");
    }

    #[cfg(unix)]
    #[test]
    fn a_settle_that_closes_a_dead_send_past_the_expiry_answers_the_payment_as_expired() {
        let b = held_bridge("settle-past-expiry", 1_000_000, &[], 100);
        pass_the_expiry(&b.cfg, &b.id);
        // Still held when read: the record is there.
        let one = handle(&b.cfg, "GET", &format!("/api/proposals/{}", b.id), b"");
        assert_eq!(body_json(&one)["proposal"]["state"], "ready");
        let r = handle(
            &b.cfg,
            "POST",
            &format!("/api/proposals/{}/settle", b.id),
            b"",
        );
        assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
        assert_eq!(body_json(&r)["proposal"]["state"], "expired");
        nothing_was_built_or_sent(&b);
    }

    /// A second proposal of the demo vault whose row cannot be decoded: reading the vault's proposals
    /// fails, while reading the one held payment by its id still works.
    fn break_the_listing_of_the_vaults_proposals(db: &str) {
        let conn = rusqlite::Connection::open(db).unwrap();
        conn.execute(
            "INSERT INTO proposals (id, vault_id, kind, state, proposer, value_total)
             VALUES ('zz-bad', 'vault-slice', 'payment', 'bogus', 'x', 1)",
            [],
        )
        .unwrap();
    }

    /// A vault row that cannot be decoded (a quorum no vault has): listing the vaults fails.
    #[cfg(unix)]
    fn break_the_listing_of_the_vaults(db: &str) {
        let conn = rusqlite::Connection::open(db).unwrap();
        conn.execute(
            "INSERT INTO vaults (id, name, threshold, total, group_pubkey, orchard_address, ufvk)
             VALUES ('zz-bad-vault', 'zz', 9, 1, 'g', 'o', 'u')",
            [],
        )
        .unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_held_payment_past_the_expiry_stays_ready_when_the_proposals_cannot_be_listed() {
        let b = held_bridge("held-unlisted", 1_000, &[], 5_000_000);
        pass_the_expiry(&b.cfg, &b.id);
        break_the_listing_of_the_vaults_proposals(&b.cfg.db_path);
        let _ = handle(&b.cfg, "GET", "/api/vault", b"");
        assert_eq!(
            state_in_the_book(&b.cfg, &b.id),
            crate::proposal::ProposalState::Ready
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_held_payment_past_the_expiry_stays_ready_when_the_vaults_cannot_be_listed() {
        let b = held_bridge("held-vaults-unlisted", 1_000, &[], 5_000_000);
        pass_the_expiry(&b.cfg, &b.id);
        break_the_listing_of_the_vaults(&b.cfg.db_path);
        let _ = handle(&b.cfg, "GET", "/api/vault", b"");
        assert_eq!(
            state_in_the_book(&b.cfg, &b.id),
            crate::proposal::ProposalState::Ready
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_held_payment_past_the_expiry_stays_ready_when_the_overdue_vaults_cannot_be_read() {
        let b = held_bridge("held-overdue-unread", 1_000, &[], 5_000_000);
        pass_the_expiry(&b.cfg, &b.id);
        // A ready row past its expiry whose vault id is not text: asking which vaults hold an
        // overdue payment fails.
        let conn = rusqlite::Connection::open(&b.cfg.db_path).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = OFF").unwrap();
        conn.execute(
            "INSERT INTO proposals (id, vault_id, kind, state, proposer, value_total, expiry_unix)
             VALUES ('zz-blob', x'00ff', 'payment', 'ready', 'x', 1, 1)",
            [],
        )
        .unwrap();
        drop(conn);
        let _ = handle(&b.cfg, "GET", "/api/vault", b"");
        assert_eq!(
            state_in_the_book(&b.cfg, &b.id),
            crate::proposal::ProposalState::Ready
        );
    }

    /// A second vault whose proposals cannot be read, and in the demo vault two `ready` payments past
    /// their expiry: `b.id` with its send on record, the other (returned) with none.
    #[cfg(unix)]
    fn an_overdue_payment_beside_another_vault_that_cannot_be_read(
        name: &str,
    ) -> (HeldBridge, String) {
        let b = held_bridge(name, 1_000, &[], 5_000_000);
        pass_the_expiry(&b.cfg, &b.id);
        let other = ready_payroll(&b.cfg);
        pass_the_expiry(&b.cfg, &other);
        let conn = rusqlite::Connection::open(&b.cfg.db_path).unwrap();
        conn.execute(
            "INSERT INTO vaults (id, name, threshold, total, group_pubkey, orchard_address, ufvk)
             VALUES ('vault-other', 'other', 1, 1, 'g', 'o', 'u')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO proposals (id, vault_id, kind, state, proposer, value_total)
             VALUES ('zz-other', 'vault-other', 'payment', 'bogus', 'x', 1)",
            [],
        )
        .unwrap();
        drop(conn);
        (b, other)
    }

    #[cfg(unix)]
    #[test]
    fn the_expiry_reads_only_the_vaults_that_hold_an_overdue_payment() {
        let (b, other) = an_overdue_payment_beside_another_vault_that_cannot_be_read("sweep-scope");
        let _ = handle(&b.cfg, "GET", "/api/vault", b"");
        assert_eq!(
            state_in_the_book(&b.cfg, &other),
            crate::proposal::ProposalState::Expired
        );
        assert_eq!(
            state_in_the_book(&b.cfg, &b.id),
            crate::proposal::ProposalState::Ready
        );
    }

    #[cfg(unix)]
    #[test]
    fn the_expiry_does_not_read_the_votes_of_the_vaults_history() {
        let b = held_bridge("sweep-no-votes", 1_000, &[], 5_000_000);
        pass_the_expiry(&b.cfg, &b.id);
        let other = ready_payroll(&b.cfg);
        pass_the_expiry(&b.cfg, &other);
        // An old payment of the same vault whose vote cannot be decoded: reading the vault's full
        // book fails, reading which payments are held does not need it.
        let conn = rusqlite::Connection::open(&b.cfg.db_path).unwrap();
        conn.execute(
            "INSERT INTO proposals (id, vault_id, kind, state, proposer, value_total)
             VALUES ('zz-old', 'vault-slice', 'payment', 'sent', 'x', 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO proposal_votes (proposal_id, member_id, vote) VALUES ('zz-old', 'x', 'bogus')",
            [],
        )
        .unwrap();
        drop(conn);
        let _ = handle(&b.cfg, "GET", "/api/vault", b"");
        assert_eq!(
            state_in_the_book(&b.cfg, &other),
            crate::proposal::ProposalState::Expired
        );
        // The held one keeps its state.
        assert_eq!(
            state_in_the_book(&b.cfg, &b.id),
            crate::proposal::ProposalState::Ready
        );
    }

    #[cfg(unix)]
    #[test]
    fn send_on_a_dead_record_past_the_expiry_is_refused_on_the_bridge() {
        // The record is dead (its expiry height has passed), so the sweep keeps the payment
        // `ready` while the record is on file; the answer comes from the send itself.
        let b = held_bridge("send-dead-past", 1_000_000, &[], 100);
        pass_the_expiry(&b.cfg, &b.id);
        let r = handle(
            &b.cfg,
            "POST",
            &format!("/api/proposals/{}/send", b.id),
            br#"{"dry_run":false}"#,
        );
        assert_eq!(r.status, 409, "{}", String::from_utf8_lossy(&r.body));
        assert!(
            body_json(&r)["detail"]
                .as_str()
                .unwrap_or("")
                .contains("expired"),
            "{}",
            String::from_utf8_lossy(&r.body)
        );
        nothing_was_built_or_sent(&b);
    }

    #[cfg(unix)]
    #[test]
    fn a_settle_that_found_the_payment_mined_keeps_its_txid_when_the_vaults_proposals_cannot_be_listed(
    ) {
        let b = held_bridge("settle-mined-unlisted", 1_000, &[TX_A], 5_000_000);
        break_the_listing_of_the_vaults_proposals(&b.cfg.db_path);
        let r = handle(
            &b.cfg,
            "POST",
            &format!("/api/proposals/{}/settle", b.id),
            b"",
        );
        assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
        let j = body_json(&r);
        assert_eq!(j["txid"], TX_A);
        assert!(j.get("proposal").is_none(), "the proposal is left out: {j}");
        assert!(j.get("record_error").is_some(), "the key is always there");
        // The payment was recorded as sent all the same.
        let store = Store::open(&b.cfg.db_path).unwrap();
        assert_eq!(
            store.get_proposal(&b.id).unwrap().unwrap().state,
            crate::proposal::ProposalState::Sent
        );
        nothing_was_built_or_sent(&b);
    }

    /// After the proposal is marked sent its row cannot be decoded: the settle wrote it, and reading
    /// it back fails.
    fn break_the_proposal_once_it_is_sent(db: &str) {
        let conn = rusqlite::Connection::open(db).unwrap();
        conn.execute_batch(
            "CREATE TRIGGER break_after_sent AFTER UPDATE OF state ON proposals
             WHEN NEW.state = 'sent'
             BEGIN UPDATE proposals SET kind = 'bogus' WHERE id = NEW.id; END;",
        )
        .unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_settle_that_found_the_payment_mined_keeps_its_txid_when_the_proposal_cannot_be_read_back()
    {
        let b = held_bridge("settle-mined-reread", 1_000, &[TX_A], 5_000_000);
        break_the_proposal_once_it_is_sent(&b.cfg.db_path);
        let r = handle(
            &b.cfg,
            "POST",
            &format!("/api/proposals/{}/settle", b.id),
            b"",
        );
        assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
        let j = body_json(&r);
        assert_eq!(j["txid"], TX_A, "{j}");
        assert!(j.get("proposal").is_none(), "the proposal is left out: {j}");
        assert!(
            j.as_object().unwrap().contains_key("record_error"),
            "the key is always there: {j}"
        );
        assert!(
            j.get("reload").is_none(),
            "money moved, so the txid is the answer and there is nothing to reload: {j}"
        );
        nothing_was_built_or_sent(&b);
    }

    #[cfg(unix)]
    #[test]
    fn a_settle_that_archived_a_dead_send_and_cannot_read_the_proposal_back_says_to_reload() {
        let b = held_bridge("settle-dead-reread", 1_000_000, &[], 100);
        // The archived send leaves the proposal ready; its row cannot be decoded afterwards.
        let conn = rusqlite::Connection::open(&b.cfg.db_path).unwrap();
        conn.execute("UPDATE proposals SET kind = 'bogus' WHERE id = ?1", [&b.id])
            .unwrap();
        drop(conn);
        let r = handle(
            &b.cfg,
            "POST",
            &format!("/api/proposals/{}/settle", b.id),
            b"",
        );
        // The proposal cannot be read at the start either, so this is the earlier error: the answer
        // that matters is the one after the archive, reached through the one builder.
        assert_ne!(r.status, 200, "an unreadable proposal is not settled");
        let store = Store::open(&b.cfg.db_path).unwrap();
        let mut extra = serde_json::Map::new();
        extra.insert("by_epoch".into(), serde_json::json!(false));
        extra.insert("held_until".into(), serde_json::json!(0));
        let r = answer_with_proposal(&b.cfg, &store, &b.id, None, None, extra);
        assert_eq!(r.status, 200);
        let j = body_json(&r);
        assert!(j.get("proposal").is_none(), "{j}");
        assert_eq!(
            j["reload"], true,
            "the screen is told to read it again: {j}"
        );
        assert_eq!(
            j["by_epoch"], false,
            "what the settle found rides along: {j}"
        );
        assert!(j.as_object().unwrap().contains_key("held_until"), "{j}");
        // Pair: an answer that carries the proposal says nothing of the kind.
        let fine = held_bridge("settle-dead-read", 1_000_000, &[], 100);
        let store = Store::open(&fine.cfg.db_path).unwrap();
        let r = answer_with_proposal(
            &fine.cfg,
            &store,
            &fine.id,
            None,
            None,
            serde_json::Map::new(),
        );
        assert!(body_json(&r).get("reload").is_none());
    }

    /// The route, end to end: the wallet's own call breaks the proposal's row after the settle read
    /// it, so the settle archives the dead send and then cannot read the proposal back. The wallet
    /// stub signals and waits; a test thread breaks the row and lets the stub go on.
    #[cfg(unix)]
    #[test]
    fn a_settle_route_that_archived_a_dead_send_and_cannot_read_it_back_says_to_reload() {
        let b = held_bridge_with("settle-route-reload", 100, |log| {
            let dir = log.parent().unwrap().display().to_string();
            format!(
                "echo \"$*\" >> {log}; case \"$*\" in *balance*) touch {dir}/ping; i=0; while [ ! -f {dir}/pong ] && [ $i -lt 500 ]; do sleep 0.01; i=$((i+1)); done; echo '{{\"chain_tip_height\":1000000,\"orchard_spendable\":0,\"sapling_spendable\":0,\"total\":0,\"transparent_spendable\":0}}';; *list-tx*) echo '[]';; *) exit 0;; esac",
                log = log.display()
            )
        });
        let dir = b.wallet_log.parent().unwrap().to_path_buf();
        let db = b.cfg.db_path.clone();
        let breaker = std::thread::spawn(move || {
            for _ in 0..1000 {
                if dir.join("ping").exists() {
                    let c = rusqlite::Connection::open(&db).unwrap();
                    c.execute("UPDATE proposals SET kind = 'bogus'", [])
                        .unwrap();
                    drop(c);
                    std::fs::write(dir.join("pong"), b"").unwrap();
                    return true;
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            false
        });
        let r = handle(
            &b.cfg,
            "POST",
            &format!("/api/proposals/{}/settle", b.id),
            b"",
        );
        assert!(breaker.join().unwrap(), "the stub never asked");
        assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
        let j = body_json(&r);
        assert_eq!(j["reload"], true, "{j}");
        assert!(j.get("proposal").is_none(), "{j}");
        assert!(j["txid"].is_null(), "{j}");
        assert_eq!(j["by_epoch"], false, "{j}");
        assert!(j.as_object().unwrap().contains_key("held_until"), "{j}");
        nothing_was_built_or_sent(&b);
    }

    #[cfg(unix)]
    #[test]
    fn a_settle_that_moved_no_money_is_an_error_when_the_held_sends_cannot_be_read() {
        // Nothing held is not what a failed read means: an answer carrying the proposal would offer Send.
        let b = held_bridge("settle-dead-unread", 1_000_000, &[], 100);
        break_the_listing_of_the_vaults_proposals(&b.cfg.db_path);
        let r = handle(
            &b.cfg,
            "POST",
            &format!("/api/proposals/{}/settle", b.id),
            b"",
        );
        assert_eq!(r.status, 500, "{}", String::from_utf8_lossy(&r.body));
        assert!(body_json(&r).get("proposal").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn the_answer_of_a_send_keeps_the_txid_when_the_held_sends_cannot_be_read() {
        let b = held_bridge("answer-unread", 1_000, &[], 5_000_000);
        break_the_listing_of_the_vaults_proposals(&b.cfg.db_path);
        let store = Store::open(&b.cfg.db_path).unwrap();
        let r = answer_with_proposal(
            &b.cfg,
            &store,
            &b.id,
            Some(TX_A.into()),
            None,
            serde_json::Map::new(),
        );
        assert_eq!(r.status, 200);
        let j = body_json(&r);
        assert_eq!(j["txid"], TX_A);
        assert!(j.get("proposal").is_none(), "{j}");
        // Pair: the same call with a readable store carries the proposal, and Send is not offered.
        let fine = held_bridge("answer-read", 1_000, &[], 5_000_000);
        let store = Store::open(&fine.cfg.db_path).unwrap();
        let r = answer_with_proposal(
            &fine.cfg,
            &store,
            &fine.id,
            Some(TX_A.into()),
            None,
            serde_json::Map::new(),
        );
        assert_eq!(
            body_json(&r)["proposal"]["send_pending"]["txid"],
            TX_A,
            "{}",
            String::from_utf8_lossy(&r.body)
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_settle_that_archives_a_dead_send_says_whether_an_upgrade_ended_it_and_how_long_the_funds_are_held(
    ) {
        // The bridge builds with no expiry hold, so its settle never judges an attempt dead by an
        // upgrade: by_epoch is false here and the funds are free once the expiry is behind the tip.
        let b = held_bridge("settle-dead-fields", 1_000_000, &[], 100);
        let r = handle(
            &b.cfg,
            "POST",
            &format!("/api/proposals/{}/settle", b.id),
            b"",
        );
        assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
        let j = body_json(&r);
        assert_eq!(j["by_epoch"], false, "{j}");
        assert!(
            j.as_object().unwrap().contains_key("held_until"),
            "the key is there, null when the funds are free: {j}"
        );
        assert!(j["held_until"].is_null(), "{j}");
        // The fields ride the 200 through the one function that builds it, whatever their values.
        let store = Store::open(&b.cfg.db_path).unwrap();
        let mut extra = serde_json::Map::new();
        extra.insert("by_epoch".into(), serde_json::json!(true));
        extra.insert("held_until".into(), serde_json::json!(3_534_560));
        let r = answer_with_proposal(&b.cfg, &store, &b.id, None, None, extra);
        let j = body_json(&r);
        assert_eq!(j["by_epoch"], true);
        assert_eq!(j["held_until"], 3_534_560);
        // A settle that found nothing on record says nothing of the kind.
        let none = held_bridge("settle-no-fields", 1_000_000, &[], 100);
        std::fs::remove_file(record_file_of(&none)).unwrap();
        let j = body_json(&handle(
            &none.cfg,
            "POST",
            &format!("/api/proposals/{}/settle", none.id),
            b"",
        ));
        assert!(j.get("by_epoch").is_none(), "{j}");
    }

    #[cfg(unix)]
    #[test]
    fn a_settle_of_a_record_directory_that_cannot_be_listed_says_so_in_both_modes_and_changes_nothing(
    ) {
        use std::os::unix::fs::PermissionsExt;
        // SAFETY: geteuid has no preconditions and no side effects.
        if unsafe { libc::geteuid() } == 0 {
            eprintln!("SKIPPED: running as root, which reads a directory of mode 000");
            return;
        }
        // 0o000: nothing can be done in it. 0o300: it can be entered and written, not listed, so a
        // record is found by its path while the folder cannot be listed.
        for (mode, name) in [(0o000, "dir-settle-000"), (0o300, "dir-settle-300")] {
            // A dead send, which a settle that read the directory by path would archive.
            let b = held_bridge(name, 1_000_000, &[], 100);
            let file = record_file_of(&b);
            let at = file.parent().unwrap().to_path_buf();
            std::fs::set_permissions(&at, std::fs::Permissions::from_mode(mode)).unwrap();
            let r = handle(
                &b.cfg,
                "POST",
                &format!("/api/proposals/{}/settle", b.id),
                b"",
            );
            std::fs::set_permissions(&at, std::fs::Permissions::from_mode(0o700)).unwrap();
            assert_eq!(
                r.status,
                409,
                "mode {mode:o}: {}",
                String::from_utf8_lossy(&r.body)
            );
            assert_eq!(
                body_json(&r)["reason"],
                "directory_unreadable",
                "mode {mode:o}"
            );
            assert!(
                file.exists(),
                "mode {mode:o}: the record was left where it was"
            );
            assert!(!b.wallet_log.exists(), "mode {mode:o}: no wallet was asked");
            nothing_was_built_or_sent(&b);
        }
    }

    #[cfg(unix)]
    fn set_state_of(db: &str, id: &str, state: &str) {
        let conn = rusqlite::Connection::open(db).unwrap();
        conn.execute("UPDATE proposals SET state = ?1 WHERE id = ?2", [state, id])
            .unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn the_answer_for_a_directory_that_cannot_be_listed_carries_the_proposals_own_state() {
        use std::os::unix::fs::PermissionsExt;
        // SAFETY: geteuid has no preconditions and no side effects.
        if unsafe { libc::geteuid() } == 0 {
            eprintln!("SKIPPED: running as root, which reads a directory of mode 000");
            return;
        }
        let b = held_bridge("dir-state", 1_000_000, &[], 100);
        set_state_of(&b.cfg.db_path, &b.id, "awaiting");
        let at = record_file_of(&b).parent().unwrap().to_path_buf();
        std::fs::set_permissions(&at, std::fs::Permissions::from_mode(0o000)).unwrap();
        let r = handle(
            &b.cfg,
            "POST",
            &format!("/api/proposals/{}/settle", b.id),
            b"",
        );
        std::fs::set_permissions(&at, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(r.status, 409, "{}", String::from_utf8_lossy(&r.body));
        let j = body_json(&r);
        assert_eq!(j["reason"], "directory_unreadable", "{j}");
        assert_eq!(j["state"], "awaiting", "the state is the proposal's: {j}");
    }

    #[cfg(unix)]
    #[test]
    fn a_payment_that_left_is_not_held_back_by_a_record_directory_that_cannot_be_listed() {
        use std::os::unix::fs::PermissionsExt;
        // SAFETY: geteuid has no preconditions and no side effects.
        if unsafe { libc::geteuid() } == 0 {
            eprintln!("SKIPPED: running as root, which reads a directory of mode 000");
            return;
        }
        for (state, name) in [
            ("sent", "dir-left-sent"),
            ("confirmed", "dir-left-confirmed"),
        ] {
            let b = held_bridge(name, 1_000_000, &[], 100);
            set_state_of(&b.cfg.db_path, &b.id, state);
            let at = record_file_of(&b).parent().unwrap().to_path_buf();
            std::fs::set_permissions(&at, std::fs::Permissions::from_mode(0o000)).unwrap();
            let r = handle(
                &b.cfg,
                "POST",
                &format!("/api/proposals/{}/settle", b.id),
                b"",
            );
            std::fs::set_permissions(&at, std::fs::Permissions::from_mode(0o700)).unwrap();
            let j = body_json(&r);
            assert_ne!(
                j["reason"], "directory_unreadable",
                "{state}: the payment is already out, so the folder is not asked: {j}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_hold_with_no_known_expiry_says_no_height_rather_than_zero() {
        // An attempt with no expiry stays held for ever: there is no block to wait for.
        let b = held_bridge("still-no-height", 1_000, &[], 0);
        let r = handle(
            &b.cfg,
            "POST",
            &format!("/api/proposals/{}/settle", b.id),
            b"",
        );
        assert_eq!(r.status, 409, "{}", String::from_utf8_lossy(&r.body));
        let j = body_json(&r);
        assert_eq!(j["reason"], "still_possible", "{j}");
        assert!(!j.as_object().unwrap().contains_key("until_height"), "{j}");
        assert!(
            !j["detail"].as_str().unwrap().contains("height"),
            "no height is said when none is known: {j}"
        );
        // Pair: a real expiry names its block.
        let b = held_bridge("still-height", 1_000, &[], 5_000_000);
        let j = body_json(&handle(
            &b.cfg,
            "POST",
            &format!("/api/proposals/{}/settle", b.id),
            b"",
        ));
        assert_eq!(j["until_height"], 5_000_000, "{j}");
    }

    #[cfg(unix)]
    #[test]
    fn a_settle_syncs_the_wallet_the_send_was_made_from_before_it_reads_what_is_mined() {
        // The ceremony wallet and the wallet the balance reads are different directories. The stub
        // lists the transaction for a wallet only after THAT wallet was synced, so a settle that read
        // without syncing, or synced the other one, would find nothing and leave the payment held.
        let b = held_bridge_with("settle-reads-fresh", 5_000_000, |log| {
            format!(
                "echo \"$*\" >> {log}; case \"$4\" in sync) touch \"$3.synced\";; balance) echo '{{\"chain_tip_height\":1000,\"orchard_spendable\":0,\"sapling_spendable\":0,\"total\":0,\"transparent_spendable\":0}}';; list-tx) if [ -e \"$3.synced\" ]; then echo '[{{\"txid\":\"{TX_A}\",\"mined_height\":7}}]'; else echo '[]'; fi;; *) exit 0;; esac",
                log = log.display()
            )
        });
        let ceremony_wallet = b.cfg.ceremony.as_ref().unwrap().wallet_dir.clone();
        let other = format!("{ceremony_wallet}-view");
        assert_ne!(ceremony_wallet, other);
        // A real second wallet, the one the balance reads: its tool never lists the transaction and
        // records every call, so a settle that read it would find nothing and leave a trace.
        let other_log = b._dir.0.join("other-wallet.log");
        let other_tool = b._dir.0.join("devtool-other");
        crate::test_exec::write_script(
            &other_tool,
            &format!(
                "#!/bin/sh\necho \"$*\" >> {}\ncase \"$4\" in sync) touch \"$3.synced\";; balance) echo '{{\"chain_tip_height\":1000,\"orchard_spendable\":0,\"sapling_spendable\":0,\"total\":0,\"transparent_spendable\":0}}';; list-tx) echo '[]';; esac\n",
                other_log.display()
            ),
        );
        let mut cfg = cfg_with(b.cfg.db_path.clone(), None);
        cfg.ceremony = b.cfg.ceremony.clone();
        cfg.wallet = Some(Box::new(LiveWallet {
            devtool: other_tool,
            wallet_dir: other.clone(),
            server: "x".into(),
        }));
        // A sync stamped just now: a settle that let the window decide would skip the sync, and the
        // stub would list nothing.
        let stamp = send_records_dir(&b.cfg)
            .join(crate::helper::proposal_file_stem("vault-slice"))
            .join("last_sync");
        std::fs::create_dir_all(stamp.parent().unwrap()).unwrap();
        std::fs::write(&stamp, crate::helper::now_secs().to_string()).unwrap();
        let b = HeldBridge { cfg, ..b };
        let r = handle(
            &b.cfg,
            "POST",
            &format!("/api/proposals/{}/settle", b.id),
            b"",
        );
        assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
        let j = body_json(&r);
        assert_eq!(j["proposal"]["state"], "sent", "{j}");
        assert_eq!(j["txid"], TX_A);
        assert!(
            std::path::Path::new(&format!("{ceremony_wallet}.synced")).exists(),
            "the wallet the send was made from was synced"
        );
        assert!(
            !std::path::Path::new(&format!("{other}.synced")).exists(),
            "no other wallet was"
        );
        assert!(!other_log.exists(), "the other wallet was never asked");
        nothing_was_built_or_sent(&b);
    }

    #[cfg(unix)]
    #[test]
    fn settling_a_dead_send_archives_it_and_lets_a_new_send_through() {
        let b = held_bridge("settle-dead", 1_000_000, &[], 100);
        let r = handle(
            &b.cfg,
            "POST",
            &format!("/api/proposals/{}/settle", b.id),
            b"",
        );
        assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
        let j = body_json(&r);
        assert_eq!(j["proposal"]["state"], "ready");
        assert!(j["proposal"].get("send_pending").is_none(), "{j}");
        nothing_was_built_or_sent(&b);
        // Nothing is held now: the next Send is not turned back at the settle step.
        let send = handle(
            &b.cfg,
            "POST",
            &format!("/api/proposals/{}/send", b.id),
            br#"{"dry_run":false}"#,
        );
        assert_ne!(
            body_json(&send)["error"],
            crate::send_record::UNSETTLED_TEXT,
            "{}",
            String::from_utf8_lossy(&send.body)
        );
        assert!(
            b.sent_marker.exists(),
            "the new send reached the engine's send"
        );
    }

    #[cfg(unix)]
    #[test]
    fn settling_with_no_record_or_no_ceremony_or_a_foreign_vault() {
        let b = held_bridge("settle-edges", 1_000, &[], 5_000_000);
        // No ceremony wired: 501, as for a send.
        let mut bare = cfg_with(b.cfg.db_path.clone(), None);
        bare.ceremony = None;
        let r = handle(
            &bare,
            "POST",
            &format!("/api/proposals/{}/settle", b.id),
            b"",
        );
        assert_eq!(r.status, 501);
        // An id that does not exist.
        let r = handle(&b.cfg, "POST", "/api/proposals/nope/settle", b"");
        assert_eq!(r.status, 404);
        // A proposal with no record on file: nothing to settle, nothing changes.
        let other = ready_payroll(&b.cfg);
        let r = handle(
            &b.cfg,
            "POST",
            &format!("/api/proposals/{other}/settle"),
            b"",
        );
        assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
        assert_eq!(body_json(&r)["proposal"]["state"], "ready");
    }

    #[cfg(unix)]
    #[test]
    fn the_settle_route_is_behind_the_same_session_and_csrf_gate_as_send() {
        let b = held_bridge("settle-gate", 1_000, &[TX_A], 5_000_000);
        let path = format!("/api/proposals/{}/settle", b.id);
        let host = Some("127.0.0.1:4762");
        let none = handle_secured(&b.cfg, "tok", "POST", &path, b"", host, None, None);
        assert_eq!(none.status, 403);
        assert_eq!(body_json(&none)["error"], "missing_or_bad_token");
        let bad = handle_secured(&b.cfg, "tok", "POST", &path, b"", host, None, Some("wrong"));
        assert_eq!(bad.status, 403);
        let still = handle(&b.cfg, "GET", &format!("/api/proposals/{}", b.id), b"");
        assert_eq!(
            body_json(&still)["proposal"]["state"],
            "ready",
            "refused, so unsettled"
        );
        let ok = handle_secured(&b.cfg, "tok", "POST", &path, b"", host, None, Some("tok"));
        assert_eq!(ok.status, 200, "{}", String::from_utf8_lossy(&ok.body));
    }

    #[test]
    fn a_send_on_a_superseded_proposal_is_refused_on_the_bridge() {
        let db = tmp_db();
        let mut store = Store::open(&db).unwrap();
        seed_demo(&mut store).unwrap();
        drop(store);
        let mut cfg = cfg_with(db.clone(), None);
        let dir = std::env::temp_dir().join(format!("konclave-superseded-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let _guard = SendDir(dir.clone());
        let (sc, log, listener) = scripted_ceremony(&dir, "exit 1", "exit 1");
        cfg.ceremony = Some(sc);
        let id = ready_payroll(&cfg);
        let mut store = Store::open(&db).unwrap();
        let mut rec = store.get_proposal(&id).unwrap().unwrap();
        rec.state = crate::proposal::ProposalState::Superseded;
        store.update_proposal(&rec).unwrap();
        drop(store);
        let r = handle(
            &cfg,
            "POST",
            &format!("/api/proposals/{id}/send"),
            br#"{"dry_run":false}"#,
        );
        assert_eq!(r.status, 409, "{}", String::from_utf8_lossy(&r.body));
        assert_eq!(body_json(&r)["error"], "not ready");
        let builds = std::fs::read_to_string(&log)
            .unwrap_or_default()
            .lines()
            .filter(|l| l.starts_with("build-payroll"))
            .count();
        assert_eq!(builds, 0);
        drop(listener);
    }

    #[test]
    fn the_dto_reads_no_directory_and_the_record_is_mapped_in_one_place() {
        let src = include_str!("server.rs");
        let prod = &src[..src.find("#[cfg(test)]\nmod tests").unwrap()];
        let start = prod.find("fn with_store(").unwrap();
        let end = start + prod[start..].find("\n    }\n").unwrap();
        let body = &prod[start..end];
        for needle in ["read_dir", "held_", "send_records_dir", "pending_for("] {
            assert!(!body.contains(needle), "with_store must not call {needle}");
        }
        // One mapping from a record to a payment: the screen's and the reconcile pass's.
        for needle in ["Held::", "held_in_with", "Attempt {", ".proposal_id"] {
            assert!(
                !prod.contains(needle),
                "the bridge maps a held record only through send_record::held_by_proposal ({needle})"
            );
        }
    }
}
