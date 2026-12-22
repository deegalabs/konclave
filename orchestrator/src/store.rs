//! Local per-device state (spec LOGICA_E_REGRAS §0): the vaults this device knows and
//! the proposals in flight. On-chain is always the final truth about funds; this store
//! is a cache + the record of "who proposed / who approved" that the chain can't hold.
//!
//! Backed by bundled SQLite (no system dependency). Shares are NEVER stored here - they
//! live sealed via [`crate::secrets`] and in `frost-client`'s config; this store keeps
//! only public material and local bookkeeping.

use rusqlite::{params, Connection};

use crate::money::Zatoshis;
use crate::proposal::{ProposalState, Quorum};

#[derive(Debug)]
pub enum StoreError {
    Db(rusqlite::Error),
    /// A persisted value could not be mapped back to a domain type.
    Decode(String),
    /// Reconciliation arithmetic failed (e.g. reservation totals overflowed `MAX_MONEY`).
    Reconcile(String),
    /// A create found a record with the same id already stored; nothing was written.
    Exists(String),
    /// An update named a record that is not stored (for that vault); nothing was written.
    NotFound(String),
}

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StoreError::Db(e) => write!(f, "database error: {e}"),
            StoreError::Decode(e) => write!(f, "could not decode stored value: {e}"),
            StoreError::Reconcile(e) => write!(f, "reconciliation failed: {e}"),
            StoreError::Exists(id) => write!(f, "a record with id {id} already exists"),
            StoreError::NotFound(id) => write!(f, "no stored record with id {id}"),
        }
    }
}
impl std::error::Error for StoreError {}
/// A primary-key clash on a plain `INSERT` is [`StoreError::Exists`]; anything else stays a
/// database error.
fn exists_or(e: rusqlite::Error, id: &str) -> StoreError {
    match &e {
        rusqlite::Error::SqliteFailure(f, _)
            if f.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_PRIMARYKEY =>
        {
            StoreError::Exists(id.to_string())
        }
        _ => StoreError::Db(e),
    }
}

impl From<rusqlite::Error> for StoreError {
    fn from(e: rusqlite::Error) -> Self {
        StoreError::Db(e)
    }
}

/// Whether a proposal is a single payment or a payroll (N outputs).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProposalKind {
    Payment,
    Payroll,
}

/// A saved payee (spec: beneficiary as an entity). Public material - an address book
/// so the treasurer picks a name instead of pasting an address.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Beneficiary {
    pub id: String,
    pub vault_id: String,
    pub name: String,
    pub address: String,
    pub memo: String,
}

/// A vault member = a quorum participant, identified by their FROST comm public key
/// (public material). Names are for the humans; the pubkey ties them to a signing share.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Member {
    pub name: String,
    pub pubkey: String,
}

/// A vault known to this device (public material only).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultRecord {
    pub id: String,
    pub name: String,
    pub quorum: Quorum,
    pub group_pubkey: String,
    pub orchard_address: String,
    pub ufvk: String,
    pub server_url: Option<String>,
}

/// A proposal as persisted (state + votes + optional broadcast txid).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProposalRecord {
    pub id: String,
    pub vault_id: String,
    pub kind: ProposalKind,
    pub state: ProposalState,
    pub proposer: String,
    pub value_total: Zatoshis,
    pub memo: Option<String>,
    /// Destination address (single payment). Payroll keeps destinations in its lines.
    pub to_address: Option<String>,
    pub expiry_unix: Option<i64>,
    pub txid: Option<String>,
    /// Unix seconds when the proposal was created. `None` for legacy rows predating
    /// the column. This is the real timestamp the ledger/history render (spec §2.4).
    pub created_at: Option<i64>,
    pub approvals: Vec<String>,
    pub refusals: Vec<String>,
}

/// A vault passphrase lock at rest: the KDF `(salt, verifier)` pair.
pub type VaultLock = (Vec<u8>, Vec<u8>);

pub struct Store {
    conn: Connection,
}

/// Set the SQLCipher key on a fresh connection as the raw 32-byte key (hex blob literal),
/// before any other statement. Deterministic: the same key reopens the same DB.
fn apply_key(conn: &Connection, key: &[u8; 32]) -> Result<(), StoreError> {
    let hex: String = key.iter().map(|b| format!("{b:02x}")).collect();
    conn.pragma_update(None, "key", format!("x'{hex}'"))?;
    Ok(())
}

impl Store {
    pub fn open(path: &str) -> Result<Store, StoreError> {
        let conn = Connection::open(path)?;
        Self::from_conn(conn)
    }

    /// Open (or create) an **encrypted** DB with SQLCipher (audit L2): the file on disk is
    /// AES-encrypted under `key` (a 32-byte key from the OS keychain via C2), so vault
    /// metadata and the UFVK never sit in cleartext at rest. `key` must be set before any
    /// other statement; a wrong key fails the first read, not silently.
    pub fn open_keyed(path: &str, key: &[u8; 32]) -> Result<Store, StoreError> {
        let conn = Connection::open(path)?;
        apply_key(&conn, key)?;
        Self::from_conn(conn)
    }

    pub fn open_in_memory() -> Result<Store, StoreError> {
        Self::from_conn(Connection::open_in_memory()?)
    }

    fn from_conn(conn: Connection) -> Result<Store, StoreError> {
        conn.execute_batch(
            r#"
            PRAGMA foreign_keys = ON;
            CREATE TABLE IF NOT EXISTS vaults (
                id              TEXT PRIMARY KEY,
                name            TEXT NOT NULL,
                threshold       INTEGER NOT NULL,
                total           INTEGER NOT NULL,
                group_pubkey    TEXT NOT NULL,
                orchard_address TEXT NOT NULL,
                ufvk            TEXT NOT NULL,
                server_url      TEXT
            );
            CREATE TABLE IF NOT EXISTS proposals (
                id           TEXT PRIMARY KEY,
                vault_id     TEXT NOT NULL REFERENCES vaults(id),
                kind         TEXT NOT NULL,
                state        TEXT NOT NULL,
                proposer     TEXT NOT NULL,
                value_total  INTEGER NOT NULL,
                memo         TEXT,
                to_address   TEXT,
                expiry_unix  INTEGER,
                txid         TEXT,
                created_at   INTEGER
            );
            CREATE TABLE IF NOT EXISTS proposal_votes (
                proposal_id  TEXT NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
                member_id    TEXT NOT NULL,
                vote         TEXT NOT NULL,
                PRIMARY KEY (proposal_id, member_id)
            );
            CREATE TABLE IF NOT EXISTS beneficiaries (
                id        TEXT PRIMARY KEY,
                vault_id  TEXT NOT NULL,
                name      TEXT NOT NULL,
                address   TEXT NOT NULL,
                memo      TEXT NOT NULL DEFAULT ''
            );
            CREATE TABLE IF NOT EXISTS vault_members (
                vault_id  TEXT NOT NULL REFERENCES vaults(id),
                idx       INTEGER NOT NULL,
                name      TEXT NOT NULL,
                pubkey    TEXT NOT NULL,
                PRIMARY KEY (vault_id, idx)
            );
            CREATE TABLE IF NOT EXISTS payroll_lines (
                proposal_id  TEXT NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
                idx          INTEGER NOT NULL,
                label        TEXT,
                address      TEXT NOT NULL,
                value        INTEGER NOT NULL,
                memo         TEXT NOT NULL,
                PRIMARY KEY (proposal_id, idx)
            );
            CREATE TABLE IF NOT EXISTS vault_locks (
                vault_id  TEXT PRIMARY KEY REFERENCES vaults(id),
                salt      BLOB NOT NULL,
                verifier  BLOB NOT NULL
            );
            "#,
        )?;
        // Migration for DBs created before `to_address` existed. Succeeds once; the
        // "duplicate column" error on later opens is expected and ignored.
        let _ = conn.execute("ALTER TABLE proposals ADD COLUMN to_address TEXT", []);
        // Migration for DBs created before `created_at` existed; ignored on later opens.
        let _ = conn.execute("ALTER TABLE proposals ADD COLUMN created_at INTEGER", []);
        Ok(Store { conn })
    }

    // ---- vault passphrase lock (salt + verifier) ----

    /// Store (or replace) a vault's passphrase lock: the KDF salt and the sealed
    /// verifier used to check the word on unlock.
    pub fn set_vault_lock(
        &self,
        vault_id: &str,
        salt: &[u8],
        verifier: &[u8],
    ) -> Result<(), StoreError> {
        self.conn.execute(
            "INSERT INTO vault_locks (vault_id, salt, verifier) VALUES (?1, ?2, ?3)
             ON CONFLICT(vault_id) DO UPDATE SET salt=excluded.salt, verifier=excluded.verifier",
            params![vault_id, salt, verifier],
        )?;
        Ok(())
    }

    /// A vault's `(salt, verifier)`, or `None` when the vault has no passphrase.
    pub fn get_vault_lock(&self, vault_id: &str) -> Result<Option<VaultLock>, StoreError> {
        let mut stmt = self
            .conn
            .prepare("SELECT salt, verifier FROM vault_locks WHERE vault_id = ?1")?;
        let mut rows = stmt.query(params![vault_id])?;
        match rows.next()? {
            Some(row) => Ok(Some((row.get(0)?, row.get(1)?))),
            None => Ok(None),
        }
    }

    /// Whether a vault is passphrase-protected.
    pub fn vault_has_lock(&self, vault_id: &str) -> Result<bool, StoreError> {
        Ok(self.get_vault_lock(vault_id)?.is_some())
    }

    // ---- vaults ----

    pub fn save_vault(&self, v: &VaultRecord) -> Result<(), StoreError> {
        self.conn.execute(
            "INSERT INTO vaults (id, name, threshold, total, group_pubkey, orchard_address, ufvk, server_url)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(id) DO UPDATE SET
               name=excluded.name, threshold=excluded.threshold, total=excluded.total,
               group_pubkey=excluded.group_pubkey, orchard_address=excluded.orchard_address,
               ufvk=excluded.ufvk, server_url=excluded.server_url",
            params![
                v.id, v.name, v.quorum.threshold, v.quorum.total, v.group_pubkey,
                v.orchard_address, v.ufvk, v.server_url
            ],
        )?;
        Ok(())
    }

    /// Delete a vault and everything scoped to it on THIS device: its proposals
    /// (votes + payroll lines cascade), beneficiaries, members and passphrase lock.
    /// Local only - this cannot touch the chain or other members' devices.
    pub fn delete_vault(&mut self, vault_id: &str) -> Result<(), StoreError> {
        let tx = self.conn.transaction()?;
        // proposal_votes and payroll_lines cascade from proposals (ON DELETE CASCADE).
        tx.execute(
            "DELETE FROM proposals WHERE vault_id = ?1",
            params![vault_id],
        )?;
        tx.execute(
            "DELETE FROM beneficiaries WHERE vault_id = ?1",
            params![vault_id],
        )?;
        tx.execute(
            "DELETE FROM vault_members WHERE vault_id = ?1",
            params![vault_id],
        )?;
        tx.execute(
            "DELETE FROM vault_locks WHERE vault_id = ?1",
            params![vault_id],
        )?;
        tx.execute("DELETE FROM vaults WHERE id = ?1", params![vault_id])?;
        tx.commit()?;
        Ok(())
    }

    pub fn get_vault(&self, id: &str) -> Result<Option<VaultRecord>, StoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, name, threshold, total, group_pubkey, orchard_address, ufvk, server_url
             FROM vaults WHERE id = ?1",
        )?;
        let mut rows = stmt.query_map(params![id], row_to_vault)?;
        match rows.next() {
            Some(r) => Ok(Some(r??)),
            None => Ok(None),
        }
    }

    pub fn list_vaults(&self) -> Result<Vec<VaultRecord>, StoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, name, threshold, total, group_pubkey, orchard_address, ufvk, server_url
             FROM vaults ORDER BY name",
        )?;
        let rows = stmt.query_map([], row_to_vault)?;
        rows.map(|r| r?).collect()
    }

    // ---- proposals ----

    /// Store a NEW proposal and its votes. Refuses, writing nothing, if a proposal with the same id
    /// is already stored: a create must never replace a record (#1044).
    pub fn insert_proposal(&mut self, p: &ProposalRecord) -> Result<(), StoreError> {
        self.write_proposal(p, true)
    }

    /// Change a stored proposal of the same vault and replace its votes atomically. Refuses,
    /// writing nothing, if no proposal with this id is stored for `p.vault_id`: an update can
    /// never create a record, and a new one goes through [`Self::insert_proposal`] (#1044).
    pub fn update_proposal(&mut self, p: &ProposalRecord) -> Result<(), StoreError> {
        self.write_proposal(p, false)
    }

    fn write_proposal(&mut self, p: &ProposalRecord, create: bool) -> Result<(), StoreError> {
        let tx = self.conn.transaction()?;
        if create {
            tx.execute(
                "INSERT INTO proposals (id, vault_id, kind, state, proposer, value_total, memo, to_address, expiry_unix, txid, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                params![
                    p.id,
                    p.vault_id,
                    kind_str(p.kind),
                    state_str(p.state),
                    p.proposer,
                    p.value_total.as_u64() as i64,
                    p.memo,
                    p.to_address,
                    p.expiry_unix,
                    p.txid,
                    p.created_at
                ],
            )
            .map_err(|e| exists_or(e, &p.id))?;
        } else {
            let changed = tx.execute(
                "UPDATE proposals SET state = ?3, value_total = ?4, memo = ?5, to_address = ?6,
                   expiry_unix = ?7, txid = ?8
                 WHERE id = ?1 AND vault_id = ?2",
                params![
                    p.id,
                    p.vault_id,
                    state_str(p.state),
                    p.value_total.as_u64() as i64,
                    p.memo,
                    p.to_address,
                    p.expiry_unix,
                    p.txid
                ],
            )?;
            if changed == 0 {
                return Err(StoreError::NotFound(p.id.clone()));
            }
        }
        tx.execute(
            "DELETE FROM proposal_votes WHERE proposal_id = ?1",
            params![p.id],
        )?;
        for m in &p.approvals {
            tx.execute(
                "INSERT OR REPLACE INTO proposal_votes (proposal_id, member_id, vote) VALUES (?1, ?2, 'approve')",
                params![p.id, m],
            )?;
        }
        for m in &p.refusals {
            tx.execute(
                "INSERT OR REPLACE INTO proposal_votes (proposal_id, member_id, vote) VALUES (?1, ?2, 'refuse')",
                params![p.id, m],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn get_proposal(&self, id: &str) -> Result<Option<ProposalRecord>, StoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, vault_id, kind, state, proposer, value_total, memo, expiry_unix, txid, to_address, created_at
             FROM proposals WHERE id = ?1",
        )?;
        let mut rows = stmt.query_map(params![id], row_to_proposal_head)?;
        let head = match rows.next() {
            Some(r) => r??,
            None => return Ok(None),
        };
        Ok(Some(self.attach_votes(head)?))
    }

    /// Open proposals (awaiting/ready/sent) for a vault - the "pending" list (spec §6.7).
    pub fn list_open_proposals(&self, vault_id: &str) -> Result<Vec<ProposalRecord>, StoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, vault_id, kind, state, proposer, value_total, memo, expiry_unix, txid, to_address, created_at
             FROM proposals
             WHERE vault_id = ?1 AND state IN ('awaiting','ready','sent')",
        )?;
        let heads: Vec<ProposalRecord> = stmt
            .query_map(params![vault_id], row_to_proposal_head)?
            .map(|r| r?)
            .collect::<Result<_, StoreError>>()?;
        heads.into_iter().map(|h| self.attach_votes(h)).collect()
    }

    /// Save a NEW beneficiary. Refuses, writing nothing, if one with the same id is stored (#1044).
    pub fn insert_beneficiary(&self, b: &Beneficiary) -> Result<(), StoreError> {
        self.conn
            .execute(
                "INSERT INTO beneficiaries (id, vault_id, name, address, memo) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![b.id, b.vault_id, b.name, b.address, b.memo],
            )
            .map_err(|e| exists_or(e, &b.id))?;
        Ok(())
    }

    /// The saved beneficiaries for a vault, by name.
    pub fn list_beneficiaries(&self, vault_id: &str) -> Result<Vec<Beneficiary>, StoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, vault_id, name, address, memo FROM beneficiaries WHERE vault_id = ?1 ORDER BY name",
        )?;
        let rows = stmt.query_map(params![vault_id], |r| {
            Ok(Beneficiary {
                id: r.get(0)?,
                vault_id: r.get(1)?,
                name: r.get(2)?,
                address: r.get(3)?,
                memo: r.get(4)?,
            })
        })?;
        rows.map(|r| r.map_err(StoreError::from)).collect()
    }

    /// Remove a saved beneficiary. Returns whether a row was deleted.
    pub fn delete_beneficiary(&self, id: &str) -> Result<bool, StoreError> {
        let n = self
            .conn
            .execute("DELETE FROM beneficiaries WHERE id = ?1", params![id])?;
        Ok(n > 0)
    }

    /// Replace a vault's member list (public material: names + comm pubkeys).
    pub fn save_vault_members(
        &mut self,
        vault_id: &str,
        members: &[Member],
    ) -> Result<(), StoreError> {
        let tx = self.conn.transaction()?;
        tx.execute(
            "DELETE FROM vault_members WHERE vault_id = ?1",
            params![vault_id],
        )?;
        for (i, m) in members.iter().enumerate() {
            tx.execute(
                "INSERT INTO vault_members (vault_id, idx, name, pubkey) VALUES (?1, ?2, ?3, ?4)",
                params![vault_id, i as i64, m.name, m.pubkey],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// A vault's members, in order.
    pub fn get_vault_members(&self, vault_id: &str) -> Result<Vec<Member>, StoreError> {
        let mut stmt = self
            .conn
            .prepare("SELECT name, pubkey FROM vault_members WHERE vault_id = ?1 ORDER BY idx")?;
        let rows = stmt.query_map(params![vault_id], |r| {
            Ok(Member {
                name: r.get(0)?,
                pubkey: r.get(1)?,
            })
        })?;
        rows.map(|r| r.map_err(StoreError::from)).collect()
    }

    /// Replace a payroll proposal's output lines (one row per beneficiary).
    pub fn save_payroll_lines(
        &mut self,
        proposal_id: &str,
        lines: &[crate::payroll::PayrollLine],
    ) -> Result<(), StoreError> {
        let tx = self.conn.transaction()?;
        tx.execute(
            "DELETE FROM payroll_lines WHERE proposal_id = ?1",
            params![proposal_id],
        )?;
        for (i, l) in lines.iter().enumerate() {
            tx.execute(
                "INSERT INTO payroll_lines (proposal_id, idx, label, address, value, memo)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    proposal_id,
                    i as i64,
                    l.label,
                    l.address,
                    l.value.as_u64() as i64,
                    l.memo
                ],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// The output lines of a payroll proposal (empty for a single payment).
    pub fn get_payroll_lines(
        &self,
        proposal_id: &str,
    ) -> Result<Vec<crate::payroll::PayrollLine>, StoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT label, address, value, memo FROM payroll_lines WHERE proposal_id = ?1 ORDER BY idx",
        )?;
        let rows = stmt.query_map(params![proposal_id], |r| {
            Ok((
                r.get::<_, Option<String>>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, String>(3)?,
            ))
        })?;
        let mut out = Vec::new();
        for row in rows {
            let (label, address, value, memo) = row?;
            let value =
                Zatoshis::from_u64(value as u64).map_err(|e| StoreError::Decode(e.to_string()))?;
            out.push(crate::payroll::PayrollLine {
                label,
                address,
                value,
                memo,
            });
        }
        Ok(out)
    }

    /// Mark every open proposal whose expiry has passed as `expired` (spec §6.3).
    /// Called on read paths so time-based expiry is enforced without a background job.
    /// Returns how many were expired.
    ///
    /// `held` is the set of exact proposal ids whose send is on record and not settled. A `ready`
    /// proposal in it keeps its state and its reservation until the network has been checked.
    /// `None` means that set could not be read: then only `awaiting` proposals are expired.
    pub fn expire_due(
        &self,
        now_unix: i64,
        held: Option<&std::collections::HashSet<String>>,
    ) -> Result<usize, StoreError> {
        let awaiting = self.conn.execute(
            "UPDATE proposals SET state = 'expired'
             WHERE state = 'awaiting' AND expiry_unix IS NOT NULL AND expiry_unix < ?1",
            params![now_unix],
        )?;
        // Without the held set no `ready` proposal is touched: a payment whose send may have left
        // must not lose its reservation.
        let Some(held) = held else {
            return Ok(awaiting);
        };
        let mut stmt = self.conn.prepare(&format!(
            "SELECT id FROM proposals WHERE {READY_PAST_EXPIRY}"
        ))?;
        let due: Vec<String> = stmt
            .query_map(params![now_unix], |r| r.get::<_, String>(0))?
            .collect::<Result<_, _>>()?;
        let mut ready = 0;
        for id in due.iter().filter(|id| !held.contains(*id)) {
            ready += self.conn.execute(
                "UPDATE proposals SET state = 'expired' WHERE id = ?1 AND state = 'ready'",
                params![id],
            )?;
        }
        Ok(awaiting + ready)
    }

    /// The vaults that hold a `ready` proposal whose expiry has passed (strictly before `now_unix`),
    /// so a caller reads the send records only when one could be expired.
    pub fn vaults_with_ready_past_expiry(&self, now_unix: i64) -> Result<Vec<String>, StoreError> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT DISTINCT vault_id FROM proposals WHERE {READY_PAST_EXPIRY}"
        ))?;
        let ids = stmt
            .query_map(params![now_unix], |r| r.get::<_, String>(0))?
            .collect::<Result<_, _>>()?;
        Ok(ids)
    }

    /// Every proposal for a vault, newest first - the full ledger (spec §6.7), including
    /// terminal states (sent/confirmed/rejected/expired) for the accounting export.
    pub fn list_all_proposals(&self, vault_id: &str) -> Result<Vec<ProposalRecord>, StoreError> {
        self.list_proposal_heads(vault_id)?
            .into_iter()
            .map(|h| self.attach_votes(h))
            .collect()
    }

    /// [`Self::list_all_proposals`] without the votes (`approvals` and `refusals` are left empty), in
    /// one query: for a reader that needs only each proposal's id and state.
    pub fn list_proposal_heads(&self, vault_id: &str) -> Result<Vec<ProposalRecord>, StoreError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, vault_id, kind, state, proposer, value_total, memo, expiry_unix, txid, to_address, created_at
             FROM proposals WHERE vault_id = ?1 ORDER BY created_at DESC, id DESC",
        )?;
        let heads = stmt
            .query_map(params![vault_id], row_to_proposal_head)?
            .map(|r| r?)
            .collect::<Result<_, StoreError>>()?;
        Ok(heads)
    }

    /// Reconcile this vault's cached proposals against an authoritative on-chain snapshot and
    /// **apply** the result (multi-device reconciliation, §8 - on-chain wins):
    ///   - a locally-`Sent` proposal whose txid the chain confirmed → `Confirmed`;
    ///   - a live (`Awaiting`/`Ready`) reservation the freshly-synced spendable can no longer fund
    ///     (another device already spent those notes) → `Superseded`.
    ///
    /// `held` is the set of exact proposal ids whose send is on record and not settled: the engine
    /// leaves them out of the funding walk. An id, not a file stem: `p1` and `p_1` share a stem.
    ///
    /// The `snapshot` must come from a **fresh wallet sync** (I/O the caller owns); this method
    /// never touches the network. The pure decision lives in [`crate::reconcile`]; here we map the
    /// stored records into it and persist only what changed. Returns the report so the caller can
    /// surface each divergence to the user.
    pub fn reconcile_proposals(
        &mut self,
        vault_id: &str,
        snapshot: &crate::reconcile::ChainSnapshot,
        held: &std::collections::HashSet<String>,
    ) -> Result<crate::reconcile::ReconcileReport, StoreError> {
        let all = self.list_all_proposals(vault_id)?;
        let locals: Vec<crate::reconcile::LocalProposal> = all
            .iter()
            .map(|r| crate::reconcile::LocalProposal {
                id: r.id.clone(),
                state: r.state,
                reserved: r.value_total,
                txid: r.txid.clone(),
                created_at: r.created_at.unwrap_or(0),
                held: held.contains(&r.id),
            })
            .collect();

        let report = crate::reconcile::reconcile(snapshot, &locals)
            .map_err(|e| StoreError::Reconcile(e.to_string()))?;

        for d in &report.decisions {
            let new_state = match &d.outcome {
                crate::reconcile::Outcome::Confirm => ProposalState::Confirmed,
                crate::reconcile::Outcome::Invalidate { .. } => ProposalState::Superseded,
                crate::reconcile::Outcome::Unchanged => continue,
            };
            if let Some(mut rec) = self.get_proposal(&d.id)? {
                rec.state = new_state;
                self.update_proposal(&rec)?;
            }
        }
        Ok(report)
    }

    fn attach_votes(&self, mut p: ProposalRecord) -> Result<ProposalRecord, StoreError> {
        let mut stmt = self
            .conn
            .prepare("SELECT member_id, vote FROM proposal_votes WHERE proposal_id = ?1")?;
        let rows = stmt.query_map(params![p.id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (member, vote) = row?;
            match vote.as_str() {
                "approve" => p.approvals.push(member),
                "refuse" => p.refusals.push(member),
                other => return Err(StoreError::Decode(format!("unknown vote '{other}'"))),
            }
        }
        p.approvals.sort();
        p.refusals.sort();
        Ok(p)
    }
}

// ---- row mappers & enum <-> text ----

/// The one rule for a `ready` proposal past its expiry (`?1` is now, in unix seconds; strictly
/// before). Both the expiry and the read that decides whether the send records are needed use it,
/// so they cannot disagree.
const READY_PAST_EXPIRY: &str = "state = 'ready' AND expiry_unix IS NOT NULL AND expiry_unix < ?1";

fn row_to_vault(r: &rusqlite::Row) -> rusqlite::Result<Result<VaultRecord, StoreError>> {
    let threshold: i64 = r.get(2)?;
    let total: i64 = r.get(3)?;
    let quorum = match Quorum::new(threshold as u16, total as u16) {
        Ok(q) => q,
        Err(e) => return Ok(Err(StoreError::Decode(e.to_string()))),
    };
    Ok(Ok(VaultRecord {
        id: r.get(0)?,
        name: r.get(1)?,
        quorum,
        group_pubkey: r.get(4)?,
        orchard_address: r.get(5)?,
        ufvk: r.get(6)?,
        server_url: r.get(7)?,
    }))
}

fn row_to_proposal_head(r: &rusqlite::Row) -> rusqlite::Result<Result<ProposalRecord, StoreError>> {
    let kind = match kind_from(&r.get::<_, String>(2)?) {
        Ok(k) => k,
        Err(e) => return Ok(Err(e)),
    };
    let state = match state_from(&r.get::<_, String>(3)?) {
        Ok(s) => s,
        Err(e) => return Ok(Err(e)),
    };
    let value_raw: i64 = r.get(5)?;
    let value_total = match Zatoshis::from_u64(value_raw as u64) {
        Ok(v) => v,
        Err(e) => return Ok(Err(StoreError::Decode(e.to_string()))),
    };
    Ok(Ok(ProposalRecord {
        id: r.get(0)?,
        vault_id: r.get(1)?,
        kind,
        state,
        proposer: r.get(4)?,
        value_total,
        memo: r.get(6)?,
        expiry_unix: r.get(7)?,
        txid: r.get(8)?,
        to_address: r.get(9)?,
        created_at: r.get(10)?,
        approvals: Vec::new(),
        refusals: Vec::new(),
    }))
}

fn kind_str(k: ProposalKind) -> &'static str {
    match k {
        ProposalKind::Payment => "payment",
        ProposalKind::Payroll => "payroll",
    }
}
fn kind_from(s: &str) -> Result<ProposalKind, StoreError> {
    match s {
        "payment" => Ok(ProposalKind::Payment),
        "payroll" => Ok(ProposalKind::Payroll),
        other => Err(StoreError::Decode(format!("unknown kind '{other}'"))),
    }
}

pub(crate) fn state_str(s: ProposalState) -> &'static str {
    match s {
        ProposalState::Draft => "draft",
        ProposalState::Awaiting => "awaiting",
        ProposalState::Ready => "ready",
        ProposalState::Sent => "sent",
        ProposalState::Confirmed => "confirmed",
        ProposalState::Rejected => "rejected",
        ProposalState::Expired => "expired",
        ProposalState::Cancelled => "cancelled",
        ProposalState::Superseded => "superseded",
    }
}
fn state_from(s: &str) -> Result<ProposalState, StoreError> {
    Ok(match s {
        "draft" => ProposalState::Draft,
        "awaiting" => ProposalState::Awaiting,
        "ready" => ProposalState::Ready,
        "sent" => ProposalState::Sent,
        "confirmed" => ProposalState::Confirmed,
        "rejected" => ProposalState::Rejected,
        "expired" => ProposalState::Expired,
        "cancelled" => ProposalState::Cancelled,
        "superseded" => ProposalState::Superseded,
        other => return Err(StoreError::Decode(format!("unknown state '{other}'"))),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn zat(z: u64) -> Zatoshis {
        Zatoshis::from_u64(z).unwrap()
    }

    fn sample_vault() -> VaultRecord {
        VaultRecord {
            id: "vault-1".into(),
            name: "Tesouraria".into(),
            quorum: Quorum::new(2, 3).unwrap(),
            group_pubkey: "0ab93649".into(),
            orchard_address: "u1t2qphc0v".into(),
            ufvk: "uview1m02wyj".into(),
            server_url: Some("127.0.0.1:2744".into()),
        }
    }

    fn temp_db_path(tag: &str) -> String {
        let mut r = [0u8; 6];
        getrandom::getrandom(&mut r).unwrap();
        let hex: String = r.iter().map(|b| format!("{b:02x}")).collect();
        std::env::temp_dir()
            .join(format!("konclave-test-{tag}-{hex}.db"))
            .to_string_lossy()
            .into_owned()
    }
    fn contains(hay: &[u8], needle: &[u8]) -> bool {
        hay.windows(needle.len()).any(|w| w == needle)
    }

    #[test]
    fn encrypted_db_reopens_with_the_same_key_only() {
        let path = temp_db_path("l2");
        let key = crate::secrets::generate_key().unwrap();
        {
            let s = Store::open_keyed(&path, &key).unwrap();
            s.save_vault(&sample_vault()).unwrap();
        }
        // Right key reopens and reads back.
        {
            let s = Store::open_keyed(&path, &key).unwrap();
            assert_eq!(s.get_vault("vault-1").unwrap().unwrap().name, "Tesouraria");
        }
        // Wrong key cannot open the encrypted DB.
        let wrong = crate::secrets::generate_key().unwrap();
        assert!(
            Store::open_keyed(&path, &wrong).is_err(),
            "a wrong key must not open the encrypted DB"
        );
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn encrypted_file_is_not_cleartext_on_disk() {
        let path = temp_db_path("l2enc");
        let key = crate::secrets::generate_key().unwrap();
        {
            let s = Store::open_keyed(&path, &key).unwrap();
            s.save_vault(&sample_vault()).unwrap(); // name "Tesouraria", ufvk "uview1m02wyj"
        }
        let bytes = std::fs::read(&path).unwrap();
        assert!(
            !bytes.starts_with(b"SQLite format 3"),
            "encrypted DB must not carry the plaintext SQLite header"
        );
        assert!(
            !contains(&bytes, b"Tesouraria"),
            "vault name leaked in cleartext"
        );
        assert!(
            !contains(&bytes, b"uview1m02wyj"),
            "UFVK leaked in cleartext"
        );
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn plaintext_db_still_opens_unkeyed() {
        // Non-breaking: an existing plaintext DB keeps working with plain `open`.
        let path = temp_db_path("l2plain");
        {
            let s = Store::open(&path).unwrap();
            s.save_vault(&sample_vault()).unwrap();
        }
        let s = Store::open(&path).unwrap();
        assert_eq!(s.get_vault("vault-1").unwrap().unwrap().name, "Tesouraria");
        let bytes = std::fs::read(&path).unwrap();
        assert!(
            bytes.starts_with(b"SQLite format 3"),
            "a plaintext DB keeps the standard SQLite header"
        );
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn vault_roundtrip_and_list() {
        let s = Store::open_in_memory().unwrap();
        let v = sample_vault();
        s.save_vault(&v).unwrap();
        assert_eq!(s.get_vault("vault-1").unwrap().as_ref(), Some(&v));
        assert!(s.get_vault("nope").unwrap().is_none());
        assert_eq!(s.list_vaults().unwrap(), vec![v]);
    }

    #[test]
    fn vault_upsert_updates() {
        let s = Store::open_in_memory().unwrap();
        let mut v = sample_vault();
        s.save_vault(&v).unwrap();
        v.name = "Renamed".into();
        s.save_vault(&v).unwrap();
        assert_eq!(s.get_vault("vault-1").unwrap().unwrap().name, "Renamed");
        assert_eq!(s.list_vaults().unwrap().len(), 1);
    }

    #[test]
    fn delete_vault_removes_everything_scoped_to_it() {
        let mut s = Store::open_in_memory().unwrap();
        s.save_vault(&sample_vault()).unwrap();
        s.save_vault_members(
            "vault-1",
            &[Member {
                name: "Alice".into(),
                pubkey: "aa".into(),
            }],
        )
        .unwrap();
        s.set_vault_lock("vault-1", b"salt-16-bytes-xx", b"verifier-blob")
            .unwrap();
        s.insert_beneficiary(&Beneficiary {
            id: "b1".into(),
            vault_id: "vault-1".into(),
            name: "Ana".into(),
            address: "u1".into(),
            memo: String::new(),
        })
        .unwrap();
        s.insert_proposal(&sample_proposal()).unwrap();

        s.delete_vault("vault-1").unwrap();

        assert!(s.list_vaults().unwrap().is_empty());
        assert!(s.get_vault("vault-1").unwrap().is_none());
        assert!(s.get_vault_members("vault-1").unwrap().is_empty());
        assert!(s.get_vault_lock("vault-1").unwrap().is_none());
        assert!(s.list_beneficiaries("vault-1").unwrap().is_empty());
        assert!(s.list_all_proposals("vault-1").unwrap().is_empty());
    }

    fn sample_proposal() -> ProposalRecord {
        ProposalRecord {
            id: "prop-1".into(),
            vault_id: "vault-1".into(),
            kind: ProposalKind::Payment,
            state: ProposalState::Awaiting,
            proposer: "alice".into(),
            value_total: zat(20_000),
            memo: Some("ref maio".into()),
            to_address: Some("u1destalice".into()),
            expiry_unix: Some(1_800_000_000),
            txid: None,
            created_at: Some(1_700_000_000),
            approvals: vec!["alice".into()],
            refusals: vec![],
        }
    }

    #[test]
    fn created_at_roundtrips_and_survives_resave() {
        let mut s = Store::open_in_memory().unwrap();
        s.save_vault(&sample_vault()).unwrap();
        let mut p = sample_proposal();
        p.created_at = Some(1_700_000_042);
        s.insert_proposal(&p).unwrap();
        assert_eq!(
            s.get_proposal("prop-1").unwrap().unwrap().created_at,
            Some(1_700_000_042)
        );

        // Re-saving (e.g. a vote/state change) must NOT overwrite the original creation time.
        p.state = ProposalState::Ready;
        p.created_at = Some(9_999_999_999); // a would-be clobber
        s.update_proposal(&p).unwrap();
        let got = s.get_proposal("prop-1").unwrap().unwrap();
        assert_eq!(got.state, ProposalState::Ready);
        assert_eq!(
            got.created_at,
            Some(1_700_000_042),
            "created_at must be immutable after creation"
        );
    }

    // --- multi-device reconciliation wired into the store (§8) ---

    fn recon_prop(
        id: &str,
        state: ProposalState,
        value: u64,
        txid: Option<&str>,
        created_at: i64,
    ) -> ProposalRecord {
        ProposalRecord {
            id: id.into(),
            vault_id: "vault-1".into(),
            kind: ProposalKind::Payment,
            state,
            proposer: "alice".into(),
            value_total: zat(value),
            memo: None,
            to_address: Some("u1dest".into()),
            expiry_unix: None,
            txid: txid.map(|s| s.into()),
            created_at: Some(created_at),
            approvals: vec![],
            refusals: vec![],
        }
    }

    fn recon_snap(spendable: u64, confirmed: &[&str]) -> crate::reconcile::ChainSnapshot {
        crate::reconcile::ChainSnapshot {
            spendable: zat(spendable),
            confirmed_txids: confirmed.iter().map(|s| s.to_string()).collect(),
        }
    }

    #[test]
    fn reconcile_promotes_a_confirmed_send_and_supersedes_an_unfundable_reservation() {
        let mut s = Store::open_in_memory().unwrap();
        s.save_vault(&sample_vault()).unwrap();
        // A Sent proposal the chain confirmed, and a live Ready proposal the fresh spendable can no
        // longer fund (another device already spent those notes).
        s.insert_proposal(&recon_prop(
            "sent",
            ProposalState::Sent,
            30_000,
            Some("tx-ok"),
            1,
        ))
        .unwrap();
        s.insert_proposal(&recon_prop("live", ProposalState::Ready, 80_000, None, 2))
            .unwrap();

        let report = s
            .reconcile_proposals(
                "vault-1",
                &recon_snap(50_000, &["tx-ok"]),
                &Default::default(),
            )
            .unwrap();

        assert!(report.diverged());
        assert_eq!(
            s.get_proposal("sent").unwrap().unwrap().state,
            ProposalState::Confirmed
        );
        assert_eq!(
            s.get_proposal("live").unwrap().unwrap().state,
            ProposalState::Superseded
        );
    }

    #[test]
    fn reconcile_is_a_noop_when_the_cache_agrees_with_the_chain() {
        let mut s = Store::open_in_memory().unwrap();
        s.save_vault(&sample_vault()).unwrap();
        s.insert_proposal(&recon_prop("a", ProposalState::Ready, 20_000, None, 1))
            .unwrap();
        s.insert_proposal(&recon_prop("b", ProposalState::Awaiting, 20_000, None, 2))
            .unwrap();

        let report = s
            .reconcile_proposals("vault-1", &recon_snap(100_000, &[]), &Default::default())
            .unwrap();

        assert!(!report.diverged());
        assert_eq!(
            s.get_proposal("a").unwrap().unwrap().state,
            ProposalState::Ready
        );
        assert_eq!(
            s.get_proposal("b").unwrap().unwrap().state,
            ProposalState::Awaiting
        );
    }

    #[test]
    fn reconcile_leaves_out_a_proposal_whose_id_is_held() {
        let mut s = Store::open_in_memory().unwrap();
        s.save_vault(&sample_vault()).unwrap();
        s.insert_proposal(&recon_prop("p-1", ProposalState::Ready, 80_000, None, 1))
            .unwrap();
        s.insert_proposal(&recon_prop("p-2", ProposalState::Ready, 80_000, None, 2))
            .unwrap();
        let held = std::collections::HashSet::from(["p-1".to_string()]);

        s.reconcile_proposals("vault-1", &recon_snap(10_000, &[]), &held)
            .unwrap();

        assert_eq!(
            s.get_proposal("p-1").unwrap().unwrap().state,
            ProposalState::Ready
        );
        assert_eq!(
            s.get_proposal("p-2").unwrap().unwrap().state,
            ProposalState::Superseded
        );
    }

    #[test]
    fn reconcile_holds_the_id_named_and_not_one_that_files_under_the_same_stem() {
        let mut s = Store::open_in_memory().unwrap();
        s.save_vault(&sample_vault()).unwrap();
        s.insert_proposal(&recon_prop("p1", ProposalState::Ready, 80_000, None, 1))
            .unwrap();
        s.insert_proposal(&recon_prop("p_1", ProposalState::Ready, 80_000, None, 2))
            .unwrap();
        let held = std::collections::HashSet::from(["p_1".to_string()]);

        s.reconcile_proposals("vault-1", &recon_snap(100_000, &[]), &held)
            .unwrap();

        assert_eq!(
            s.get_proposal("p_1").unwrap().unwrap().state,
            ProposalState::Ready
        );
        // `p1` is not held: the oldest keeps what it can fund, the held one takes none of it.
        assert_eq!(
            s.get_proposal("p1").unwrap().unwrap().state,
            ProposalState::Ready
        );
        let held = std::collections::HashSet::from(["p1".to_string()]);
        s.reconcile_proposals("vault-1", &recon_snap(10_000, &[]), &held)
            .unwrap();
        assert_eq!(
            s.get_proposal("p1").unwrap().unwrap().state,
            ProposalState::Ready
        );
        assert_eq!(
            s.get_proposal("p_1").unwrap().unwrap().state,
            ProposalState::Superseded
        );
    }

    #[test]
    fn reconcile_keeps_the_oldest_reservation_and_supersedes_the_newest() {
        let mut s = Store::open_in_memory().unwrap();
        s.save_vault(&sample_vault()).unwrap();
        s.insert_proposal(&recon_prop("old", ProposalState::Ready, 60_000, None, 10))
            .unwrap();
        s.insert_proposal(&recon_prop("new", ProposalState::Ready, 60_000, None, 20))
            .unwrap();

        s.reconcile_proposals("vault-1", &recon_snap(90_000, &[]), &Default::default())
            .unwrap();

        // 120k reserved, 90k spendable: the older keeps priority, the newer is superseded.
        assert_eq!(
            s.get_proposal("old").unwrap().unwrap().state,
            ProposalState::Ready
        );
        assert_eq!(
            s.get_proposal("new").unwrap().unwrap().state,
            ProposalState::Superseded
        );
    }

    #[test]
    fn superseded_state_roundtrips_through_the_store_and_is_terminal() {
        let mut s = Store::open_in_memory().unwrap();
        s.save_vault(&sample_vault()).unwrap();
        s.insert_proposal(&recon_prop("x", ProposalState::Superseded, 10_000, None, 1))
            .unwrap();
        assert_eq!(
            s.get_proposal("x").unwrap().unwrap().state,
            ProposalState::Superseded
        );
        assert!(ProposalState::Superseded.is_terminal());
    }

    #[test]
    fn proposal_roundtrip_with_votes() {
        let mut s = Store::open_in_memory().unwrap();
        s.save_vault(&sample_vault()).unwrap();
        let p = sample_proposal();
        s.insert_proposal(&p).unwrap();
        assert_eq!(s.get_proposal("prop-1").unwrap().as_ref(), Some(&p));
    }

    #[test]
    fn an_update_never_creates_a_proposal() {
        let mut s = Store::open_in_memory().unwrap();
        s.save_vault(&sample_vault()).unwrap();
        // No proposal stored under this id: an update must refuse and write nothing.
        let p = sample_proposal();
        assert!(matches!(
            s.update_proposal(&p),
            Err(StoreError::NotFound(_))
        ));
        assert!(s.get_proposal(&p.id).unwrap().is_none());

        // Stored for this vault, an update naming another vault changes nothing.
        s.insert_proposal(&p).unwrap();
        let mut other_vault = p.clone();
        other_vault.vault_id = "vault-2".into();
        other_vault.state = ProposalState::Sent;
        other_vault.approvals = vec!["mallory".into()];
        assert!(matches!(
            s.update_proposal(&other_vault),
            Err(StoreError::NotFound(_))
        ));
        let kept = s.get_proposal(&p.id).unwrap().unwrap();
        assert_eq!(kept.state, p.state);
        assert_eq!(kept.approvals, p.approvals);
    }

    #[test]
    fn proposal_update_replaces_state_and_votes() {
        let mut s = Store::open_in_memory().unwrap();
        s.save_vault(&sample_vault()).unwrap();
        let mut p = sample_proposal();
        s.insert_proposal(&p).unwrap();

        // bob approves -> quorum reached -> Ready, then broadcast with a txid.
        p.approvals = vec!["alice".into(), "bob".into()];
        p.state = ProposalState::Sent;
        p.txid = Some("f63ee64d".into());
        s.update_proposal(&p).unwrap();

        let loaded = s.get_proposal("prop-1").unwrap().unwrap();
        assert_eq!(loaded.state, ProposalState::Sent);
        assert_eq!(
            loaded.approvals,
            vec!["alice".to_string(), "bob".to_string()]
        );
        assert_eq!(loaded.txid.as_deref(), Some("f63ee64d"));
    }

    #[test]
    fn list_open_excludes_terminal_states() {
        let mut s = Store::open_in_memory().unwrap();
        s.save_vault(&sample_vault()).unwrap();

        let mut awaiting = sample_proposal();
        s.insert_proposal(&awaiting).unwrap();

        let mut confirmed = sample_proposal();
        confirmed.id = "prop-2".into();
        confirmed.state = ProposalState::Confirmed;
        s.insert_proposal(&confirmed).unwrap();

        let mut rejected = sample_proposal();
        rejected.id = "prop-3".into();
        rejected.state = ProposalState::Rejected;
        s.insert_proposal(&rejected).unwrap();

        let open = s.list_open_proposals("vault-1").unwrap();
        assert_eq!(open.len(), 1);
        assert_eq!(open[0].id, "prop-1");

        // Move the open one to Sent (still open), confirm it stays listed.
        awaiting.state = ProposalState::Sent;
        s.update_proposal(&awaiting).unwrap();
        assert_eq!(s.list_open_proposals("vault-1").unwrap().len(), 1);
    }

    #[test]
    fn list_all_includes_terminal_states() {
        let mut s = Store::open_in_memory().unwrap();
        s.save_vault(&sample_vault()).unwrap();

        let awaiting = sample_proposal();
        s.insert_proposal(&awaiting).unwrap();
        let mut confirmed = sample_proposal();
        confirmed.id = "prop-2".into();
        confirmed.state = ProposalState::Confirmed;
        confirmed.txid = Some("abcd".into());
        s.insert_proposal(&confirmed).unwrap();

        // list_open drops the confirmed one; list_all keeps both.
        assert_eq!(s.list_open_proposals("vault-1").unwrap().len(), 1);
        assert_eq!(s.list_all_proposals("vault-1").unwrap().len(), 2);
    }

    #[test]
    fn expire_due_marks_past_awaiting() {
        let mut s = Store::open_in_memory().unwrap();
        s.save_vault(&sample_vault()).unwrap();

        let mut past = sample_proposal();
        past.expiry_unix = Some(1_000); // long past
        s.insert_proposal(&past).unwrap();

        let mut future = sample_proposal();
        future.id = "prop-future".into();
        future.expiry_unix = Some(i64::MAX);
        s.insert_proposal(&future).unwrap();

        let n = s.expire_due(2_000, Some(&Default::default())).unwrap();
        assert_eq!(n, 1);
        assert_eq!(
            s.get_proposal("prop-1").unwrap().unwrap().state,
            ProposalState::Expired
        );
        assert_eq!(
            s.get_proposal("prop-future").unwrap().unwrap().state,
            ProposalState::Awaiting
        );
        // Idempotent: a second sweep expires nothing new.
        assert_eq!(s.expire_due(2_000, Some(&Default::default())).unwrap(), 0);
    }

    fn ready_at(id: &str, expiry: Option<i64>) -> ProposalRecord {
        let mut p = sample_proposal();
        p.id = id.into();
        p.state = ProposalState::Ready;
        p.expiry_unix = expiry;
        p
    }

    fn state_of(s: &Store, id: &str) -> ProposalState {
        s.get_proposal(id).unwrap().unwrap().state
    }

    #[test]
    fn a_ready_proposal_past_its_expiry_reads_expired() {
        let mut s = Store::open_in_memory().unwrap();
        s.save_vault(&sample_vault()).unwrap();
        s.insert_proposal(&ready_at("r-past", Some(1_000))).unwrap();
        let n = s.expire_due(2_000, Some(&Default::default())).unwrap();
        assert_eq!(n, 1);
        assert_eq!(state_of(&s, "r-past"), ProposalState::Expired);
    }

    #[test]
    fn a_ready_proposal_with_a_send_on_record_keeps_its_state_past_its_expiry() {
        let mut s = Store::open_in_memory().unwrap();
        s.save_vault(&sample_vault()).unwrap();
        s.insert_proposal(&ready_at("r-held", Some(1_000))).unwrap();
        s.insert_proposal(&ready_at("r-free", Some(1_000))).unwrap();
        let held: std::collections::HashSet<String> = ["r-held".to_string()].into();
        assert_eq!(s.expire_due(2_000, Some(&held)).unwrap(), 1);
        assert_eq!(state_of(&s, "r-held"), ProposalState::Ready);
        assert_eq!(state_of(&s, "r-free"), ProposalState::Expired);
    }

    #[test]
    fn with_the_send_records_unread_only_awaiting_proposals_expire() {
        let mut s = Store::open_in_memory().unwrap();
        s.save_vault(&sample_vault()).unwrap();
        s.insert_proposal(&ready_at("r-past", Some(1_000))).unwrap();
        let mut a = sample_proposal();
        a.id = "a-past".into();
        a.expiry_unix = Some(1_000);
        s.insert_proposal(&a).unwrap();
        assert_eq!(s.expire_due(2_000, None).unwrap(), 1);
        assert_eq!(state_of(&s, "r-past"), ProposalState::Ready);
        assert_eq!(state_of(&s, "a-past"), ProposalState::Expired);
    }

    #[test]
    fn a_ready_proposal_before_its_expiry_stays_ready_and_the_boundary_is_strict() {
        let mut s = Store::open_in_memory().unwrap();
        s.save_vault(&sample_vault()).unwrap();
        s.insert_proposal(&ready_at("r-future", Some(3_000)))
            .unwrap();
        s.insert_proposal(&ready_at("r-edge", Some(2_000))).unwrap();
        s.insert_proposal(&ready_at("r-none", None)).unwrap();
        assert_eq!(s.expire_due(2_000, Some(&Default::default())).unwrap(), 0);
        for id in ["r-future", "r-edge", "r-none"] {
            assert_eq!(state_of(&s, id), ProposalState::Ready, "{id}");
        }
        assert_eq!(s.expire_due(2_001, Some(&Default::default())).unwrap(), 1);
        assert_eq!(state_of(&s, "r-edge"), ProposalState::Expired);
        // The SQL says what the one reading of the deadline second says.
        assert!(!crate::proposal::past_deadline(2_000, 2_000));
        assert!(crate::proposal::past_deadline(2_000, 2_001));
    }

    #[test]
    fn an_awaiting_proposal_at_its_deadline_second_stays_open() {
        let mut s = Store::open_in_memory().unwrap();
        s.save_vault(&sample_vault()).unwrap();
        let mut a = sample_proposal();
        a.id = "a-edge".into();
        a.expiry_unix = Some(2_000);
        s.insert_proposal(&a).unwrap();
        assert_eq!(s.expire_due(2_000, None).unwrap(), 0);
        assert_eq!(state_of(&s, "a-edge"), ProposalState::Awaiting);
        assert_eq!(s.expire_due(2_001, None).unwrap(), 1);
        assert_eq!(state_of(&s, "a-edge"), ProposalState::Expired);
    }

    #[test]
    fn creating_a_proposal_never_overwrites_a_stored_one() {
        // #1044: a repeated id (an RNG that returned zeros) used to upsert over the stored record,
        // turning a sent proposal back into a pending one and dropping its txid.
        let mut s = Store::open_in_memory().unwrap();
        s.save_vault(&sample_vault()).unwrap();
        let mut sent = sample_proposal();
        sent.state = ProposalState::Sent;
        sent.txid = Some("ab".repeat(32));
        s.insert_proposal(&sent).unwrap();

        let mut other = sample_proposal();
        other.memo = Some("a different payment".into());
        other.txid = None;
        assert!(matches!(
            s.insert_proposal(&other),
            Err(StoreError::Exists(_))
        ));

        let kept = s.get_proposal(&sent.id).unwrap().unwrap();
        assert_eq!(kept.state, ProposalState::Sent);
        assert_eq!(kept.txid, sent.txid);
        assert_eq!(kept.memo, sent.memo);
        // Updating the stored proposal still works.
        let mut confirmed = kept.clone();
        confirmed.state = ProposalState::Confirmed;
        s.update_proposal(&confirmed).unwrap();
        assert_eq!(
            s.get_proposal(&sent.id).unwrap().unwrap().state,
            ProposalState::Confirmed
        );
    }

    #[test]
    fn creating_a_beneficiary_never_overwrites_a_stored_one() {
        let s = Store::open_in_memory().unwrap();
        s.save_vault(&sample_vault()).unwrap();
        let b = Beneficiary {
            id: "b1".into(),
            vault_id: "vault-1".into(),
            name: "Alice".into(),
            address: "u1alice".into(),
            memo: String::new(),
        };
        s.insert_beneficiary(&b).unwrap();
        let mut other = b.clone();
        other.address = "u1mallory".into();
        assert!(matches!(
            s.insert_beneficiary(&other),
            Err(StoreError::Exists(_))
        ));
        assert_eq!(s.list_beneficiaries("vault-1").unwrap(), vec![b]);
    }

    #[test]
    fn beneficiaries_crud() {
        let s = Store::open_in_memory().unwrap();
        s.save_vault(&sample_vault()).unwrap();
        let b = Beneficiary {
            id: "b1".into(),
            vault_id: "vault-1".into(),
            name: "Alice".into(),
            address: "u1alice".into(),
            memo: "salário".into(),
        };
        s.insert_beneficiary(&b).unwrap();
        assert_eq!(s.list_beneficiaries("vault-1").unwrap(), vec![b.clone()]);
        // Delete.
        assert!(s.delete_beneficiary("b1").unwrap());
        assert!(s.list_beneficiaries("vault-1").unwrap().is_empty());
        assert!(!s.delete_beneficiary("b1").unwrap());
    }

    #[test]
    fn vault_members_roundtrip() {
        let mut s = Store::open_in_memory().unwrap();
        s.save_vault(&sample_vault()).unwrap();
        let members = vec![
            Member {
                name: "Alice".into(),
                pubkey: "317db593".into(),
            },
            Member {
                name: "Bob".into(),
                pubkey: "2ca6d736".into(),
            },
        ];
        s.save_vault_members("vault-1", &members).unwrap();
        assert_eq!(s.get_vault_members("vault-1").unwrap(), members);
        // Re-saving replaces.
        s.save_vault_members("vault-1", &members[..1]).unwrap();
        assert_eq!(s.get_vault_members("vault-1").unwrap().len(), 1);
        assert!(s.get_vault_members("nope").unwrap().is_empty());
    }

    #[test]
    fn payroll_lines_roundtrip() {
        use crate::payroll::PayrollLine;
        let mut s = Store::open_in_memory().unwrap();
        s.save_vault(&sample_vault()).unwrap();
        let mut p = sample_proposal();
        p.kind = ProposalKind::Payroll;
        p.to_address = None;
        s.insert_proposal(&p).unwrap();

        let lines = vec![
            PayrollLine {
                label: Some("Alice".into()),
                address: "u1alice".into(),
                value: zat(30_000),
                memo: "maio".into(),
            },
            PayrollLine {
                label: None,
                address: "u1bob".into(),
                value: zat(20_000),
                memo: String::new(),
            },
        ];
        s.save_payroll_lines("prop-1", &lines).unwrap();
        assert_eq!(s.get_payroll_lines("prop-1").unwrap(), lines);

        // Re-saving replaces (no duplication).
        s.save_payroll_lines("prop-1", &lines[..1]).unwrap();
        assert_eq!(s.get_payroll_lines("prop-1").unwrap().len(), 1);
        // A payment proposal has no lines.
        assert!(s.get_payroll_lines("nope").unwrap().is_empty());
    }

    #[test]
    fn corrupt_state_is_explicit_error() {
        let s = Store::open_in_memory().unwrap();
        s.save_vault(&sample_vault()).unwrap();
        // Insert a proposal row with a bogus state directly.
        s.conn
            .execute(
                "INSERT INTO proposals (id, vault_id, kind, state, proposer, value_total)
                 VALUES ('x','vault-1','payment','bogus','alice',1)",
                [],
            )
            .unwrap();
        assert!(matches!(s.get_proposal("x"), Err(StoreError::Decode(_))));
    }
}
