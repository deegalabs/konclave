//! Konclave hosted BLIND helper (ADR-0006, Rung A).
//!
//! Turns `/net` into a self-service web vault: it registers a browser-DKG vault by its FROST group
//! key, derives the vault's Orchard address + UFVK (public material), keeps a VIEW-ONLY wallet per
//! vault, and (as the send path lands) builds/proves/broadcasts over Architecture B while the
//! browsers sign. It is **blind to shares** by construction: it never receives, derives, or stores a
//! share or seed, and it cannot move funds without the quorum's browser signatures.
//!
//! Bind on `0.0.0.0` with permissive CORS so browsers on any origin can reach it (like the relay).
//! Config comes from the environment (see `HelperConfig::from_env`).
//!
//! # The helper deletes nothing but scratch
//!
//! There is no delete route here, and its absence is deliberate rather than a gap someone should
//! fill. The only removal this service performs is [`sweep_send_work`], which takes `send-work`
//! scratch directories and is written to be impossible to widen by accident.
//!
//! A vault's `registration.json` carries the address + UFVK that were minted **once, with
//! randomness**, at registration. `zcash-sign generate --ak` is non-deterministic: re-registering
//! the same group key mints a DIFFERENT address, so notes at the old one become undetectable
//! without the old UFVK. The volume holds the only copy (`docs/RECOVERY.md`).
//!
//! And the record is **shared**. Since #426 a member can remove a vault from their own device;
//! that must never reach the copy the other members read. So a vault record is removed only by a
//! human operator, deliberately, per `docs/RECOVERY.md` procedure C - which moves it to
//! `_retired/` rather than deleting it, precisely because the operation is not reversible any
//! other way.

mod admission;
mod concurrency;

use std::io::Write;
use std::path::PathBuf;
use std::sync::Arc;

use konclave_http::ClientAddress;
use orchestrator::helper::recipients_for;
use orchestrator::helper::{
    claim_members, is_valid_group_key, ledger_csv, list_proposals, load_ceremonies, load_members,
    load_proposal, payment_plan, read_authorized, register_vault_if, rename_member, save_proposal,
    send_config_for, vault_balance, vault_transactions, vote_basis_for, DeviceError, HelperConfig,
    HelperProposal, HelperState, PayrollLine, RegisterError, RosterWrite, VaultRegistration,
    WriteGate,
};
use orchestrator::relay_client::{configured_relay, parse_relay_config, valid_room, RelayRefusal};
use orchestrator::send::{funding_check, Funding, PayrollDest, SpendPlan};
use orchestrator::send_record::{
    promote_mined_attempts, send_proposal, Broadcast, LiveSend, SendResult,
};
use orchestrator::write_auth::{
    authorize_write, same_member, seat_acts_as, seat_holder, unsigned_seat, SeatError, SignedWrite,
    Vote, VoteProof, WriteAction, WriteAuth, WriteRefusal,
};
use serde::Deserialize;
use serde_json::json;
use tiny_http::{Header, Method, Response, Server};

/// A minimal response: an HTTP status and a JSON body. Kept separate from tiny_http's `Response`
/// so `handle` is pure and unit-testable without a live socket or the engine binaries.
struct Resp {
    status: u16,
    body: String,
}

fn resp(status: u16, body: impl Into<String>) -> Resp {
    Resp {
        status,
        body: body.into(),
    }
}

/// The body of a sealed viewing-key answer. A failure to serialise the envelope is a 500, like a
/// failure to seal: falling back to the plaintext answer would turn the seal into a preference.
fn sealed_answer(env: &impl serde::Serialize) -> Resp {
    match serde_json::to_string(env) {
        Ok(body) => resp(200, body),
        Err(e) => resp(
            500,
            json!({ "error": format!("could not seal: {e}") }).to_string(),
        ),
    }
}

/// The vault's PUBLIC view for a response. Deliberately omits the UFVK and the account uuid: the
/// UFVK decrypts the whole tx graph and the browser does not need it (the helper holds it). The
/// browser only needs the address (to receive) and the id.
fn vault_value(vaults_dir: &std::path::Path, r: &VaultRegistration) -> serde_json::Value {
    use orchestrator::helper::{read_key_state, ReadKey};
    let state = match read_key_state(vaults_dir, r) {
        ReadKey::Absent | ReadKey::Set(_) => "legacy",
        ReadKey::Closed => "closed",
        ReadKey::Pinned(_) => "pinned",
        ReadKey::Unreadable => "unreadable",
    };
    let pkp_digest = orchestrator::seat_registry::pinned_digest(vaults_dir, r);
    // Quorum (threshold/total) is public and drives the UI; the UFVK + account stay omitted (M1).
    //
    // `change_receiver` is published for #281: a signing device cannot derive the vault's internal
    // change address (it comes from a random `sk` that `zcash-sign` discards), so without being
    // told it reads the change output of every honest send as an unrecognised destination and the
    // money gate refuses real payments. It is an ADDRESS, the same class of public material as
    // `address` above - it grants no viewing power, since detecting shielded notes needs the UFVK,
    // which stays omitted. Empty for registrations written before the field existed; a client must
    // read that as "unknown" and leave its gate unarmed, never as "matches nothing".
    json!({
        "vault_id": r.vault_id,
        "address": r.address,
        "threshold": r.threshold,
        "total": r.total,
        "change_receiver": r.change_receiver,
        "state": state,
        "pkp_digest": pkp_digest,
    })
}

/// One value from a `k=v&k2=v2` query string (no percent-decoding needed for our ids/hex).
fn query_param<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    query.split('&').find_map(|kv| {
        let (k, v) = kv.split_once('=')?;
        (k == key).then_some(v)
    })
}

/// The pure router. `state` is the live registry; `cfg` is the helper's tooling config. Returns the
/// status + JSON body. Only `POST /api/vault` reaches the engine (via register_vault); every read
/// path and every input rejection is decided here, so they are unit-testable.
///
/// Test-only shim: production serves through `serve`, which calls `handle_request` (that carries the
/// #388 read token and the coordinator's locks); the many pre-#388 tests call this no-token form
/// (token = None = the open gate). Gated `#[cfg(test)]` so it stays out of the binary and does not
/// trip `-D dead-code`.
#[cfg(test)]
fn handle(
    state: &HelperState,
    cfg: &HelperConfig,
    method: &Method,
    path: &str,
    body: &[u8],
) -> Resp {
    handle_with_token(state, cfg, method, path, body, None)
}

/// Like `handle`, plus the #388 read token from the request's `X-Konclave-Read` header. Split out so
/// the many existing tests keep calling `handle` (token = None = the pre-#388 open gate).
/// The build timestamp as `YYYY-MM-DDTHH:MM:SSZ`, from the epoch seconds `build.rs` stamped in.
///
/// Hand-rolled rather than pulling a date crate in for one line on one route: the helper's
/// dependency surface is something an auditor reads, and a formatting crate is a poor trade for it.
fn build_time_iso() -> String {
    iso_from_epoch(env!("KONCLAVE_BUILD_EPOCH").parse().unwrap_or(0))
}

/// The arithmetic, taking the instant rather than reading it, so a test can exercise THIS function
/// instead of a copy of it. The first version of that test re-implemented the algorithm and
/// compared it to itself: self-consistent by construction, which this repo has shipped once before
/// and caught once before.
fn iso_from_epoch(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let tod = secs.rem_euclid(86_400);
    // Civil-from-days (Howard Hinnant's algorithm), shifted to an era beginning 0000-03-01.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        y,
        m,
        d,
        tod / 3600,
        (tod % 3600) / 60,
        tod % 60
    )
}

/// [`handle_request`] with locks of its own, for the tests that call a handler directly. Production
/// goes through `serve`, which passes the coordinator's locks.
#[cfg(test)]
fn handle_with_token(
    state: &HelperState,
    cfg: &HelperConfig,
    method: &Method,
    path: &str,
    body: &[u8],
    read_token: Option<&str>,
) -> Resp {
    handle_request(
        state,
        cfg,
        &concurrency::VaultLocks::new(),
        method,
        path,
        body,
        read_token,
    )
}

fn handle_request(
    state: &HelperState,
    cfg: &HelperConfig,
    locks: &concurrency::VaultLocks,
    method: &Method,
    path: &str,
    body: &[u8],
    read_token: Option<&str>,
) -> Resp {
    let (p, query) = path.split_once('?').unwrap_or((path, ""));
    // #388 read gate: the private read routes (`GATED_READS`, at module level so the lock table
    // below is derived from the same list) require the vault's readKey once one is set. A vault
    // with no readKey stays open, so migration is per-vault and pre-#388 vaults keep working. The
    // token rides in a header, never the URL/query (§6.3). An unauthorized read is 401.
    // The UFVK is gated HARDER than the reads above: it is refused even when the vault has no
    // readKey. Those stay open so pre-#388 vaults keep working, which is a bearer-by-id read -
    // tolerable for a balance, not for the key that decrypts every payslip the vault ever sent. A
    // legacy vault must protect itself (#406) before it can hand out its own viewing key.
    if *method == Method::Get && p == "/api/vault/ufvk" {
        let Some(reg) = query_param(query, "vault").and_then(|v| state.get(v)) else {
            return resp(404, json!({ "error": "unknown vault" }).to_string());
        };
        // Absent and unreadable both refuse here, harder than the reads: only a key that is SET opens
        // the viewing key, and then only for the holder of it (the same comparison as every read).
        use orchestrator::helper::ReadKey;
        match orchestrator::helper::read_key_state(&cfg.vaults_dir, &reg) {
            ReadKey::Set(_) | ReadKey::Pinned(_) => {}
            ReadKey::Closed | ReadKey::Absent | ReadKey::Unreadable => {
                return read_refusal(cfg, &reg, "this vault has no read key; protect it first");
            }
        }
        if !read_authorized(&cfg.vaults_dir, &reg, read_token) {
            return resp(401, json!({ "error": "read key required" }).to_string());
        }
        // The birthday rides with the viewing key (#480), because neither rebuilds a vault alone:
        // a wallet restored with the key but no scan floor starts at NOW and never sees the notes
        // the vault already holds, and there is no rescan to undo it. Same gate, same response -
        // the alternative is a second call that a restore path can forget to make, which is how the
        // birthday went missing from the export in the first place.
        let payload = json!({ "ufvk": reg.ufvk, "birthday": reg.birthday }).to_string();

        // #481: TLS covers the wire, but the browser's own extensions and any TLS-terminating proxy
        // read the plaintext HERE - and this is the key that decrypts every payslip the vault ever
        // sent. Once the vault has a registered device the key goes out SEALED to those devices and
        // the plaintext path closes, so asking without being one of them stops working.
        //
        // Per vault, turning on the moment a device registers: the #388 / ADR-0011 D5 shape. A vault
        // whose members are all on older builds keeps its plaintext path rather than losing access
        // to its own viewing key, and nobody is ever locked out of something they already hold.
        // A registry that is there and cannot be read is not "no devices": it must not turn the sealed
        // answer into the plaintext one.
        let records =
            match orchestrator::helper::load_device_records(&cfg.vaults_dir, &reg.vault_id) {
                Ok(records) => records,
                Err(why) => {
                    return registry_unreadable(&reg.vault_id, &why, "viewing key withheld")
                }
            };
        // Protocol 3 has no plaintext answer: a vault with nothing to seal to is damaged.
        let pubs = if orchestrator::helper::holds_pinned_forms(reg.cp) {
            let keys = orchestrator::helper::seal_keys(&reg, &records);
            if keys.is_empty() {
                return coded(503, "vault_unreadable", VAULT_UNREADABLE_TEXT);
            }
            keys
        } else {
            records.into_iter().map(|r| r.comms).collect()
        };
        return match orchestrator::envelope::seal_to_devices(
            SEALED_UFVK_KIND,
            payload.as_bytes(),
            &pubs,
        ) {
            Ok(Some(env)) => sealed_answer(&env),
            Ok(None) => resp(200, payload),
            // A vault WITH devices whose seal fails must not fall back to plaintext: that would
            // turn the control into a preference an attacker can trigger by corrupting a pubkey.
            Err(e) => resp(
                500,
                json!({ "error": format!("could not seal: {e}") }).to_string(),
            ),
        };
    }
    if *method == Method::Get && GATED_READS.contains(&p) {
        if let Some(reg) = query_param(query, "vault").and_then(|v| state.get(v)) {
            if !read_authorized(&cfg.vaults_dir, &reg, read_token) {
                return read_refusal(cfg, &reg, "read not authorized for this vault");
            }
        }
    }
    match (method, p) {
        // Health carries no vault data. It used to report `state.len()`, which no client ever read
        // and which told any caller how many vaults the helper holds - transmitted without need
        // (#6.2, data minimization).
        // The build this process is running, so "is production what main says?" has an ANSWER and
        // not a procedure (#522). It covers THIS BINARY ONLY, and the field names say so: the image
        // also carries `konclave-signer`, `zcash-devtool` and `zcash-sign`, built separately from a
        // different tree, and a marker that implied otherwise would be a new false claim of exactly
        // the kind this one exists to end.
        //
        // Not a data-minimization problem (§6.2). The line above removed a vault COUNT from this
        // route because it was a fact about the members. A commit is a fact about the software, it
        // is already public in an open repository, and withholding it buys nobody privacy while
        // costing everybody the ability to check what is deployed.
        (Method::Get, "/api/health") => resp(
            200,
            json!({
                "status": "ok",
                "name": "konclave-helper",
                "helper_commit": env!("KONCLAVE_BUILD_COMMIT"),
                "helper_built_at": build_time_iso(),
                // The creation protocol an app must speak to start a new vault here, and whether
                // this coordinator creates vaults at all. A roll back to a build without a field
                // drops it, which is what a deploy checks.
                "client": { "creation": announced_creation(), "creation_closed": creation_closed() },
                // How many proxies in front of it this coordinator trusts (`DEPLOY.md`); `null`
                // is the default rule. What a deploy reads to see the setting arrived.
                "trusted_proxy_hops": konclave_http::forwarding_rule().trusted_hops(),
                // The light-client servers and what the background probe last found, FROM THE CACHE
                // ONLY: this route is open, and a probe here would let anyone with no credential
                // start a request to every server (and make the liveness route wait on them). Hosts
                // are public; nothing here is about a vault.
                "light_servers": cfg.servers.status(),
            })
            .to_string(),
        ),
        // `GET /api/vaults` is GONE (#267). It enumerated every registered vault id, and since the
        // id IS the group verifying key, that one unauthenticated call handed a stranger the key to
        // every read route below: balance, transactions, proposals with their destinations and
        // memos, the ledger, member names, the ceremony trail. Nothing in the app ever called it
        // (the browser knows its own vault ids from on-device records; the LOCAL bridge has its own
        // /api/vaults, which is a different server and is unaffected). Reading a vault here now
        // requires already knowing its 256-bit id, which appears nowhere public.
        //
        // This closes DISCOVERY, not authorization: whoever has an id can still read that vault.
        // The per-vault read capability is the other half of #267.
        (Method::Get, "/api/vault") => match query_param(query, "vault").and_then(|v| state.get(v))
        {
            Some(r) => resp(
                200,
                json!({ "vault": vault_value(&cfg.vaults_dir, &r) }).to_string(),
            ),
            None => resp(404, json!({ "error": "no such vault" }).to_string()),
        },
        (Method::Post, "/api/vault") => {
            let req = match read_registration(state, cfg, body) {
                Ok(r) => r,
                Err(refused) => return refused,
            };
            // One line per registration, with neither the key nor the name: the declared `cp` (or
            // `none`) and whether the vault was already known. An HTTP log carries no bodies, so
            // this is the only place that count can come from.
            log_registration(req.cp, state.contains(&req.group_key));
            // Protocol 3 goes through the count whether or not the key is known, so a bundle never
            // gets a stored vault for an answer.
            if let (Some((pkp, proofs)), Some(cp)) = (&req.bundle, req.cp) {
                let name = req.name.as_deref().unwrap_or("vault");
                return match orchestrator::seat_registry::register_and_pin_if(
                    !creation_closed(),
                    cfg,
                    &req.group_key,
                    name,
                    cp,
                    pkp,
                    proofs,
                ) {
                    Ok(r) => {
                        let out = vault_value(&cfg.vaults_dir, &r).to_string();
                        state.insert(r);
                        resp(200, out)
                    }
                    Err(e) => pin_failure(&e),
                };
            }
            // Idempotent: if already registered, return it without re-running the tooling. The
            // record keeps the `cp` of the registration that made it.
            if let Some(r) = state.get(&req.group_key) {
                return resp(200, vault_value(&cfg.vaults_dir, &r).to_string());
            }
            let name = req.name.as_deref().unwrap_or("vault");
            match register_vault_if(
                !creation_closed(),
                cfg,
                &req.group_key,
                name,
                req.threshold,
                req.total,
                req.cp,
            ) {
                Ok(r) => {
                    let out = vault_value(&cfg.vaults_dir, &r).to_string();
                    state.insert(r);
                    resp(200, out)
                }
                Err(e) => registration_failure(&e),
            }
        }
        // Register a device's persistent comms pubkey (#63): the helper collects the set so it can
        // SEAL a SignRequest to every device, keeping recipient + amount off the relay. Additive and
        // idempotent; the vault must already be registered. Auth of the registrant is #392/#288.
        (Method::Post, "/api/vault/devicekey") => {
            #[derive(Deserialize)]
            struct Req {
                group_key: String,
                device_pub: String,
                /// The FROST seat this device holds, and the Ed25519 key it signs governance
                /// writes with (#288 / ADR-0011 D4). Both or neither - a seat with no key, or a
                /// key with no seat, is not a registration, it is a half-written record.
                #[serde(default)]
                seat: Option<u16>,
                #[serde(default)]
                write_pub: Option<String>,
                /// The seat's own certificate, which a pinned vault asks of a seat it does not hold.
                #[serde(default)]
                proof: Option<orchestrator::seat_registry::ProofJson>,
                /// The height from which the device's build accepts the lower network fee (ZIP
                /// 2009). Outside every signed payload: it is a report, and an older coordinator
                /// ignores it. Absent clears the seat's report.
                #[serde(default)]
                fee_from: Option<serde_json::Value>,
                /// The newest signing request version the device's build reads (#821). Outside
                /// every signed payload, like `fee_from`: a report, ignored by an older coordinator.
                /// NOT authenticated: whoever can register for the seat can set or clear it, so it
                /// is a hint, never a guarantee. Absent clears the seat's report. Nothing reads it yet.
                #[serde(default)]
                reads_sign_request: Option<serde_json::Value>,
            }
            let req: Req = match serde_json::from_slice(body) {
                Ok(r) => r,
                Err(_) => return resp(400, json!({ "error": "invalid json" }).to_string()),
            };
            let fee_from = match &req.fee_from {
                None | Some(serde_json::Value::Null) => None,
                Some(v) => match v.as_u64().and_then(|h| u32::try_from(h).ok()) {
                    Some(h) => Some(h),
                    None => {
                        return resp(
                            400,
                            json!({ "error": "fee_from must be a block height" }).to_string(),
                        )
                    }
                },
            };
            let reads_sign_request = match &req.reads_sign_request {
                None | Some(serde_json::Value::Null) => None,
                Some(v) => match v
                    .as_u64()
                    .and_then(|n| u16::try_from(n).ok())
                    .filter(|&n| n > 0)
                {
                    Some(n) => Some(n),
                    None => {
                        return resp(
                            400,
                            json!({ "error": "reads_sign_request must be a version number" })
                                .to_string(),
                        )
                    }
                },
            };
            if !is_valid_group_key(&req.group_key) {
                return resp(
                    400,
                    json!({ "error": "group_key must be 64 hex chars" }).to_string(),
                );
            }
            match state.get(&req.group_key) {
                None => resp(404, json!({ "error": "no such vault" }).to_string()),
                Some(reg) => {
                    // CLAIMING A SEAT REQUIRES THE VAULT'S READ KEY (#388), for the same reason the
                    // private reads do and using the same check.
                    //
                    // Until now this endpoint asked for nothing. `upsert_device` refuses to move a
                    // seat another device already holds - but an UNCLAIMED seat was free to anyone
                    // who had the vault id, and the id is a bearer credential by design. Whoever
                    // claimed it could then sign governance writes AS that member (propose, approve,
                    // refuse, rename, trigger a send) and, worse, the real holder's registration
                    // would be refused from then on: locked out of their own seat, permanently.
                    //
                    // No funds were reachable - signing is FROST and needs real shares - but the
                    // deliberate human confirm the money gate rests on is exactly what this
                    // defeats: a vault could show "approved by Bob" with Bob having done nothing.
                    //
                    // ADR-0011 deferred this because a fix "would be self-attested, proving
                    // possession of a key nobody vouched for". True of a signature made with a key
                    // the claimer chose. NOT true of `readKey`: it is `HKDF(S, "read")`, `S` is
                    // minted at the DKG and sealed to the seated devices over the #63 channel, and
                    // the coordinator verifies it against what IT stored. An outsider holding only
                    // the id cannot produce it - which is already why the same token gates balance
                    // and ledger.
                    //
                    // Open while the vault has no readKey, exactly like the reads: migration stays
                    // per vault, and a pre-#388 vault keeps working rather than losing the ability
                    // to register its own devices.
                    // Everything about the registration is `offer_device`'s, this only maps the
                    // answer.
                    use orchestrator::seat_registry as seats;
                    let proof = match req.proof.as_ref().map(seats::ProofJson::parse) {
                        Some(None) => {
                            return resp(
                                400,
                                json!({ "error": "proof is not well formed" }).to_string(),
                            )
                        }
                        Some(Some(p)) => Some(p),
                        None => None,
                    };
                    let claim = seats::DeviceClaim {
                        comms: &req.device_pub,
                        seat: req.seat,
                        write_pub: req.write_pub.as_deref(),
                        proof: proof.as_ref(),
                        fee_from,
                        reads_sign_request,
                    };
                    match seats::offer_device(&cfg.vaults_dir, &reg, read_token, &claim) {
                        Ok(seats::DeviceOutcome::NeedsReadKey) => resp(
                            401,
                            json!({ "error": "read key required to register a device on this vault" })
                                .to_string(),
                        ),
                        Ok(seats::DeviceOutcome::Closed) => {
                            coded(401, "vault_closed", VAULT_CLOSED_TEXT)
                        }
                        Ok(seats::DeviceOutcome::SeatNeedsProof) => coded(
                            401,
                            "seat_needs_proof",
                            "this seat needs its own proof to register here",
                        ),
                        Ok(seats::DeviceOutcome::SeatBound) => coded(
                            409,
                            "seat_bound",
                            "this seat is already registered to another device",
                        ),
                        Ok(seats::DeviceOutcome::Unreadable) => {
                            coded(503, "vault_unreadable", VAULT_UNREADABLE_TEXT)
                        }
                        Ok(seats::DeviceOutcome::Recorded { added }) => {
                            resp(200, json!({ "ok": true, "added": added }).to_string())
                        }
                        Err(DeviceError::Invalid(why)) => {
                            resp(400, json!({ "error": why }).to_string())
                        }
                        // A conflict with what is on record is a 409, not a 500: it is a conflict
                        // with the world, not a failure of ours, and the caller can tell the
                        // difference (#288 - never silently move a seat).
                        Err(DeviceError::Conflict(why)) => {
                            resp(409, json!({ "error": why }).to_string())
                        }
                        Err(DeviceError::Unreadable(why)) => {
                            registry_unreadable(&reg.vault_id, &why, "registration refused")
                        }
                        Err(DeviceError::Io(e)) => {
                            resp(500, json!({ "error": e.to_string() }).to_string())
                        }
                    }
                }
            }
        }
        // Register the vault's read token (#388): readKey = HKDF(S, "read"), 32 bytes = 64 hex. Set
        // once at migration; thereafter the read routes above require it. Like devicekey, this is NOT
        // yet authenticated - authenticating the registrant is the #288/#392 layer, tracked there.
        (Method::Post, "/api/vault/readkey") => {
            #[derive(Deserialize)]
            struct Req {
                group_key: String,
                read_key: String,
            }
            let req: Req = match serde_json::from_slice(body) {
                Ok(r) => r,
                Err(_) => return resp(400, json!({ "error": "invalid json" }).to_string()),
            };
            if !is_valid_group_key(&req.group_key) {
                return resp(
                    400,
                    json!({ "error": "group_key must be 64 hex chars" }).to_string(),
                );
            }
            let rk = req.read_key.trim();
            if rk.len() != 64 || !rk.bytes().all(|b| b.is_ascii_hexdigit()) {
                return resp(
                    400,
                    json!({ "error": "read_key must be 64 hex chars" }).to_string(),
                );
            }
            match state.get(&req.group_key) {
                None => resp(404, json!({ "error": "no such vault" }).to_string()),
                Some(reg) => {
                    // Every answer is `offer_read_key`'s: changing a key needs the current one, a
                    // first key is taken on nobody's word, a pinned vault's key never changes.
                    use orchestrator::helper::ReadKeyOutcome as Offer;
                    match orchestrator::helper::offer_read_key(&cfg.vaults_dir, &reg, read_token, rk) {
                        Ok(Offer::Set | Offer::Unchanged) => {
                            resp(200, json!({ "ok": true }).to_string())
                        }
                        Ok(Offer::NeedsProof) => coded(
                            401,
                            "read_key_needs_proof",
                            "this vault's first read key is set when it is created",
                        ),
                        Ok(Offer::NeedsCurrentKey) => resp(
                            401,
                            json!({ "error": "changing this vault's read key requires the current one" })
                                .to_string(),
                        ),
                        Ok(Offer::Closed) => coded(401, "vault_closed", VAULT_CLOSED_TEXT),
                        Ok(Offer::PinnedToAnother) => coded(
                            409,
                            "read_key_pinned",
                            "this vault's read key is fixed and this is not it",
                        ),
                        Ok(Offer::NotAKey) => resp(
                            400,
                            json!({ "error": "read_key must be 64 lower-case hex chars" })
                                .to_string(),
                        ),
                        Ok(Offer::Unreadable) => {
                            coded(503, "vault_unreadable", VAULT_UNREADABLE_TEXT)
                        }
                        Err(e) => resp(500, json!({ "error": e.to_string() }).to_string()),
                    }
                }
            }
        }
        (Method::Get, "/api/vault/balance") => {
            match query_param(query, "vault").and_then(|v| state.get(v)) {
                None => resp(404, json!({ "error": "no such vault" }).to_string()),
                Some(reg) => match with_the_wallet(locks, &reg, || vault_balance(cfg, &reg)) {
                    Err(busy) => busy,
                    Ok(answer) => match answer {
                        Ok(b) => resp(
                            200,
                            json!({
                                "orchard_spendable_zat": b.orchard_spendable_zat,
                                "ironwood_spendable_zat": b.ironwood_spendable_zat,
                                "shielded_spendable_zat": b.shielded_spendable_zat,
                                "chain_tip_height": b.chain_tip_height,
                                "total_zat": b.total_zat
                            })
                            .to_string(),
                        ),
                        Err(e) => resp(502, json!({ "error": e.to_string() }).to_string()),
                    },
                },
            }
        }
        (Method::Get, "/api/vault/transactions") => {
            match query_param(query, "vault").and_then(|v| state.get(v)) {
                None => resp(404, json!({ "error": "no such vault" }).to_string()),
                Some(reg) => match with_the_wallet(locks, &reg, || vault_transactions(cfg, &reg)) {
                    Err(busy) => busy,
                    Ok(Ok(txs)) => resp(200, json!({ "transactions": txs }).to_string()),
                    Ok(Err(e)) => resp(502, json!({ "error": e.to_string() }).to_string()),
                },
            }
        }
        (Method::Get, "/api/vault/ceremonies") => {
            match query_param(query, "vault").and_then(|v| state.get(v)) {
                None => resp(404, json!({ "error": "no such vault" }).to_string()),
                Some(reg) => {
                    let recs = load_ceremonies(&cfg.vaults_dir, &reg.vault_id);
                    resp(200, json!({ "ceremonies": recs }).to_string())
                }
            }
        }
        (Method::Get, "/api/vault/proposals") => {
            match query_param(query, "vault").and_then(|v| state.get(v)) {
                None => resp(404, json!({ "error": "no such vault" }).to_string()),
                Some(reg) => {
                    settle_mined_sends(locks, cfg, &reg);
                    let ps = list_proposals(&cfg.vaults_dir, &reg.vault_id, now_unix());
                    // #575: each proposal with its counts and each seat's stance, read by the one rule.
                    let basis = vote_basis_for(&cfg.vaults_dir, &reg);
                    let views: Vec<_> = ps.iter().map(|p| p.view(&basis.as_basis())).collect();
                    // Additive: present only while a send holds the vault, so a screen can say
                    // "sending" instead of waiting for an answer that is behind the send.
                    let mut out = json!({ "proposals": views });
                    if let Some((proposal, since_secs)) = locks.sending(&reg.vault_id) {
                        out["sending"] = json!({ "proposal": proposal, "since_secs": since_secs });
                    }
                    resp(200, out.to_string())
                }
            }
        }
        (Method::Get, "/api/vault/ledger") => {
            match query_param(query, "vault").and_then(|v| state.get(v)) {
                None => resp(404, json!({ "error": "no such vault" }).to_string()),
                Some(reg) => {
                    settle_mined_sends(locks, cfg, &reg);
                    let entries = sent_proposals(cfg, &reg.vault_id);
                    // #575: each entry with who approved it, read by the one rule (history as recorded).
                    let basis = vote_basis_for(&cfg.vaults_dir, &reg);
                    let views: Vec<_> = entries.iter().map(|p| p.view(&basis.as_basis())).collect();
                    resp(200, json!({ "entries": views }).to_string())
                }
            }
        }
        (Method::Get, "/api/vault/ledger.csv") => {
            match query_param(query, "vault").and_then(|v| state.get(v)) {
                None => resp(404, json!({ "error": "no such vault" }).to_string()),
                // The body is CSV; it is served with the default JSON content-type, so the browser
                // client downloads it as a blob (it sets the filename/type). Keeps the router simple.
                Some(reg) => {
                    settle_mined_sends(locks, cfg, &reg);
                    {
                        let basis = vote_basis_for(&cfg.vaults_dir, &reg);
                        resp(
                            200,
                            ledger_csv(&sent_proposals(cfg, &reg.vault_id), &basis.as_basis()),
                        )
                    }
                }
            }
        }
        (Method::Get, "/api/vault/members") => {
            match query_param(query, "vault").and_then(|v| state.get(v)) {
                None => resp(404, json!({ "error": "no such vault" }).to_string()),
                Some(reg) => {
                    let members = load_members(&cfg.vaults_dir, &reg.vault_id);
                    resp(200, json!({ "members": members }).to_string())
                }
            }
        }
        (Method::Post, "/api/vault/members") => {
            #[derive(Deserialize)]
            struct Req {
                vault: String,
                names: Vec<String>,
            }
            let req: Req = match serde_json::from_slice(body) {
                Ok(r) => r,
                Err(_) => return resp(400, json!({ "error": "invalid json" }).to_string()),
            };
            let reg = match state.get(&req.vault) {
                Some(r) => r,
                None => return resp(404, json!({ "error": "no such vault" }).to_string()),
            };
            // Write-ONCE, and now also behind the read key once a vault has one.
            //
            // The write-once rule is what actually protects this: it used to overwrite, so anyone
            // holding a vault id could replace the roster with names of their own and then vote as
            // them, which made the roster check on `handle_vote` cosmetic (#288). The roster is
            // decided by the DKG and never changes wholesale afterwards - later edits go one seat
            // at a time through /members/rename. A repeat of the SAME list is accepted because
            // that is the real flow: at DKG completion every device posts it.
            //
            // THE GATE HERE IS BELT-AND-BRACES, NOT A HOLE BEING CLOSED, and saying so matters so
            // nobody reads this as the fix for something. What remains without it is a race of
            // milliseconds during the ceremony, against someone who would need the vault id from
            // INSIDE that ceremony to use it. The gate costs one line, because `read_authorized`
            // already answers "open while unmigrated" - which is also what keeps vault creation
            // working, since the roster is claimed BEFORE the creator registers the read key.
            if !read_authorized(&cfg.vaults_dir, &reg, read_token) {
                return read_refusal(
                    cfg,
                    &reg,
                    "this vault's roster is set; changing it requires its read key",
                );
            }
            if !orchestrator::helper::roster_fits(&reg, &req.names) {
                return coded(
                    400,
                    "roster_invalid",
                    "a roster has one distinct name for each seat",
                );
            }
            match claim_members(&cfg.vaults_dir, &reg.vault_id, &req.names) {
                Ok(RosterWrite::Claimed) | Ok(RosterWrite::Unchanged) => {
                    resp(200, json!({ "members": req.names }).to_string())
                }
                Ok(RosterWrite::Refused) => resp(
                    409,
                    json!({
                        "error": "this vault already has a roster",
                        "detail": "The member list is set once, by the DKG. Rename a single seat instead."
                    })
                    .to_string(),
                ),
                Err(e) => resp(502, json!({ "error": e.to_string() }).to_string()),
            }
        }
        (Method::Post, "/api/vault/members/rename") => {
            // Rename ONE seat (the caller's own), migrating the name across every proposal's votes so
            // a rename never leaves a "ghost" approver under the old name. A 400 carries the reason
            // (unknown seat / name taken / empty) so the UI can show it.
            #[derive(Deserialize)]
            struct Req {
                vault: String,
                old: String,
                new: String,
                /// The signed-write envelope (#288 / ADR-0011). Required once the vault has any
                /// registered write key.
                #[serde(default)]
                seat: Option<u16>,
                #[serde(default)]
                ts: Option<i64>,
                #[serde(default)]
                nonce: Option<String>,
                #[serde(default)]
                sig: Option<String>,
            }
            let req: Req = match serde_json::from_slice(body) {
                Ok(r) => r,
                Err(_) => return resp(400, json!({ "error": "invalid json" }).to_string()),
            };
            let reg = match state.get(&req.vault) {
                Some(r) => r,
                None => return resp(404, json!({ "error": "no such vault" }).to_string()),
            };
            // #288: renaming a seat you do not own is the hijack - rename someone else's seat away,
            // rename yours into theirs, and their future approvals dedup into yours. The "only your
            // own seat" rule lived ONLY in the client, which is not a rule. The signature binds
            // `old\0new`, so it cannot be replayed onto a different pair.
            //
            // A valid signature proves WHO asked, not WHOSE seat it is, so the gate also checks that
            // the seat which signed holds the name being changed. This handler was the only one
            // that did, in a copy of its own; the check lives in the shared gate since #568.
            let target = format!("{}\0{}", req.old, req.new);
            let old = match gate_write(
                cfg,
                &reg,
                WriteAction::Rename,
                &target,
                Some(&req.old),
                req.seat,
                req.ts,
                req.nonce.clone(),
                req.sig.clone(),
                "this vault requires a signed rename",
            ) {
                Ok(proven) => proven.unwrap_or_else(|| req.old.clone()),
                Err(refused) => return refused,
            };
            match rename_member(&cfg.vaults_dir, &reg.vault_id, &old, &req.new, now_unix()) {
                Ok(members) => resp(200, json!({ "members": members }).to_string()),
                Err(e) => resp(400, json!({ "error": e.to_string() }).to_string()),
            }
        }
        (Method::Post, "/api/vault/payroll") => handle_create_payroll(state, cfg, body),
        (Method::Post, "/api/vault/proposals") => handle_create_proposal(state, cfg, body),
        (Method::Post, vp) if vp.starts_with("/api/vault/proposals/") => {
            if is_send_path(vp) {
                handle_proposal_send(state, cfg, locks, vp, body)
            } else {
                handle_vote(state, cfg, vp, body)
            }
        }
        // `POST /api/vault/send` is REMOVED (#387). It opened a FROST ceremony to an arbitrary
        // destination with no proposal, no approval and no roster check - an outsider who knew a
        // vault id could make the helper build+prove a PCZT to their own address and solicit
        // signatures in the vault's real room. No client ever used it (the app sends only approved
        // proposals via `/api/vault/proposals/{id}/send`, which refuses non-`ready`), so it was a
        // pure governance-bypass surface. It now falls through to the 404 below.
        _ => resp(404, json!({ "error": "not found" }).to_string()),
    }
}

/// Removes a per-send scratch directory when it goes out of scope, whatever the outcome. Kept as a
/// guard rather than a call at each exit so an early `return` or a panic cannot leave a payroll's
/// beneficiary list sitting on the durable volume (#297).
struct ScratchDir(String);

impl Drop for ScratchDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Remove every `<vault>/send-work` under `vaults_dir`, returning how many were removed.
///
/// This deletes from the volume that holds the vaults' ONLY copy of their registration, wallet,
/// proposals, roster and ceremony trail, so it is written to be impossible to widen by accident:
///
/// 1. It only ever removes a directory named exactly `send-work`.
/// 2. Only one level under `vaults_dir`. It never recurses looking for more.
/// 3. Only when the parent **proves it is a vault** by holding `registration.json`. `vaults_dir`
///    comes from an environment variable with a default, so a misconfigured or unset value would
///    otherwise point this at an unrelated tree; with this check such a directory has no vaults in
///    it and the sweep does nothing at all.
/// 4. It names every directory it removes on stderr, so the deploy log is the record of what went.
///
/// Nothing of account lives in a scratch dir: a send's txid is in the proposal record and in
/// `ceremonies.jsonl`, and a send's proven and signed transactions are not kept here at all.
fn sweep_send_work(vaults_dir: &std::path::Path) -> usize {
    let Ok(entries) = std::fs::read_dir(vaults_dir) else {
        return 0; // no volume yet (first boot) - nothing to sweep
    };
    let mut n = 0;
    for e in entries.flatten() {
        let vault = e.path();
        // A directory that cannot show a registration is not a vault, and we do not touch it -
        // including a vault whose registration is already missing, which is broken in a way a
        // delete would only make harder to diagnose.
        if !vault.join("registration.json").is_file() {
            continue;
        }
        let scratch = vault.join("send-work");
        if scratch.is_dir() {
            match std::fs::remove_dir_all(&scratch) {
                Ok(()) => {
                    eprintln!("swept scratch dir: {}", scratch.display());
                    n += 1;
                }
                Err(err) => eprintln!("could not sweep {}: {err}", scratch.display()),
            }
        }
    }
    n
}

/// Available memory in MiB parsed from a `/proc/meminfo` string (its `MemAvailable:` line), or None.
/// Pure, so it is unit-testable without touching the filesystem.
fn parse_mem_available_mb(meminfo: &str) -> Option<u64> {
    for line in meminfo.lines() {
        if let Some(rest) = line.strip_prefix("MemAvailable:") {
            let kb: u64 = rest.split_whitespace().next()?.parse().ok()?;
            return Some(kb / 1024);
        }
    }
    None
}

fn available_mem_mb() -> Option<u64> {
    std::fs::read_to_string("/proc/meminfo")
        .ok()
        .and_then(|s| parse_mem_available_mb(&s))
}

/// Opt-in pre-prove capacity guard (#135). Proving a PCZT (Halo2) is RAM-heavy; on a small instance
/// a prove can OOM mid-send, killing the container and returning an ambiguous platform 502. When
/// `MIN_PROVE_MB` is set and MemAvailable is below it, refuse the prove up front with a clean 503
/// (before ANY tx work), so the money path fails fast and unambiguously instead of crashing. Disabled
/// by default (unset/0) so behavior is unchanged until the instance is sized and the threshold tuned.
fn over_capacity() -> bool {
    let min: u64 = std::env::var("MIN_PROVE_MB")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    if min == 0 {
        return false;
    }
    // Can't read memory (non-Linux/dev): don't block.
    available_mem_mb().map(|avail| avail < min).unwrap_or(false)
}

/// Architecture-B send: the helper builds/proves the PCZT for the vault's own spend, publishes a
/// signing request into the vault's relay room, waits for the **browsers'** aggregate FROST
/// signature, injects it, and broadcasts. It never sees a share. Every
/// caller-fixable rejection (bad json, unknown vault, bad destination/amount) is decided BEFORE
/// the engine runs, so those branches are unit-testable; only the happy path touches the tooling
/// and the relay.
/// Ask the wallet whether the vault can actually pay `plan`, and turn a "no" into an answer a
/// person can act on.
///
/// This is the gate the product was missing. A payroll was created, approved by two people and
/// signed by both before the engine refused it for want of 4,000 zatoshi - a refusal that could
/// have been had in one second, from the same wallet, before anyone was asked for anything. The
/// check touches no share, opens no room and asks nobody's attention.
///
/// `Ok(None)` means it can be paid. `Ok(Some(resp))` is the refusal to return, with both figures.
/// An `Err` here is NOT a funding answer (a missing binary, a broken wallet); the caller decides
/// whether to fail closed or carry on, and this function never guesses.
fn refuse_if_unfunded(
    cfg: &HelperConfig,
    reg: &orchestrator::helper::VaultRegistration,
    plan: &SpendPlan,
) -> Result<Option<Resp>, String> {
    // First, the certain answer that needs no parsing at all: if the AMOUNT alone already exceeds
    // what the vault can spend, no fee could rescue it. This layer exists because the parsing one
    // failed in production - it knew only one of the engine's two error shapes, so an unfundable
    // payment sailed through while the equivalent payroll was refused. A gate whose correctness
    // depends on matching a string should never be the only gate.
    let wanted: u64 = match plan {
        SpendPlan::Payment { value_zat, .. } => *value_zat,
        SpendPlan::Payroll { lines } => lines.iter().map(|l| l.value_zat).sum(),
    };
    if let Ok(b) = vault_balance(cfg, reg) {
        let spendable = b.shielded_spendable_zat;
        if wanted > spendable {
            return Ok(Some(resp(
                422,
                json!({
                    "error": "insufficient funds",
                    "available_zat": spendable,
                    "required_zat": wanted,
                    "short_zat": wanted.saturating_sub(spendable),
                    "detail": format!(
                        "the vault can spend {spendable} zatoshi and this asks for {wanted}, before any network fee"
                    ),
                })
                .to_string(),
            )));
        }
    }

    let work_dir = format!("{}/{}/send-work", cfg.vaults_dir.display(), reg.vault_id);
    if std::fs::create_dir_all(&work_dir).is_err() {
        return Err("could not prepare the work directory".into());
    }
    // Same durable volume, same rule: the probe builds a real unproven PCZT for the real plan, so
    // it holds the real destinations. Wipe it whatever happens (#297).
    let _scratch = ScratchDir(work_dir.clone());
    let sc = send_config_for(cfg, reg, work_dir);
    // #821. How large a transaction this vault can still sign depends on how many devices its send is
    // sealed to: the devices on record or the seats still to register, whichever is more.
    let devices = orchestrator::helper::sealing_devices_upper_bound(
        &cfg.vaults_dir,
        &reg.vault_id,
        reg.total,
    );
    match funding_check(&sc, plan, devices) {
        Ok(f) => Ok(funding_answer(f, plan)),
        Err(e) => Err(e.to_string()),
    }
}

/// The refusal a funding answer becomes, or `None` when the vault can pay `plan`. Its own function
/// so every answer, the size refusal (#821) included, is pinned without a real wallet.
fn funding_answer(f: Funding, plan: &SpendPlan) -> Option<Resp> {
    match f {
    Funding::Ok => None,
            // #427. The vault HOLDS the money; it just cannot move it in one payment, because the
            // amount needs notes from both shielded pools and the signing bridge refuses to sign such a
            // transaction. 422 like the shortfall, because the request is well-formed and cannot be
            // satisfied - but with its own error code and its own remedy, since "you are short" would
            // send a member hunting for funds they already have.
            //
            // This refusal used to arrive at the SEND, after the proposal existed and the quorum had
            // approved it. Here it arrives while the proposal is being created.
            Funding::CrossesPools => Some(resp(
                422,
                json!({
                    "error": "crosses shielded pools",
                    "detail": "the vault holds this amount, but split across two shielded pools, and one payment can only draw on one of them. Send it as two smaller payments, or consolidate the vault first.",
                })
                .to_string(),
            )),
            // #821. Built, and too large for the devices to be asked to sign: its signing request would not
            // fit the one relay message it crosses as. Refused while it is being created, not after the
            // quorum approved it, which is where it used to die.
            // #1053. The wallet library refused a line's address for its expiry. 422: well formed,
            // and cannot be paid as it is; the remedy is a current address from the recipient.
            Funding::DestinationExpired(d) => Some(resp(
                422,
                orchestrator::send::destination_expired_body(
                    d,
                    matches!(plan, SpendPlan::Payroll { .. }),
                )
                .to_string(),
            )),
            Funding::TooLarge { actions, max } => Some(too_many_actions_resp(
                orchestrator::net_send::TooLarge {
                    actions,
                    max,
                    payroll: matches!(plan, SpendPlan::Payroll { .. }),
                },
            )),
            Funding::Short {
                available,
                required,
            } => Some(resp(
                422,
                json!({
                    "error": "insufficient funds",
                    "available_zat": available,
                    "required_zat": required,
                    "short_zat": required.saturating_sub(available),
                    "detail": format!(
                        "the vault holds {available} zatoshi and this needs {required} (amount plus the network fee)"
                    ),
                })
                .to_string(),
            )),
    }
}

/// The code of the size refusal (#821). The app matches it exactly, and reads it from here in a test
/// (`ui/src/too-large.test.ts`), so the two cannot drift apart.
const TOO_MANY_ACTIONS: &str = "too many actions";

/// The answer to a payment or payroll too large to be signed in one request (#821), wherever it is
/// found: at creation, at the send's last gate, or inside the send before the request is published.
/// 422 like the other "well-formed and cannot be satisfied" answers, with the two numbers the app
/// words its own message from (`actions`, `max_actions`) and which remedy applies (`plan`).
fn too_many_actions_resp(t: orchestrator::net_send::TooLarge) -> Resp {
    let plan = if t.payroll { "payroll" } else { "payment" };
    resp(
        422,
        json!({
            "error": TOO_MANY_ACTIONS,
            "actions": t.actions,
            "max_actions": t.max,
            "plan": plan,
            "detail": format!(
                "this {plan} needs {} parts and one transaction can carry at most {}",
                t.actions, t.max
            ),
        })
        .to_string(),
    )
}

/// WHAT THE GATE PROVED, besides the name: `signed` is true only when a seat's signature was checked
/// and accepted. `Ok` also comes back for an open vault, which proves nothing; a caller that needs
/// to know the difference (the send, to decide whether its request may go out in clear text) asks
/// here instead of working it out from a second look at the registry.
struct Gated {
    name: Option<String>,
    signed: bool,
    /// The seat the signature proved, and the signed write itself (#575): what a vote records so it
    /// counts once the vault requires signatures. `None` on an open vault.
    seat: Option<u16>,
    proof: Option<VoteProof>,
}

/// [`gate_write_checked`] for the writes that only need the name to record.
#[allow(clippy::too_many_arguments)]
fn gate_write(
    cfg: &HelperConfig,
    reg: &VaultRegistration,
    action: WriteAction,
    target: &str,
    acts_as: Option<&str>,
    seat: Option<u16>,
    ts: Option<i64>,
    nonce: Option<String>,
    sig: Option<String>,
    refusal: &'static str,
) -> Result<Option<String>, Resp> {
    gate_write_checked(
        cfg, reg, action, target, acts_as, seat, ts, nonce, sig, refusal,
    )
    .map(|gated| gated.name)
}

/// The #288 gate, in ONE place (ADR-0011).
///
/// Returns `Some(refusal)` when the write must not proceed, `None` when it may. Five handlers need
/// this - vote, rename, propose, payroll, send. The first two kept their own copies of the same
/// twenty lines until #568, which is how the rename came to check something the vote did not. It is
/// the shape behind #424, #425 and #439 as well: one rule, several implementations, and only some
/// of them updated. Every handler goes through this function now.
///
/// The per-vault shape is deliberate (ADR-0011 D5). A vault where no device has registered a write
/// key stays open, because every vault that existed when this shipped was in that state and
/// requiring proof on day one would have frozen all of them. The gate turns on for a vault the
/// moment one of its devices unlocks.
///
/// The nonce is burned on success BEFORE the caller applies anything: a crash between the two must
/// not leave a replayable signature, and re-applying an idempotent write is harmless where replaying
/// one is not.
///
/// `acts_as` is the NAME the write will be recorded under, when it records one (#568). A valid
/// signature proves who asked, not whose name they may use: the name is not in the signed bytes of a
/// vote, and in a proposal it is whatever the signer chose to sign. So a member signed correctly for
/// their own seat and the write landed under another member's name - one person took a 2-of-2
/// proposal to `ready` alone. The rename had this check and the other three writes did not, because
/// the rename kept its own copy of this gate. There is one copy now, and the binding is in it.
///
/// A refused binding burns no nonce: refusing is not an accepted write.
///
/// WHAT COMES BACK IS THE NAME TO RECORD. On a proven write that is the roster's own spelling of
/// the seat's name, never the request's. The first version of this fix compared the trimmed name
/// and then let the handler record the untrimmed one, so `"alice "` passed as alice, was stored as
/// `"alice "`, and her later vote as `alice` was a second approval: one member at quorum again, by
/// a trailing space. Checking one string and recording another is the defect this function exists
/// to end, so the string it checked is the only one it hands back.
///
/// `Ok(None)` means there is no proven name: the vault is open (ADR-0011 D5) or the write records
/// none. The caller then records what it always did.
#[allow(clippy::too_many_arguments)]
fn gate_write_checked(
    cfg: &HelperConfig,
    reg: &VaultRegistration,
    action: WriteAction,
    target: &str,
    acts_as: Option<&str>,
    seat: Option<u16>,
    ts: Option<i64>,
    nonce: Option<String>,
    sig: Option<String>,
    refusal: &'static str,
) -> Result<Gated, Resp> {
    // One decision, in one place: open, gated, or unreadable. An unreadable registry refuses the write:
    // reading it as "no write keys" would open the gate exactly for the vault whose keys it holds.
    let vault = reg.vault_id.as_str();
    let write_keys = match orchestrator::helper::write_gate(&cfg.vaults_dir, reg) {
        WriteGate::Closed => return Err(coded(401, "vault_closed", VAULT_CLOSED_TEXT)),
        WriteGate::Open => {
            // open vault (D5)
            return Ok(Gated {
                name: None,
                signed: false,
                seat: None,
                proof: None,
            });
        }
        WriteGate::Keys(keys) => keys,
        WriteGate::Unreadable(why) => {
            return Err(registry_unreadable(vault, &why, "write refused"));
        }
    };
    let (Some(seat), Some(ts), Some(nonce), Some(sig)) = (seat, ts, nonce, sig) else {
        return Err(resp(401, json!({ "error": refusal }).to_string()));
    };
    let w = SignedWrite {
        seat,
        ts,
        nonce,
        sig,
    };
    let seen = |n: &str| orchestrator::helper::write_nonce_seen(&cfg.vaults_dir, vault, n);
    match authorize_write(&write_keys, vault, action, target, &w, now_ms(), seen) {
        WriteAuth::Authorized { seat } => {
            let recorded = match acts_as {
                None => None,
                Some(claimed) => {
                    let roster = load_members(&cfg.vaults_dir, vault);
                    // Compared trimmed, because the device signs the trimmed name. Recorded from
                    // the ROSTER, so the comparison's tolerance never reaches the record.
                    let claimed = claimed.trim();
                    if !seat_acts_as(&roster, seat, claimed) {
                        eprintln!(
                            "vault {}: seat {seat} tried to {} as {claimed:?}, which is not its own",
                            orchestrator::helper::short_id(vault),
                            action.tag()
                        );
                        return Err(resp(
                            403,
                            json!({ "error": not_your_seat(action) }).to_string(),
                        ));
                    }
                    seat_holder(&roster, seat).map(str::to_string)
                }
            };
            let _ = orchestrator::helper::burn_write_nonce(&cfg.vaults_dir, vault, &w.nonce);
            Ok(Gated {
                name: recorded,
                signed: true,
                seat: Some(seat),
                proof: Some(VoteProof {
                    action: action.tag().to_string(),
                    target: target.to_string(),
                    ts: w.ts,
                    nonce: w.nonce.clone(),
                    sig: w.sig.clone(),
                }),
            })
        }
        // unreachable: keys were non-empty
        WriteAuth::Open => Ok(Gated {
            name: None,
            signed: false,
            seat: None,
            proof: None,
        }),
        WriteAuth::Refused(why) => {
            eprintln!(
                "vault {}: refused a write ({why:?})",
                orchestrator::helper::short_id(vault)
            );
            let error = if why == WriteRefusal::Stale {
                STALE_WRITE_TEXT
            } else {
                "signature required"
            };
            Err(resp(401, json!({ "error": error }).to_string()))
        }
    }
}

/// The vote a gated write records (#575). Proven: the seat the signature proved, the roster's
/// spelling of its name, and the signed write. Unproven (an open vault): the one seat under the name,
/// or the seat the request names when it holds that name; a name held by several seats with no seat
/// named is refused rather than guessed, so a resent click cannot count twice.
fn vote_of(
    roster: &[String],
    gated: Gated,
    name: &str,
    claimed_seat: Option<u16>,
    approve: bool,
) -> Result<Vote, Resp> {
    if let (true, Some(seat)) = (gated.signed, gated.seat) {
        return Ok(Vote {
            seat,
            name: gated.name.unwrap_or_else(|| name.to_string()),
            approve,
            proof: gated.proof,
            carried: false,
        });
    }
    match unsigned_seat(roster, name, claimed_seat) {
        Ok(seat) => Ok(Vote {
            seat,
            name: seat_holder(roster, seat).unwrap_or(name).to_string(),
            approve,
            proof: None,
            carried: false,
        }),
        Err(SeatError::Ambiguous) => Err(coded(
            400,
            "seat_required",
            "More than one member has this name, so the vote must say which seat it is for. Unlock the vault on this device and try again.",
        )),
        Err(SeatError::NotThisSeat) => Err(resp(
            403,
            json!({ "error": "you can only vote for your own seat" }).to_string(),
        )),
        Err(SeatError::NotAMember) => Err(resp(
            403,
            json!({ "error": "not a member of this vault" }).to_string(),
        )),
    }
}

/// What a member is told when their seat does not hold the name the write carries.
fn not_your_seat(action: WriteAction) -> &'static str {
    match action {
        WriteAction::Approve | WriteAction::Refuse => "you can only vote for your own seat",
        WriteAction::Rename => "you can only rename your own seat",
        WriteAction::Propose => "you can only propose under your own name",
        // A send records no name, so it never asks. Spelled out so a new action cannot be added
        // without deciding what it says.
        WriteAction::Send => "you can only send from your own seat",
    }
}

/// The most the operator can let a send wait for the quorum, in polls (about a second each): twice
/// the default.
const MAX_POLLS_CEILING: u32 = orchestrator::epoch::CEREMONY_MAX_POLLS;
// The number helper-server/CHANGELOG.md states. Checked when the code is built, so a larger one does
// not compile.
const _: () = assert!(MAX_POLLS_CEILING <= 600);

/// The fewest polls the operator can set. A ceremony over the public relay took more than two
/// minutes in 2026-08 (docs/CLAIMS.md), so a smaller number would end honest sends before the
/// devices answer. The devices keep their consent for ten minutes, so the ceiling is the other
/// side of the same window.
const MIN_POLLS_FLOOR: u32 = 120;

/// How long a send waits for the devices' signatures, in polls of about a second each, from
/// `KONCLAVE_SEND_MAX_POLLS`: the operator's setting, never a request's. Unset is the default.
/// Between the floor and the ceiling is taken as written. Above the ceiling is the ceiling, however
/// large the number. Anything else (below the floor, zero, a sign, a fraction, text) is the default.
/// The second value says why a given value was not taken as written.
fn send_polls_from(raw: Option<&str>) -> (u32, Option<&'static str>) {
    let default = orchestrator::helper::DEFAULT_SEND_MAX_POLLS;
    let Some(raw) = raw else {
        return (default, None);
    };
    let digits = raw.trim();
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return (default, Some("not a whole number, so the default is used"));
    }
    // A number too long for u64 is still a number above the ceiling.
    let n = digits.parse::<u64>().unwrap_or(u64::MAX);
    if n > u64::from(MAX_POLLS_CEILING) {
        (
            MAX_POLLS_CEILING,
            Some("above the ceiling, so the ceiling is used"),
        )
    } else if n < u64::from(MIN_POLLS_FLOOR) {
        (default, Some("below the floor, so the default is used"))
    } else {
        (n as u32, None)
    }
}

/// Execute a READY proposal over Architecture B: build the PCZT for the proposal's payment, run the
/// browser ceremony over the relay, and broadcast. On a broadcast the
/// proposal is marked `sent` with its txid.
///
/// SECURITY (audit): `ready` is advisory (the approval votes are social, unauthenticated). The
/// money gate is the ceremony itself, which needs the real quorum of browser shares to produce a
/// valid signature, so a forged "ready" cannot move funds on its own. Non-ready proposals are
/// refused (409); a broadcast is always explicit (`dry_run` must be `false`).
fn handle_proposal_send(
    state: &HelperState,
    cfg: &HelperConfig,
    locks: &concurrency::VaultLocks,
    path: &str,
    body: &[u8],
) -> Resp {
    let id = path
        .trim_start_matches("/api/vault/proposals/")
        .trim_end_matches("/send");
    #[derive(Deserialize)]
    struct Req {
        vault: String,
        relay_base: String,
        room: String,
        /// Must be `false`: the hosted send runs no practice send. Absent is not taken for either.
        dry_run: Option<bool>,
        /// The signed-write envelope (#288 / ADR-0011 D2). Absent on a device with no registered
        /// write key, which a vault with no registered keys still accepts.
        seat: Option<u16>,
        ts: Option<i64>,
        nonce: Option<String>,
        sig: Option<String>,
    }
    let req: Req = match serde_json::from_slice(body) {
        Ok(r) => r,
        Err(_) => return resp(400, json!({ "error": "invalid json" }).to_string()),
    };
    // First of all: nothing below runs for a request that asks for a practice send, or does not say.
    // What comes back is what `send_proposal` needs, so this cannot be taken out and leave a call.
    let Some(asked) = Broadcast::asked(req.dry_run) else {
        return resp(400, json!({ "error": NO_DRY_RUN_TEXT }).to_string());
    };
    // #270: the relay is this coordinator's own, never the request's. The request used to name it,
    // and it went to `curl` unchecked: any URL fetched from the coordinator's network, and on a
    // vault where not every seat had registered a device key, the signing request - who the vault
    // pays and how much - sent in clear text to that address. First, before the vault, the gate or
    // the engine: a send to anywhere else is refused for what it is.
    let relay = match configured_relay(&req.relay_base, &cfg.relays) {
        Ok(relay) => relay,
        Err(why) => {
            let status = match why {
                RelayRefusal::NoneConfigured => 503,
                RelayRefusal::NotOurs => 400,
            };
            return resp(status, json!({ "error": why.message() }).to_string());
        }
    };
    if !valid_room(&req.room) {
        return resp(
            400,
            json!({ "error": "the room must be 1 to 64 letters, digits, '-' or '_'" }).to_string(),
        );
    }
    let reg = match state.get(&req.vault) {
        Some(r) => r,
        None => return resp(404, json!({ "error": "no such vault" }).to_string()),
    };
    // #288's second half. Until now this endpoint checked only that the proposal was `ready`, so a
    // vault id was enough to fire the broadcast of an already-approved payment from outside the room.
    // The funds go where the quorum decided either way - what was open is the deliberate human
    // confirm the money gate is built on, and firing it is not a stranger's to do.
    //
    // Bound to the proposal id, so a signature for one send cannot fire another.
    let gated = match gate_write_checked(
        cfg,
        &reg,
        WriteAction::Send,
        id,
        None, // a send records no name
        req.seat,
        req.ts,
        req.nonce.clone(),
        req.sig.clone(),
        "this vault requires a signed send",
    ) {
        Ok(gated) => gated,
        Err(refused) => return refused,
    };
    let now = now_unix();
    let p = match load_proposal(&cfg.vaults_dir, &req.vault, id, now) {
        Some(p) => p,
        None => return resp(404, json!({ "error": "no such proposal" }).to_string()),
    };
    // The proposal was authorized under `req.vault`, and its record is keyed by its own vault: they
    // must be the same one, as a rule and not a habit.
    if p.vault_id != reg.vault_id {
        return resp(404, json!({ "error": "no such proposal" }).to_string());
    }
    // A payroll spends to N beneficiaries in one tx; a payment spends to one. Re-validate each
    // destination + amount at execution time (defence in depth) before building the plan. A plan
    // that does not validate is refused by the gate below, AFTER an earlier attempt has been settled
    // and the state checked - not before, or a payment already made could never be recorded.
    let plan = send_plan_for(cfg, &p);
    let work_dir = format!("{}/{}/send-work", cfg.vaults_dir.display(), reg.vault_id);
    let _scratch = ScratchDir(work_dir.clone());
    let sc = send_config_for(cfg, &reg, work_dir);
    // The request is SEALED to the registered device pubkeys (#63) ONLY once EVERY seat has
    // registered - otherwise a device that has not registered yet would get no box and be locked out
    // of its own vault. Until then (and for legacy 0-total vaults) the request stays plaintext, so
    // the rollout never breaks a live vault. A device registers on unlock, so a vault converges to
    // sealed as its members open it on a build that registers.
    let registered = match orchestrator::helper::load_device_records(&cfg.vaults_dir, &reg.vault_id)
    {
        Ok(registered) => registered,
        Err(why) => return registry_unreadable(&reg.vault_id, &why, "send refused"),
    };
    // Who it is sealed to, and whether it may go out in clear text at all, is `request_recipients`'s
    // to say. A refusal waits for the gate below: an earlier attempt is settled first.
    let recipients = recipients_for(&reg, &registered, gated.signed);
    let steps = LiveSend {
        sc: &sc,
        plan: plan.as_ref().ok(),
        relay_base: relay,
        room: &req.room,
        recipients: &recipients,
        max_polls: cfg.send_max_polls,
        vault_id: &reg.vault_id,
        vaults_dir: &cfg.vaults_dir,
        clock: cfg.clock,
    };
    // Everything that decides whether a transaction may leave - settling an earlier attempt, the
    // record that comes before the broadcast, the broadcast itself - is `send_proposal`'s, in the
    // orchestrator. This function authenticates, validates and maps the answer. It does not broadcast.
    // Armed inside the preflight, once everything that can refuse the send has passed, and dropped when
    // this function returns: readers are told a send is in progress only for a send that is. The
    // proposal's own id, not the path's.
    let proposal_id = p.id.clone();
    let payroll = matches!(plan, Ok(SpendPlan::Payroll { .. }));
    let sending: std::cell::RefCell<Option<concurrency::SendingMark<'_>>> =
        std::cell::RefCell::new(None);
    let result = send_proposal(&cfg.vaults_dir, p, asked, &steps, |_| {
        let plan = match &plan {
            Ok(plan) => plan,
            Err(refused) => return Err(resp(refused.status, refused.body.clone())),
        };
        // The request would have to be published unsealed and no seat signed this send.
        if recipients.is_err() {
            eprintln!(
                "vault {}: a send was refused: nothing seals its request and no seat signed it",
                orchestrator::helper::short_id(&reg.vault_id)
            );
            return Err(resp(
                409,
                json!({ "error": UNSEALED_SEND_TEXT }).to_string(),
            ));
        }
        // A key in the list that cannot be sealed to would fail this send after its transaction had
        // been built and proved. Say so before the engine is touched.
        if let Ok(list) = &recipients {
            if list
                .iter()
                .any(|key| !orchestrator::helper::device_key_usable(key))
            {
                eprintln!(
                    "vault {}: a send was refused: its device list holds a key that cannot be sealed to",
                    orchestrator::helper::short_id(&reg.vault_id)
                );
                return Err(resp(
                    409,
                    json!({ "error": DEVICE_LIST_UNUSABLE_TEXT }).to_string(),
                ));
            }
        }
        // Capacity guard (#135): refuse a memory-heavy prove up front when the instance is low.
        if over_capacity() {
            return Err(resp(
                503,
                json!({ "error": "coordinator over capacity, retry in a moment" }).to_string(),
            ));
        }
        // Last gate before the room opens. The build would refuse this too, but as a 502 "send
        // failed" - and by then every device has been asked to sign. Asking here turns the same
        // refusal into two figures and leaves the ceremony untouched. Funds can leave between
        // approval and send, so this is not redundant with the check at creation.
        match refuse_if_unfunded(cfg, &reg, plan) {
            Ok(Some(r)) => Err(r),
            // Ok(None): funded. Err: an unrelated fault must not block a send the vault could make.
            Ok(None) | Err(_) => {
                *sending.borrow_mut() = Some(locks.mark_sending(&reg.vault_id, &proposal_id));
                Ok(())
            }
        }
    });
    send_result_resp(payroll, result)
}

/// The plan a proposal spends, each destination and amount validated again at execution time.
fn send_plan_for(cfg: &HelperConfig, p: &HelperProposal) -> Result<SpendPlan, Resp> {
    if p.kind == "payroll" {
        let mut dests = Vec::with_capacity(p.lines.len());
        for l in &p.lines {
            if let Err(e) = payment_plan(&l.to, l.amount_zat, l.memo.clone(), cfg.network_type()) {
                return Err(resp(
                    400,
                    json!({ "error": e.to_string(), "reason": e.reason() }).to_string(),
                ));
            }
            dests.push(PayrollDest {
                address: l.to.clone(),
                value_zat: l.amount_zat,
                memo: l.memo.clone(),
            });
        }
        Ok(SpendPlan::Payroll { lines: dests })
    } else {
        payment_plan(&p.to, p.amount_zat, p.memo.clone(), cfg.network_type()).map_err(|e| {
            resp(
                400,
                json!({ "error": e.to_string(), "reason": e.reason() }).to_string(),
            )
        })
    }
}

/// Before a vault's proposals or ledger are read, promote to `sent` any proposal whose recorded send
/// is mined (see `promote_mined_attempts`). It reads each send record and its proposal, and the
/// wallet at most once per window per vault while a payment that can still be mined is held.
///
/// A read no longer holds the vault's lock, so this takes the write lock and then the wallet lock
/// with `try`: if a send, a vote or another settle has either, it does nothing - and does not stamp
/// the window (`promote_mined_attempts` stamps only once it runs) - and the next read settles.
fn settle_mined_sends(
    locks: &concurrency::VaultLocks,
    cfg: &HelperConfig,
    reg: &VaultRegistration,
) {
    let write = locks.for_vault(&reg.vault_id);
    let Some(_write) = concurrency::try_acquire(&write) else {
        return;
    };
    let wallet = locks.wallet_for_vault(&reg.vault_id);
    let Some(_wallet) = concurrency::try_acquire(&wallet) else {
        return;
    };
    promote_mined_attempts(&cfg.vaults_dir, &reg.vault_id, || {
        orchestrator::wallet::list_confirmed_txids(&cfg.devtool, &reg.wallet_dir)
    });
}

/// What a member is told when a send that no seat signed would have to be published unsealed. Short,
/// and clear of the screen's keywords (`send_error_texts_stay_clear_of_the_screens_keywords`).
const UNSEALED_SEND_TEXT: &str =
    "this vault still has members whose devices are not registered; open it on a current build so a seat can sign the send";

/// What a caller is told when it asks the hosted send for a practice run, or does not say which it
/// wants. Short, and clear of the screen's keywords like the texts around it.
const NO_DRY_RUN_TEXT: &str =
    "this coordinator runs no practice send; ask for the send itself with dry_run set to false";

/// What a member is told when a send would have to be sealed to a device key that cannot be sealed
/// to. Short, and clear of the screen's keywords like the texts around it.
const DEVICE_LIST_UNUSABLE_TEXT: &str =
    "this vault's device list holds a key that cannot be used, so the send cannot be sealed; ask the operator to restore it";

/// What a member is told when the vault's device registry is there and cannot be read. Kept short and
/// clear of every keyword the web app turns into another message (`humanError`), like the send texts.
const REGISTRY_UNREADABLE_TEXT: &str =
    "this vault's device list cannot be read, so nothing can be changed until the operator restores it";

/// The 503 for an unreadable registry, and the line the operator reads in the log: the vault's
/// 8-character prefix only, and what was being refused.
fn registry_unreadable(
    vault: &str,
    why: &orchestrator::helper::RegistryUnreadable,
    what: &str,
) -> Resp {
    eprintln!(
        "vault {}: {what}: {}",
        orchestrator::helper::short_id(vault),
        orchestrator::helper::loggable(vault, &why.to_string())
    );
    resp(
        503,
        json!({ "error": REGISTRY_UNREADABLE_TEXT }).to_string(),
    )
}

/// The 8-character prefixes of the vaults whose `read-key.json` is there and is not a key, for the
/// boot log: each of them refuses every read until the operator restores the file.
fn unreadable_read_keys(vaults_dir: &std::path::Path) -> Vec<String> {
    std::fs::read_dir(vaults_dir)
        .map(|dirs| {
            dirs.flatten()
                .filter(|e| e.path().is_dir())
                .filter_map(|e| {
                    let vault = e.file_name().to_string_lossy().into_owned();
                    matches!(
                        orchestrator::helper::read_key_state_on_disk(vaults_dir, &vault),
                        orchestrator::helper::ReadKey::Unreadable
                    )
                    .then(|| orchestrator::helper::short_id(&vault).to_string())
                })
                .collect()
        })
        .unwrap_or_default()
}

fn not_ready_resp(state: &str) -> Resp {
    resp(
        409,
        json!({ "error": "proposal is not ready to send", "state": state }).to_string(),
    )
}

// What the screen shows when a send did not finish cleanly: one set of texts for every path that
// sends, kept where the send record is. `send_error_texts_stay_clear_of_the_screens_keywords` pins it.
use orchestrator::send_record::{BROADCAST_TEXT, RECORD_TEXT, UNSETTLED_TEXT};

/// The one place a send's result becomes a status and a body.
/// `payroll` words an expired destination by its line (#1053).
fn send_result_resp(payroll: bool, result: SendResult<Resp>) -> Resp {
    match result {
        SendResult::Sent {
            txid,
            sighash,
            record_error,
        } => resp(
            200,
            json!({ "txid": txid, "dry_run": false, "sighash": sighash, "state": "sent",
                    "record_error": record_error })
            .to_string(),
        ),
        // An earlier attempt turned out to be mined: the payment is on the chain, and the screen
        // already treats a 200 with a txid as exactly that.
        SendResult::AlreadySent { txid, record_error } => resp(
            200,
            json!({ "txid": txid, "dry_run": false, "state": "sent",
                    "record_error": record_error })
            .to_string(),
        ),
        SendResult::NotReady { state } => not_ready_resp(&state),
        SendResult::Unsettled { .. } => resp(
            409,
            json!({ "error": UNSETTLED_TEXT, "state": "ready" }).to_string(),
        ),
        SendResult::Refused(r) => r,
        // The network upgrade overtook an earlier attempt: archived, nothing built. No `state`: the
        // app reads `state: ready` on an error as "it may be on the network", and here it cannot be
        // (the upgrade ended it) or was never built. `held_until` is when the wallet frees a
        // crossing's funds.
        SendResult::NeedsNewSignature { held_until } => resp(
            409,
            json!({ "error": orchestrator::epoch::needs_new_signature_text(held_until),
                    "reason": orchestrator::epoch::NEEDS_NEW_SIGNATURE_REASON,
                    "held_until": held_until })
            .to_string(),
        ),
        // The build hold and the post-build branch check: a refusal with a reason of its own, not an
        // engine failure. The app decides by `reason`; the text is only for a reader of the reply.
        SendResult::PrepareFailed(e) if orchestrator::epoch::refusal_of(&e).is_some() => {
            let kind = orchestrator::epoch::refusal_of(&e).expect("checked above");
            resp(
                409,
                json!({ "error": kind.text(), "reason": kind.reason() }).to_string(),
            )
        }
        // #821. The send counted the transaction again, or measured its signing request, and the
        // devices could not be asked to sign it. Nothing was published or broadcast; the same 422 as
        // at creation, not a 502 "send failed".
        SendResult::PrepareFailed(e) if orchestrator::net_send::TooLarge::of(&e).is_some() => {
            too_many_actions_resp(orchestrator::net_send::TooLarge::of(&e).expect("checked above"))
        }
        // #1053. The address expired between the proposal and the send, or will before this
        // transaction could be mined. Nothing was built for the devices, nothing was published.
        SendResult::PrepareFailed(e)
            if orchestrator::send::destination_expired_of(&e).is_some() =>
        {
            resp(
                422,
                orchestrator::send::destination_expired_body(
                    orchestrator::send::destination_expired_of(&e).expect("checked above"),
                    payroll,
                )
                .to_string(),
            )
        }
        SendResult::PrepareFailed(e) => resp(502, json!({ "error": e.to_string() }).to_string()),
        SendResult::RecordFailed(_) => resp(500, json!({ "error": RECORD_TEXT }).to_string()),
        SendResult::BroadcastFailed { txid, .. } => resp(
            502,
            json!({ "error": BROADCAST_TEXT, "txid": txid }).to_string(),
        ),
    }
}

/// The vault's confirmed, governed payments: proposals that reached the terminal `sent` state (each
/// carries its on-chain txid). This is the accounting ledger. Direct (non-proposal) sends are not
/// here; they live in the ceremony trail.
fn sent_proposals(cfg: &HelperConfig, vault: &str) -> Vec<HelperProposal> {
    list_proposals(&cfg.vaults_dir, vault, now_unix())
        .into_iter()
        .filter(|p| p.state == "sent")
        .collect()
}

/// A signed write whose time is too far from the coordinator's. Almost always a device clock.
const STALE_WRITE_TEXT: &str =
    "this action was signed at a time too far from now; check this device's clock and date, then try again";

/// The coordinator's clock in ms, the unit a signed write carries.
fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

/// Unix seconds now (0 if the clock is before the epoch, which never happens on a real host).
fn now_unix() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// A unique proposal id from the wall clock (nanosecond precision). Not attacker-controlled.
fn gen_proposal_id() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("p{nanos:x}")
}

/// Create a payment proposal on a browser-native vault. The destination + amount are validated
/// AUTHORITATIVELY (zcash_address decode + Orchard-pool + network, plus amount > 0) before anything
/// is stored, so a bad proposal is a 400. The proposer auto-approves (proposing implies approval).
/// The quorum comes from the VAULT (not the request), so it cannot be spoofed per-proposal.
fn handle_create_proposal(state: &HelperState, cfg: &HelperConfig, body: &[u8]) -> Resp {
    #[derive(Deserialize)]
    struct Req {
        vault: String,
        proposer: String,
        to: String,
        amount_zat: u64,
        memo: Option<String>,
        #[serde(default)]
        expiry_unix: u64,
        /// The signed-write envelope (#288 / ADR-0011 D2).
        seat: Option<u16>,
        ts: Option<i64>,
        nonce: Option<String>,
        sig: Option<String>,
    }
    let req: Req = match serde_json::from_slice(body) {
        Ok(r) => r,
        Err(_) => return resp(400, json!({ "error": "invalid json" }).to_string()),
    };
    if req.proposer.trim().is_empty() {
        return resp(400, json!({ "error": "proposer is required" }).to_string());
    }
    let reg = match state.get(&req.vault) {
        Some(r) => r,
        None => return resp(404, json!({ "error": "no such vault" }).to_string()),
    };
    // #288's second half. A vault id used to be enough to fill a vault's desk with proposals the
    // members then had to read and refuse. The signature covers the PROPOSER's name, and since #568
    // the gate also checks that the seat which signed holds that name. Until then this comment
    // claimed a device could not propose under another member's name, and nothing enforced it.
    // #575: with a roster, a proposer on no seat is refused, as a vote is: an approval on no seat
    // never counts, and a payment proposed under it would read as nobody's.
    let roster = load_members(&cfg.vaults_dir, &reg.vault_id);
    if !roster.is_empty() && !roster.iter().any(|m| same_member(m, req.proposer.trim())) {
        return resp(
            403,
            json!({ "error": "not a member of this vault" }).to_string(),
        );
    }
    let proposer_gate = match gate_write_checked(
        cfg,
        &reg,
        WriteAction::Propose,
        req.proposer.trim(),
        Some(req.proposer.trim()),
        req.seat,
        req.ts,
        req.nonce.clone(),
        req.sig.clone(),
        "this vault requires a signed proposal",
    ) {
        Ok(g) => g,
        Err(refused) => return refused,
    };
    // The proposer's own approval, recorded with its seat (and its signed write, when there was one).
    let proposer_vote = match vote_of(&roster, proposer_gate, req.proposer.trim(), req.seat, true) {
        Ok(v) => v,
        Err(refused) => return refused,
    };
    // The roster's spelling on a proven write, or of the one seat under the name; else the request's.
    let proposer = if proposer_vote.seat > 0 {
        proposer_vote.name.clone()
    } else {
        req.proposer.clone()
    };
    // Reuse the send-path validation (authoritative address + amount) so a proposal can only name a
    // destination the vault could actually pay.
    if let Err(e) = payment_plan(
        &req.to,
        req.amount_zat,
        req.memo.clone(),
        cfg.network_type(),
    ) {
        return resp(
            400,
            json!({ "error": e.to_string(), "reason": e.reason() }).to_string(),
        );
    }
    // The vault must be able to PAY it, not merely address it. Asked of the wallet, which is the
    // only thing that knows its own note selection, and asked HERE: before a single member is shown
    // a proposal to approve. The payroll that prompted this was created, approved by two people and
    // signed by both before the engine refused it for want of 4,000 zatoshi.
    match payment_plan(
        &req.to,
        req.amount_zat,
        req.memo.clone(),
        cfg.network_type(),
    ) {
        Ok(plan) => match refuse_if_unfunded(cfg, &reg, &plan) {
            Ok(Some(r)) => return r,
            Ok(None) => {}
            // Not a funding answer (a missing binary, an unreadable wallet). Fail OPEN rather than
            // block every proposal on an unrelated fault: a vault that cannot answer is not the
            // same as a vault that cannot pay, and the send path asks again anyway.
            Err(_) => {}
        },
        Err(e) => {
            return resp(
                400,
                json!({ "error": e.to_string(), "reason": e.reason() }).to_string(),
            )
        }
    }

    let now = now_unix();
    let mut p = HelperProposal {
        id: gen_proposal_id(),
        vault_id: reg.vault_id.clone(),
        kind: "payment".into(),
        to: req.to,
        amount_zat: req.amount_zat,
        memo: req.memo,
        title: None,
        lines: vec![],
        proposer: proposer.clone(),
        state: "pending".into(),
        approvals: vec![proposer],
        refusals: vec![],
        votes: vec![proposer_vote],
        threshold: reg.threshold,
        total: reg.total,
        created_at_unix: now,
        expiry_unix: req.expiry_unix,
        txid: None,
    };
    let basis = vote_basis_for(&cfg.vaults_dir, &reg);
    p.recompute_with(now, &basis.as_basis());
    match save_proposal(&cfg.vaults_dir, &p) {
        Ok(()) => resp(
            200,
            serde_json::to_string(&p.view(&basis.as_basis()).voted_only()).unwrap_or_default(),
        ),
        Err(e) => resp(502, json!({ "error": e.to_string() }).to_string()),
    }
}

/// Create a PAYROLL proposal: N beneficiaries paid in one private Orchard tx, approved once. Every
/// line's destination + amount is validated authoritatively before anything is stored, so a bad
/// line is a 400. The proposer auto-approves; the quorum comes from the vault. `amount_zat` records
/// the total. Execution (like a payment) is one FROST ceremony per real spend, in /net.
fn handle_create_payroll(state: &HelperState, cfg: &HelperConfig, body: &[u8]) -> Resp {
    #[derive(Deserialize)]
    struct Line {
        #[serde(default)]
        label: String,
        to: String,
        amount_zat: u64,
        memo: Option<String>,
    }
    #[derive(Deserialize)]
    struct Req {
        vault: String,
        proposer: String,
        lines: Vec<Line>,
        #[serde(default)]
        expiry_unix: u64,
        /// The payroll's name (#296). Display-only, not signed (#567).
        #[serde(default)]
        title: Option<String>,
        /// The signed-write envelope (#288 / ADR-0011 D2).
        seat: Option<u16>,
        ts: Option<i64>,
        nonce: Option<String>,
        sig: Option<String>,
    }
    let req: Req = match serde_json::from_slice(body) {
        Ok(r) => r,
        Err(_) => return resp(400, json!({ "error": "invalid json" }).to_string()),
    };
    if req.proposer.trim().is_empty() {
        return resp(400, json!({ "error": "proposer is required" }).to_string());
    }
    if req.lines.is_empty() {
        return resp(400, json!({ "error": "payroll has no lines" }).to_string());
    }
    let title = match orchestrator::helper::payroll_title(req.title.as_deref()) {
        Ok(t) => t,
        Err(e) => return resp(400, json!({ "error": e.to_string() }).to_string()),
    };
    let reg = match state.get(&req.vault) {
        Some(r) => r,
        None => return resp(404, json!({ "error": "no such vault" }).to_string()),
    };
    // #288's second half, same rule as the single payment: a vault id is no longer enough to put a
    // payroll on the desk, the signature covers the proposer's name, and the seat that signed must
    // hold that name (#568).
    // #575: with a roster, a proposer on no seat is refused, as a vote is: an approval on no seat
    // never counts, and a payment proposed under it would read as nobody's.
    let roster = load_members(&cfg.vaults_dir, &reg.vault_id);
    if !roster.is_empty() && !roster.iter().any(|m| same_member(m, req.proposer.trim())) {
        return resp(
            403,
            json!({ "error": "not a member of this vault" }).to_string(),
        );
    }
    let proposer_gate = match gate_write_checked(
        cfg,
        &reg,
        WriteAction::Propose,
        req.proposer.trim(),
        Some(req.proposer.trim()),
        req.seat,
        req.ts,
        req.nonce.clone(),
        req.sig.clone(),
        "this vault requires a signed proposal",
    ) {
        Ok(g) => g,
        Err(refused) => return refused,
    };
    // The proposer's own approval, recorded with its seat (and its signed write, when there was one).
    let proposer_vote = match vote_of(&roster, proposer_gate, req.proposer.trim(), req.seat, true) {
        Ok(v) => v,
        Err(refused) => return refused,
    };
    // The roster's spelling on a proven write, or of the one seat under the name; else the request's.
    let proposer = if proposer_vote.seat > 0 {
        proposer_vote.name.clone()
    } else {
        req.proposer.clone()
    };
    // Validate every line (authoritative address + amount) and sum the total, with overflow guard.
    let mut total: u64 = 0;
    let mut lines = Vec::with_capacity(req.lines.len());
    for l in req.lines {
        if let Err(e) = payment_plan(&l.to, l.amount_zat, l.memo.clone(), cfg.network_type()) {
            return resp(
                400,
                json!({ "error": e.to_string(), "reason": e.reason() }).to_string(),
            );
        }
        total = match total.checked_add(l.amount_zat) {
            Some(t) => t,
            None => {
                return resp(
                    400,
                    json!({ "error": "payroll total overflows" }).to_string(),
                )
            }
        };
        lines.push(PayrollLine {
            label: l.label,
            to: l.to,
            amount_zat: l.amount_zat,
            memo: l.memo,
        });
    }
    // Same gate as a single payment, and it matters more here: a payroll's fee grows with the line
    // count, so the gap between "the total looks affordable" and "the vault can pay it" is widest
    // exactly where the most people are waiting on the answer.
    {
        let dests: Vec<PayrollDest> = lines
            .iter()
            .map(|l| PayrollDest {
                address: l.to.clone(),
                value_zat: l.amount_zat,
                memo: if l.memo.as_deref().unwrap_or("").is_empty() {
                    None
                } else {
                    l.memo.clone()
                },
            })
            .collect();
        match refuse_if_unfunded(cfg, &reg, &SpendPlan::Payroll { lines: dests }) {
            Ok(Some(r)) => return r,
            Ok(None) => {}
            Err(_) => {} // see the note on the payment path: an unrelated fault fails open
        }
    }

    let now = now_unix();
    let mut p = HelperProposal {
        id: gen_proposal_id(),
        vault_id: reg.vault_id.clone(),
        kind: "payroll".into(),
        to: String::new(),
        amount_zat: total,
        memo: None,
        title,
        lines,
        proposer: proposer.clone(),
        state: "pending".into(),
        approvals: vec![proposer],
        refusals: vec![],
        votes: vec![proposer_vote],
        threshold: reg.threshold,
        total: reg.total,
        created_at_unix: now,
        expiry_unix: req.expiry_unix,
        txid: None,
    };
    let basis = vote_basis_for(&cfg.vaults_dir, &reg);
    p.recompute_with(now, &basis.as_basis());
    match save_proposal(&cfg.vaults_dir, &p) {
        Ok(()) => resp(
            200,
            serde_json::to_string(&p.view(&basis.as_basis()).voted_only()).unwrap_or_default(),
        ),
        Err(e) => resp(502, json!({ "error": e.to_string() }).to_string()),
    }
}

/// Record an approve/refuse vote on a proposal. Path: `/api/vault/proposals/{id}/(approve|refuse)`.
/// SECURITY: unauthenticated in this iteration (see `HelperProposal` note) - the money gate is the
/// FROST ceremony, not this vote. A vote on a terminal proposal is a 409.
fn handle_vote(state: &HelperState, cfg: &HelperConfig, path: &str, body: &[u8]) -> Resp {
    let Some((id, approve)) = vote_path(path) else {
        return resp(404, json!({ "error": "not found" }).to_string());
    };
    #[derive(Deserialize)]
    struct Req {
        vault: String,
        member: String,
        /// The signed-write envelope (#288 / ADR-0011 D2). Absent on a device that has not
        /// registered a write key - which a vault with no registered keys still accepts.
        #[serde(default)]
        seat: Option<u16>,
        #[serde(default)]
        ts: Option<i64>,
        #[serde(default)]
        nonce: Option<String>,
        #[serde(default)]
        sig: Option<String>,
    }
    let req: Req = match serde_json::from_slice(body) {
        Ok(r) => r,
        Err(_) => return resp(400, json!({ "error": "invalid json" }).to_string()),
    };
    if state.get(&req.vault).is_none() {
        return resp(404, json!({ "error": "no such vault" }).to_string());
    }
    // Roster check (#288). These endpoints are unauthenticated: anyone with the vault id can POST.
    // This does not fix that - a caller can still claim to be "dan" - but it does stop a vote from
    // an arbitrary name, which is what let a stranger fill the refusal list with seats that do not
    // exist and push the proposal past its quorum.
    //
    // A vault with no saved roster is allowed through THIS check deliberately: older vaults
    // registered before members were recorded would otherwise lose the ability to vote at all. That
    // is a fail-open and it is named here rather than hidden. It holds only while the vault takes
    // unsigned writes: once a write key is registered the gate below binds the seat to a roster
    // name, and with no roster there is no name to bind, so it refuses (#568).
    let roster = load_members(&cfg.vaults_dir, &req.vault);
    // Compared the way the binding in the gate compares: a roster keeps names as they arrived, and
    // a device sends its own trimmed.
    if !roster.is_empty() && !roster.iter().any(|m| same_member(m, &req.member)) {
        return resp(
            403,
            json!({ "error": "not a member of this vault" }).to_string(),
        );
    }

    // #288: once ANY device on this vault has registered a write key, a vote must be signed by the
    // device that holds the seat. Until then the vault stays open (ADR-0011 D5), because every live
    // vault is in that state and requiring proof today would freeze all of them.
    //
    // #568: and it is recorded under that seat's name, not under whatever the body says. This
    // handler kept its own copy of the gate, which verified the seat and then threw it away
    // (`let _ = seat;`) before recording `req.member`. It goes through the shared gate now.
    let action = if approve {
        WriteAction::Approve
    } else {
        WriteAction::Refuse
    };
    let Some(reg) = state.get(&req.vault) else {
        return resp(404, json!({ "error": "no such vault" }).to_string());
    };
    let gated = match gate_write_checked(
        cfg,
        &reg,
        action,
        id,
        Some(&req.member),
        req.seat,
        req.ts,
        req.nonce.clone(),
        req.sig.clone(),
        "this vault requires a signed vote",
    ) {
        Ok(g) => g,
        Err(refused) => return refused,
    };
    // #575: the vote records its SEAT (and the signed write, when there was one); the count is of
    // seats, and a vote recorded unsigned stops counting once the vault requires signatures.
    let vote = match vote_of(&roster, gated, req.member.trim(), req.seat, approve) {
        Ok(v) => v,
        Err(refused) => return refused,
    };

    let now = now_unix();
    let mut p = match load_proposal(&cfg.vaults_dir, &req.vault, id, now) {
        Some(p) => p,
        None => return resp(404, json!({ "error": "no such proposal" }).to_string()),
    };
    let basis = vote_basis_for(&cfg.vaults_dir, &reg);
    if !p.cast(vote, now, &basis.as_basis()) {
        return resp(
            409,
            json!({ "error": "proposal is no longer open", "state": p.state }).to_string(),
        );
    }
    match save_proposal(&cfg.vaults_dir, &p) {
        // The answer is read after the save, from a fresh basis (a device may have registered meanwhile).
        Ok(()) => {
            let basis = vote_basis_for(&cfg.vaults_dir, &reg);
            p.recompute_with(now, &basis.as_basis());
            resp(
                200,
                serde_json::to_string(&p.view(&basis.as_basis()).voted_only()).unwrap_or_default(),
            )
        }
        Err(e) => resp(502, json!({ "error": e.to_string() }).to_string()),
    }
}

fn header(name: &str, value: &str) -> Header {
    Header::from_bytes(name.as_bytes(), value.as_bytes()).expect("valid header")
}

/// The read token header (#388). A browser sends a custom header only after a preflight says it
/// may, so this name MUST reach `Access-Control-Allow-Headers` - which is why the allow-list is
/// DERIVED from [`CUSTOM_REQUEST_HEADERS`] below instead of being written out a second time.
///
/// #403 fixed exactly this and the fix reached the deployed binary but never `main`, so rebuilding
/// the helper from source on 2026-09-06 silently dropped the header again and took every private
/// read down. One list, one source: the allow-list cannot disagree with the reads any more.
const READ_TOKEN_HEADER: &str = "X-Konclave-Read";

/// Every custom request header a browser may send the helper. The CORS allow-list is built from it.
const CUSTOM_REQUEST_HEADERS: [&str; 2] = [READ_TOKEN_HEADER, "X-Konclave-Session"];

fn cors_allow_headers() -> String {
    let mut names = vec!["Content-Type"];
    names.extend_from_slice(&CUSTOM_REQUEST_HEADERS);
    names.join(", ")
}

fn with_cors(mut r: Response<std::io::Cursor<Vec<u8>>>) -> Response<std::io::Cursor<Vec<u8>>> {
    r.add_header(header("Access-Control-Allow-Origin", "*"));
    r.add_header(header("Access-Control-Allow-Methods", "GET, POST, OPTIONS"));
    r.add_header(header(
        "Access-Control-Allow-Headers",
        &cors_allow_headers(),
    ));
    r.add_header(header("Content-Type", "application/json"));
    // Every answer goes through here, so none is kept by the browser's HTTP cache: the private
    // reads are fetched under URLs that carry the vault id, and a stored copy would outlive the
    // session, the lock and a removal of the vault from the device.
    r.add_header(header("Cache-Control", "no-store"));
    r
}

/// What a caller is told when the work for its request failed in a way nobody planned for. Short, and
/// clear of the screen's keywords like the texts around it.
const REQUEST_PANICKED_TEXT: &str = "the coordinator could not handle this request";

/// Do one request's work so that an unplanned failure in it is an answer, and the thread that ran it
/// goes on. State a failure can leave behind is already handled: the vault locks take a poisoned
/// mutex, the "sending" mark clears when it is dropped, and a send's scratch directory is removed by
/// its guard.
///
/// The answer for a SEND has no text. The app reads an error with text as "nothing was sent" and
/// withdraws the signatures, and reads a bare 5xx as "ask the record" (`ui/src/helper.ts`,
/// `readReply`); an unplanned failure may come after a broadcast, so the send gets the answer that
/// makes no claim. That is also what such a failure looked like before the guard existed.
fn guarded(method: &Method, path: &str, work: impl FnOnce() -> Resp) -> Resp {
    match konclave_http::guard(work) {
        Some(r) => r,
        None if *method == Method::Post && is_send_path(path.split('?').next().unwrap_or(path)) => {
            resp(500, json!({}).to_string())
        }
        None => resp(500, json!({ "error": REQUEST_PANICKED_TEXT }).to_string()),
    }
}

/// The line a failed handler leaves in the log: where, and nothing else. The default hook prints the
/// failure's message, and a message is built from the values the code was holding.
fn panic_line(location: Option<(&str, u32)>) -> String {
    match location {
        Some((file, line)) => {
            format!("konclave-helper: a request handler panicked at {file}:{line}")
        }
        None => "konclave-helper: a request handler panicked".to_string(),
    }
}

fn install_panic_hook() {
    std::panic::set_hook(Box::new(|info| {
        let line = panic_line(info.location().map(|l| (l.file(), l.line())));
        // Ignoring a write error on purpose: a hook that panics aborts the process.
        let _ = writeln!(std::io::stderr(), "{line}");
    }));
}

/// Build a HelperConfig from env vars. All paths are public tooling; nothing secret.
fn config_from_env() -> HelperConfig {
    // A value that is not UTF-8 is read as text, which is not a number, and the log says so.
    let (config, send_polls_note) = match config_with(&|k| match std::env::var(k) {
        Ok(v) => Some(v),
        // Not UTF-8 is a value, and for the fee switch a value that is not the one accepted: it must
        // refuse to start, never read as unset.
        Err(std::env::VarError::NotUnicode(v))
            if k == "KONCLAVE_SEND_MAX_POLLS" || k == orchestrator::fee::FEE_SWITCH_VAR =>
        {
            Some(v.to_string_lossy().into_owned())
        }
        Err(_) => None,
    }) {
        Ok(c) => c,
        // Fail closed: a fee switch that cannot be read is not defaulted.
        Err(why) => {
            eprintln!("konclave-helper: {why}");
            std::process::exit(2);
        }
    };
    eprintln!("{}", config.fee_switch.boot_line());
    eprintln!(
        "konclave-helper: a send waits at most {} polls (about a second each) for the devices (KONCLAVE_SEND_MAX_POLLS)",
        config.send_max_polls
    );
    if let Some(note) = send_polls_note {
        eprintln!("konclave-helper: KONCLAVE_SEND_MAX_POLLS was {note}");
    }
    config
}

/// The configuration, from whatever answers for the variables: the process environment in the
/// binary, a table in a test. Returns the note about the wait setting when it was not taken as given.
fn config_with(
    get: &dyn Fn(&str) -> Option<String>,
) -> Result<(HelperConfig, Option<&'static str>), String> {
    let fee_switch =
        orchestrator::fee::FeeSwitch::from_env(get(orchestrator::fee::FEE_SWITCH_VAR).as_deref())?;
    let env = |k: &str, d: &str| get(k).unwrap_or_else(|| d.to_string());
    let (send_max_polls, send_polls_note) =
        send_polls_from(get("KONCLAVE_SEND_MAX_POLLS").as_deref());
    let config = HelperConfig {
        zcash_sign: PathBuf::from(env("KONCLAVE_ZCASH_SIGN", "zcash-sign")),
        devtool: PathBuf::from(env("KONCLAVE_DEVTOOL", "zcash-devtool")),
        // Default to MAINNET: this is a mainnet product, and a testnet default silently mints
        // `utest1…` vault addresses that would lose real funds. A testnet dev deploy sets these.
        servers: orchestrator::lightclient::Servers::try_parse(
            &env("KONCLAVE_LIGHTWALLETD", "zec.rocks:443"),
            &env("KONCLAVE_NETWORK", "main"),
        )?,
        network: env("KONCLAVE_NETWORK", "main"),
        konclave_signer: PathBuf::from(env("KONCLAVE_SIGNER", "konclave-signer")),
        vaults_dir: PathBuf::from(env("KONCLAVE_VAULTS_DIR", "./helper-vaults")),
        relays: relays_from(&get("KONCLAVE_RELAY_BASES").unwrap_or_default()),
        send_max_polls,
        fee_switch,
        clock: orchestrator::helper::now_secs,
    };
    Ok((config, send_polls_note))
}

/// The relays this coordinator may publish a signing request to (#270), from
/// `KONCLAVE_RELAY_BASES`: comma-separated `https://host[:port]` origins.
///
/// There is no default. A compiled-in relay would let the staging coordinator publish to the
/// production relay, or the reverse, so a coordinator nobody configured refuses every send and says
/// so here, at boot, where it is seen.
fn relays_from(raw: &str) -> Vec<String> {
    let (relays, rejected) = parse_relay_config(raw);
    for entry in &rejected {
        eprintln!(
            "konclave-helper: KONCLAVE_RELAY_BASES entry ignored, not an https origin: {entry:?}"
        );
    }
    if relays.is_empty() {
        eprintln!("konclave-helper: no relay configured (KONCLAVE_RELAY_BASES): every send will be refused");
    } else {
        eprintln!(
            "konclave-helper: sends are published only to {}",
            relays.join(", ")
        );
    }
    relays
}

/// The `kind` a sealed viewing-key response carries, so a reader tells an envelope from the
/// plaintext it replaced without guessing (#481).
use konclave_seal::formats::UFVK_V1 as SEALED_UFVK_KIND;

/// A vault registration, as the coordinator will act on it.
struct Registration {
    group_key: String,
    name: Option<String>,
    threshold: u16,
    total: u16,
    /// A protocol-3 registration's package and certificates, shape-checked.
    bundle: Option<(
        konclave_seal::share_sig::PkpCanonical,
        Vec<orchestrator::seat_registry::SeatProof>,
    )>,
    /// The creation protocol the client declared (`cp`); `None` when it declared nothing.
    cp: Option<u32>,
}

/// The creation protocol a registration must declare (REG-CREATION-MIN). A registration whose `cp`
/// is missing or below this is refused, whether or not the coordinator already knows the key. A
/// constant, not a variable: two coordinators that read it from their environment can disagree, and
/// the number is published in `/api/health` (`client.creation`), which is what a deploy reads to
/// confirm the build it is looking at.
///
/// It is `4`: a new vault must be created by an app that speaks creation protocol 4, the current
/// one, which keeps protocol 3's seat certificates (the coordinator counts them before anything of
/// the vault opens; `orchestrator::helper::holds_pinned_forms` is `cp >= 3`). A registration
/// declaring less, or nothing, is refused with `update_required`, which an app from 0.13.0 on shows
/// as "update the app" (an older one shows a failed registration). Vaults already registered keep
/// working; a device of one that registers it again with an older number hears the same refusal,
/// before any lock, allowance or write. Deployed only together with the web that speaks 4: between
/// the two, the web that speaks 3 is told to update.
const MIN_CREATION: u32 = 4;

/// The minimum in force for THIS call. Production reads the constant. Under test it is `0` unless
/// the test sets it for its own THREAD (`with_creation_min`; a thread a test spawns starts at `0`
/// again), so the suite says the same thing whatever number the build ships.
#[cfg(not(test))]
fn creation_min() -> u32 {
    MIN_CREATION
}

#[cfg(test)]
thread_local! {
    static TEST_CREATION_MIN: std::cell::Cell<Option<u32>> = const { std::cell::Cell::new(None) };
}

#[cfg(test)]
fn creation_min() -> u32 {
    TEST_CREATION_MIN.with(|c| c.get()).unwrap_or(0)
}

/// Whether this coordinator refuses to create vaults. It does: a registration that would make a new
/// one is refused with `update_required`, which is all an older copy of the app reacts to. A vault
/// that exists keeps every route it has, its repeated registration included. A constant for the
/// reason `MIN_CREATION` is one.
const CREATION_CLOSED: bool = true;

/// What `/api/health` announces as `client.creation` while creation is closed: one above the highest
/// protocol any app speaks (`no_app_speaks_the_number_that_announces_the_closing`). An app from
/// 0.13.0 on asks for it before it makes a key, and stops there when the answer comes in time. It is
/// not `MIN_CREATION`: that number judges every registration, so raising it to 5 would also refuse the
/// vaults of protocol 4, which are the ones a repeated registration can still finish.
const CREATION_CLOSED_ANNOUNCES: u32 = 5;

#[cfg(not(test))]
fn creation_closed() -> bool {
    CREATION_CLOSED
}

#[cfg(test)]
thread_local! {
    static TEST_CREATION_CLOSED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[cfg(test)]
fn creation_closed() -> bool {
    TEST_CREATION_CLOSED.with(|c| c.get())
}

/// The number `/api/health` gives an app that asks what it must speak to start a new vault.
fn announced_creation() -> u32 {
    if creation_closed() {
        CREATION_CLOSED_ANNOUNCES
    } else {
        creation_min()
    }
}

/// The one question the closing asks: is creation closed, and would a registration of this key
/// create? `None` lets it go on, and a vault that is on the volume always does. The volume decides,
/// not the memory: a vault served from memory whose directory is gone would be created again, and it
/// is a vault that exists, so the answer is the operator's and never "creation is closed".
fn refused_creation(state: &HelperState, cfg: &HelperConfig, group_key: &str) -> Option<Resp> {
    if !creation_closed() {
        return None;
    }
    let why = match orchestrator::helper::creation_refused(&cfg.vaults_dir, group_key)? {
        RegisterError::CreationClosed if state.contains(group_key) => {
            eprintln!(
                "vault {}: registration refused: it is served from memory and its directory is not on the volume (docs/RECOVERY.md, I)",
                orchestrator::helper::short_id(group_key)
            );
            RegisterError::RecordsUnreadable
        }
        RegisterError::CreationClosed => {
            eprintln!("registration: refused, creation is closed");
            RegisterError::CreationClosed
        }
        why => why,
    };
    Some(registration_failure(&why))
}

/// The answer to a registration that does not declare enough. A 403 (426 needs an `Upgrade` header
/// the coordinator has no business sending), typed so the new client can say "update the app"; an old
/// client reads any non-2xx as a failed registration and stays where it was. The text is clear of
/// the screen's keywords (`send_error_texts_stay_clear_of_the_screens_keywords`).
const CREATION_UPDATE_TEXT: &str = "update the app to create or join a vault";

fn creation_refusal_body(min: u32) -> serde_json::Value {
    json!({
        "error": CREATION_UPDATE_TEXT,
        "update_required": true,
        "min_creation": min,
    })
}

fn creation_refusal(min: u32) -> Resp {
    resp(403, creation_refusal_body(min).to_string())
}

/// The same refusal for a registration that would create a vault while creation is closed. Released
/// apps read `update_required`; the `code` tells the two apart for whoever reads the answer.
fn creation_closed_refusal() -> Resp {
    let mut body = creation_refusal_body(CREATION_CLOSED_ANNOUNCES);
    body["code"] = json!("creation_closed");
    resp(403, body.to_string())
}

/// The one line logged per registration. It takes neither the key nor the name, so it cannot carry
/// them: what it says is whether a `cp` was declared and whether the vault was already known.
fn registration_log_line(cp: Option<u32>, known: bool) -> String {
    format!(
        "registration: cp={} known={known}",
        cp.map_or_else(|| "none".to_string(), |c| c.to_string())
    )
}

/// The answer to a registration that did not complete.
///
/// A request, key or engine failure is a 502 as it always was. A registration that was created but
/// could not be RECORDED is a 503 with a `code`, because it is the coordinator's volume that is at
/// fault, not the request, and nothing is served for it: the address would not survive a restart.
/// `registration_cleanup_failed` is for every case where an operator has to act before another
/// attempt can work (docs/RECOVERY.md, I): what a failed attempt left could not be set aside, three
/// earlier leftovers are in place, or a wallet directory or an unreadable registration is there
/// that is not this request's to touch. Nothing was derived in the last two.
/// While creation is closed, a vault with records and no registration, and one served from memory
/// whose directory is gone, are `vault_unreadable`: released apps know that code and its sentence.
fn registration_failure(e: &RegisterError) -> Resp {
    match e {
        RegisterError::Engine(_) => resp(502, json!({ "error": e.to_string() }).to_string()),
        RegisterError::AddressMismatch(_) => coded(502, "address_mismatch", &e.to_string()),
        RegisterError::NotPersisted(_) => resp(
            503,
            json!({ "error": e.to_string(), "code": "registration_not_persisted" }).to_string(),
        ),
        RegisterError::CleanupFailed => resp(
            503,
            json!({ "error": e.to_string(), "code": "registration_cleanup_failed" }).to_string(),
        ),
        RegisterError::RecordsUnreadable => coded(503, "vault_unreadable", &e.to_string()),
        RegisterError::CreationClosed => creation_closed_refusal(),
    }
}

/// The boot line for registrations that still carry no birthday, each by its 8-character prefix: a
/// vault whose wallet is rebuilt from such a record scans from now (#434). `None` when there are none.
fn without_birthday_line(regs: &[VaultRegistration]) -> Option<String> {
    let mut ids: Vec<&str> = regs
        .iter()
        .filter(|r| r.birthday.is_none())
        .map(|r| orchestrator::helper::short_id(&r.vault_id))
        .collect();
    if ids.is_empty() {
        return None;
    }
    ids.sort_unstable();
    Some(format!(
        "registrations: {} without a recorded birthday ({}); a wallet rebuilt from them would scan from now",
        ids.len(),
        ids.join(", ")
    ))
}

/// The boot lines for what needs an operator's eye in the registrations, by 8-character prefix: wallet
/// directories with no registration, and registrations that cannot be read. Nothing is touched.
fn attention_lines(orphans: &[String], unreadable: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    if !orphans.is_empty() {
        out.push(format!(
            "registrations: {} vault directories hold a wallet and no registration ({}); not touched (docs/RECOVERY.md, I)",
            orphans.len(),
            orphans.join(", ")
        ));
    }
    if !unreadable.is_empty() {
        out.push(format!(
            "registrations: {} vault directories hold a registration that cannot be read ({}); not touched (docs/RECOVERY.md, I)",
            unreadable.len(),
            unreadable.join(", ")
        ));
    }
    out
}

/// Everything the boot says about registrations that need an operator, as lines, in order: vaults
/// without a recorded birthday, wallet directories with no registration, unreadable registrations.
fn boot_attention_lines(
    vaults_dir: &std::path::Path,
    restored: &[VaultRegistration],
) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(line) = without_birthday_line(restored) {
        out.push(line);
    }
    let (orphans, unreadable) = orchestrator::helper::registrations_needing_attention(vaults_dir);
    out.extend(attention_lines(&orphans, &unreadable));
    out
}

/// Writes that line. The handler calls this and nothing else: it takes the declared `cp` and whether
/// the vault was known, so the key and the name are not available to it.
fn log_registration(cp: Option<u32>, known: bool) {
    eprintln!("{}", registration_log_line(cp, known));
}

/// How many of these registrations carry a creation protocol, and how many do not.
fn creation_counts(regs: &[VaultRegistration]) -> (usize, usize) {
    let with = regs.iter().filter(|r| r.cp.is_some()).count();
    (with, regs.len() - with)
}

fn lenient_cp<'de, D>(d: D) -> Result<Option<u32>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let v = Option::<serde_json::Value>::deserialize(d)?;
    Ok(v.and_then(|v| v.as_u64())
        .and_then(|n| u32::try_from(n).ok()))
}

/// Read and validate a `POST /api/vault` body. `Err` carries the answer to send.
///
/// ONE function, read by the handler and by admission (#558). Admission has to know whether a
/// registration will reach the engine, and the only honest way to know is to ask the code that
/// decides: a second, looser parse counted bodies the handler goes on to refuse for free, so
/// anyone behind the same address could spend another group's allowance with garbage.
const VAULT_CLOSED_TEXT: &str = "this vault has not finished being created";
const VAULT_UNREADABLE_TEXT: &str = orchestrator::helper::RECORDS_UNREADABLE_TEXT;

/// A read refused: a protocol-3 vault says closed or unreadable as such, and an older one keeps the
/// sentence it always had.
fn read_refusal(cfg: &HelperConfig, reg: &VaultRegistration, older: &str) -> Resp {
    use orchestrator::helper::{holds_pinned_forms, read_key_state, ReadKey};
    match read_key_state(&cfg.vaults_dir, reg) {
        ReadKey::Closed => coded(401, "vault_closed", VAULT_CLOSED_TEXT),
        ReadKey::Unreadable if holds_pinned_forms(reg.cp) => {
            coded(503, "vault_unreadable", VAULT_UNREADABLE_TEXT)
        }
        _ => resp(401, json!({ "error": older }).to_string()),
    }
}

/// A refusal the client tells apart by its code.
fn coded(status: u16, code: &str, error: &str) -> Resp {
    resp(status, json!({ "error": error, "code": code }).to_string())
}

/// What a protocol-3 registration's refusal says. Maps; decides nothing.
fn pin_failure(e: &orchestrator::seat_registry::RegisterPinError) -> Resp {
    use orchestrator::seat_registry::{PinError, RegisterPinError as E};
    match e {
        E::Pin(PinError::NeedsTProofs) => coded(
            401,
            "pin_needs_t_proofs",
            "this vault needs its members' proofs to be registered",
        ),
        E::Pin(PinError::ReadKeySplit) => coded(
            409,
            "pin_read_key_split",
            "the members proved two different read keys",
        ),
        E::Pin(_) => coded(
            400,
            "bundle_invalid",
            "this registration's package is not well formed",
        ),
        E::NotClosed => coded(
            409,
            "pin_package_differs",
            "this vault is registered with something else",
        ),
        E::Unreadable => coded(503, "vault_unreadable", VAULT_UNREADABLE_TEXT),
        E::Device(DeviceError::Conflict(why)) => resp(409, json!({ "error": why }).to_string()),
        E::Device(_) => resp(
            500,
            json!({ "error": "this vault's devices could not be recorded" }).to_string(),
        ),
        E::Write(why) => resp(500, json!({ "error": why.to_string() }).to_string()),
        E::Register(why) => registration_failure(why),
    }
}

/// Reads a registration, or answers it: what `serve`, before the lock, and the handler both ask.
fn read_registration(
    state: &HelperState,
    cfg: &HelperConfig,
    body: &[u8],
) -> Result<Registration, Resp> {
    parse_registration_with(body, |group_key| refused_creation(state, cfg, group_key))
}

/// The body's own rules, with no volume to look at.
#[cfg(test)]
fn parse_registration(body: &[u8]) -> Result<Registration, Resp> {
    parse_registration_with(body, |_| None)
}

fn parse_registration_with(
    body: &[u8],
    refused_creation: impl FnOnce(&str) -> Option<Resp>,
) -> Result<Registration, Resp> {
    #[derive(Deserialize)]
    struct Req {
        group_key: String,
        name: Option<String>,
        // The vault's approval quorum, which the browser knows from the DKG. Optional so an
        // older client still registers (0/0 = unknown, proposals then can't reach `ready`).
        #[serde(default)]
        threshold: u16,
        #[serde(default)]
        total: u16,
        /// The creation protocol the client declares; absent from every client before this field.
        /// Anything that is not an integer that fits (a string, a float, a negative, null) counts as
        /// "declared nothing": a registration is never refused here for the SHAPE of this field.
        #[serde(default, deserialize_with = "lenient_cp")]
        cp: Option<u32>,
        /// Protocol 3's bundle: the package in its canonical form, and the seats' certificates.
        /// A value of the wrong type is a shape refusal, not an unreadable request.
        #[serde(default)]
        pkp: Option<serde_json::Value>,
        #[serde(default)]
        proofs: Option<serde_json::Value>,
    }
    let req: Req = serde_json::from_slice(body)
        .map_err(|_| resp(400, json!({ "error": "invalid json" }).to_string()))?;
    if !is_valid_group_key(&req.group_key) {
        return Err(resp(
            400,
            json!({ "error": "group_key must be 64 hex chars" }).to_string(),
        ));
    }
    // #590. The shape is not enough: a key that is not a point a vault can have would reach the
    // engine, and once counted it holds a place under the new-vault limits. Refused here, before
    // admission counts it, by the rule the package check uses.
    if !orchestrator::helper::is_registrable_group_key(&req.group_key) {
        return Err(resp(
            400,
            json!({ "error": "group_key is not a valid vault key" }).to_string(),
        ));
    }
    // The creation gate lives HERE and nowhere else: this function is the one the handler, admission
    // and `serve` all read (#558), so there is no second copy of the rule to fall out of step.
    // Whether the vault would be new is asked before the protocol: while creation is closed, "update
    // the app" is no way forward for a vault this coordinator does not hold, whatever it declares.
    if let Some(refused) = refused_creation(&req.group_key) {
        return Err(refused);
    }
    let min = creation_min();
    if req.cp.unwrap_or(0) < min {
        eprintln!("registration: refused, update required");
        return Err(creation_refusal(min));
    }
    // A quorum of 0 is not "unknown", it is unusable: `recompute` never reaches `ready`
    // with `threshold == 0`, so the vault registers and every proposal it will ever hold
    // stays pending forever, with nothing on screen saying why (#288). The fields are
    // `#[serde(default)]` for older clients, so this rejects the value rather than the
    // absence: 0/0 still registers (legacy), but a caller that sends a quorum must send a
    // usable one.
    if (req.threshold == 0) != (req.total == 0) || req.threshold > req.total {
        return Err(resp(
            400,
            json!({ "error": "threshold must be between 2 and total" }).to_string(),
        ));
    }
    // #589. A quorum of one is a vault any single member spends alone, and frost-core refuses fewer
    // than 2 signers, so no proposal of it could ever be signed. 0/0 passes this check; an older client
    // that sends it is refused by the creation gate above.
    if req.threshold == 1 {
        return Err(resp(
            400,
            json!({ "error": "a vault needs at least 2 approvals" }).to_string(),
        ));
    }
    // #821. The app offers at most this many seats, and the signing request is sized for it: a vault
    // with more could not seal its sends to every device within the relay's message.
    if req.total > orchestrator::helper::MAX_SEATS {
        return Err(resp(
            400,
            json!({ "error": format!("a vault has at most {} seats", orchestrator::helper::MAX_SEATS) })
                .to_string(),
        ));
    }
    let bundle = if orchestrator::helper::holds_pinned_forms(req.cp) {
        if req.pkp.is_none() && req.proofs.is_none() {
            return Err(coded(
                401,
                "pin_needs_t_proofs",
                "this vault needs its members' proofs to be registered",
            ));
        }
        let parsed = req.pkp.as_ref().and_then(|p| p.as_str()).and_then(|pkp| {
            let proofs: Vec<orchestrator::seat_registry::ProofJson> =
                serde_json::from_value(req.proofs.clone()?).ok()?;
            orchestrator::seat_registry::parse_bundle(pkp, &proofs)
        });
        match parsed {
            Some((pkp, proofs))
                if pkp.t == req.threshold && pkp.shares.len() == req.total as usize =>
            {
                Some((pkp, proofs))
            }
            _ => {
                return Err(coded(
                    400,
                    "bundle_invalid",
                    "this registration's package is not well formed",
                ))
            }
        }
    } else {
        None
    };
    Ok(Registration {
        group_key: req.group_key,
        name: req.name,
        threshold: req.threshold,
        total: req.total,
        bundle,
        cp: req.cp,
    })
}

/// The response for a request admission refused.
fn refusal(why: admission::Refused) -> Resp {
    resp(429, json!({ "error": why.message() }).to_string())
}

/// The HTTP response for an answer, with the CORS headers every answer carries.
fn http_response(r: Resp) -> Response<std::io::Cursor<Vec<u8>>> {
    with_cors(Response::from_data(r.body.into_bytes()).with_status_code(r.status))
}

/// What the one count of a NEW vault's bundle decided, before admission and the vault's lock.
enum NewRegistration {
    /// Not a registration of a vault the coordinator does not know yet: nothing to count here.
    NotNew,
    /// A new vault whose registration reaches the engine (its bundle counts, or it carries none):
    /// it spends an allowance and takes the lock, and the handler counts again at the pin door.
    ReachesEngine,
    /// Refused now, with the answer the handler would give (`pin_failure`): the bundle does not
    /// count. No allowance, no lock, no log line.
    Refused(Resp),
}

/// The most counts of a NEW vault's bundle that may run at once, across every worker: such a count
/// is work an unknown caller can ask for without an allowance, so a flood of bundles that do not
/// count degrades vault creation only, not health, reads or sends. It does not cover a bundle for a
/// vault already registered: the handler counts that one, under that vault's lock, with no slot.
const MAX_CONCURRENT_COUNTS: usize = 4;
#[cfg(not(test))]
static COUNTS_IN_FLIGHT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

#[cfg(not(test))]
fn counts_in_flight() -> &'static std::sync::atomic::AtomicUsize {
    &COUNTS_IN_FLIGHT
}

/// Tests run side by side in one process and would take each other's slots, so each test thread has
/// a count of its own.
#[cfg(test)]
fn counts_in_flight() -> &'static std::sync::atomic::AtomicUsize {
    thread_local! {
        static OWN: &'static std::sync::atomic::AtomicUsize = Box::leak(Box::default());
    }
    OWN.with(|own| *own)
}

/// One of the `max` count slots, released when dropped; `None` when all are taken.
struct CountSlot<'a>(&'a std::sync::atomic::AtomicUsize);

fn take_count_slot(
    in_flight: &std::sync::atomic::AtomicUsize,
    max: usize,
) -> Option<CountSlot<'_>> {
    use std::sync::atomic::Ordering;
    if in_flight.fetch_add(1, Ordering::AcqRel) >= max {
        in_flight.fetch_sub(1, Ordering::AcqRel);
        return None;
    }
    Some(CountSlot(in_flight))
}

impl Drop for CountSlot<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
    }
}

/// Counts a new vault's bundle ONCE per request. A bundle that does not count is answered here; one
/// that counts is counted again by the handler, which alone may pin (taking admission's answer into
/// the pin door would let a request's own `cp` decide against the stored one).
fn count_new_registration(state: &HelperState, reg: &Registration) -> NewRegistration {
    if state.contains(&reg.group_key) {
        return NewRegistration::NotNew;
    }
    let (Some((pkp, proofs)), Some(cp)) = (&reg.bundle, reg.cp) else {
        return NewRegistration::ReachesEngine;
    };
    let Some(slot) = take_count_slot(counts_in_flight(), MAX_CONCURRENT_COUNTS) else {
        return NewRegistration::Refused(resp(
            503,
            json!({ "error": "the coordinator is busy creating vaults; try again shortly", "busy": "service", "retry_after": 2 })
                .to_string(),
        ));
    };
    let counted = orchestrator::seat_registry::count_new_bundle(&reg.group_key, cp, pkp, proofs);
    drop(slot);
    match counted {
        Ok(_) => NewRegistration::ReachesEngine,
        Err(e) => NewRegistration::Refused(pin_failure(&e)),
    }
}

/// Whether a new vault whose registration reaches the engine is over its sender's allowance.
fn new_vault_allowance(
    limits: &admission::Limits,
    client: &ClientAddress,
    reg: &Registration,
    now: i64,
) -> Option<admission::Refused> {
    limits.new_vault(client, &reg.group_key, now).err()
}

/// The admission decision for a request, as `serve` takes it: for the tests that ask it directly.
#[cfg(test)]
fn new_vault_refusal(
    limits: &admission::Limits,
    state: &HelperState,
    client: &ClientAddress,
    method: &Method,
    path: &str,
    body: &[u8],
    now: i64,
) -> Option<admission::Refused> {
    let (route, _) = path.split_once('?').unwrap_or((path, ""));
    if method != &Method::Post || route != "/api/vault" {
        return None;
    }
    let reg = parse_registration(body).ok()?;
    match count_new_registration(state, &reg) {
        NewRegistration::ReachesEngine => new_vault_allowance(limits, client, &reg, now),
        _ => None,
    }
}

/// The private read routes the #388 read gate covers. ONE list: the gate reads it, and the lock table
/// (`lock_class`) derives from it, so a read added to the gate is free of the write lock without a
/// second edit, and cannot be forgotten there. CLAUDE.md names exactly these routes
/// (`tests/claude_md_gated_reads.rs`).
const GATED_READS: &[&str] = &[
    "/api/vault/balance",
    "/api/vault/transactions",
    "/api/vault/ceremonies",
    "/api/vault/proposals",
    "/api/vault/ledger",
    "/api/vault/ledger.csv",
    "/api/vault/members",
];

/// The reads outside that gate: the vault's metadata (an id is a bearer credential for it, on
/// purpose), the viewing key, which has a stricter gate of its own in the router, and the health
/// probe, which touches no vault and must never queue behind one (the platform restarts a service
/// whose health stops answering, and a restart during a send is a send lost).
const OPEN_READS: &[&str] = &["/api/vault", "/api/vault/ufvk", "/api/health"];

/// Whether `route` (a path without its query) is the send of a proposal. ONE predicate: the router
/// dispatches on it and `lock_class` takes the wallet lock on it.
fn is_send_path(route: &str) -> bool {
    route.starts_with("/api/vault/proposals/") && route.ends_with("/send")
}

/// The proposal and the vote of a vote's path (`/api/vault/proposals/{id}/approve|refuse`), or
/// `None` for any other path. ONE parser: the vote handler reads the path with it and `lock_class`
/// asks it whether a path is routed at all.
fn vote_path(route: &str) -> Option<(&str, bool)> {
    let rest = route.strip_prefix("/api/vault/proposals/")?;
    match rest.rsplit_once('/')? {
        (id, "approve") => Some((id, true)),
        (id, "refuse") => Some((id, false)),
        _ => None,
    }
}

/// The writes the router answers by their exact path. The proposal routes with an id in the path
/// are recognised by `is_send_path` and `vote_path`. `every_routed_path_is_in_the_lock_table` holds
/// this list to the router.
const WRITE_ROUTES: &[&str] = &[
    "/api/vault",
    "/api/vault/devicekey",
    "/api/vault/members",
    "/api/vault/members/rename",
    "/api/vault/payroll",
    "/api/vault/proposals",
    "/api/vault/readkey",
];

/// How long a write waits for its vault's lock before it answers `busy: vault` (the screens retry
/// that answer). A write that has the lock runs to its end; one that does not must not hold a
/// worker for as long as another request holds the vault, a send for minutes.
const VAULT_WAIT: std::time::Duration = std::time::Duration::from_secs(2);

/// The answer of a write that did not get its vault's lock within `VAULT_WAIT`. Nothing was done.
const VAULT_BUSY_TEXT: &str = "this vault is busy with another request; try again shortly";

/// Which locks a request takes before its handler runs.
#[derive(Debug, PartialEq, Eq)]
enum LockClass {
    /// A read: no write lock, so it does not queue behind a send. (The reads that record a mined
    /// send, or run the engine, take the locks they need themselves, with `try` or a bounded wait.)
    Read,
    /// Anything that can change a vault: the write lock, and the wallet lock too for a request that
    /// runs the engine on the wallet (a proposal, a payroll, a send).
    Write { wallet: bool },
    /// A method and path no handler answers: a 404 before any lock, so a request does not queue
    /// behind a vault's send because its body names that vault.
    Unrouted,
}

/// The class of a request. A route the router answers is a `Read` or a `Write`; anything else is
/// `Unrouted`, and the router would answer it 404 anyway.
///
/// The reads that WRITE (`proposals`, `ledger`, `ledger.csv` settle a mined send) and the reads that
/// run the engine (`balance`, `transactions`) take the locks they need themselves, with `try`.
fn lock_class(method: &Method, path: &str) -> LockClass {
    let route = path.split('?').next().unwrap_or(path);
    if *method == Method::Get && (GATED_READS.contains(&route) || OPEN_READS.contains(&route)) {
        return LockClass::Read;
    }
    if *method != Method::Post
        || !(WRITE_ROUTES.contains(&route) || is_send_path(route) || vote_path(route).is_some())
    {
        return LockClass::Unrouted;
    }
    // A handler that starts running the engine on the wallet has to be listed here: nothing else
    // would stop two engine processes opening one wallet. `the_lock_class_of_each_route` holds it.
    let wallet =
        route == "/api/vault/proposals" || route == "/api/vault/payroll" || is_send_path(route);
    LockClass::Write { wallet }
}

/// The answers for a wallet read that found the wallet busy: typed, so a screen can keep the value
/// it has. The first is for a send in progress (minutes), the second for another reader or a short
/// write (seconds). Both stay clear of the screen's keywords (tested).
const WALLET_BUSY_SENDING_TEXT: &str =
    "this vault is busy with a payment in progress; its balance will be back in a moment";
const WALLET_BUSY_TEXT: &str = "this vault's wallet is busy for a moment; try again shortly";

/// How long a wallet read waits for whoever else holds the wallet (a balance or a history read that is
/// syncing, a proposal's funding check): a sync takes seconds, so two members polling the balance
/// must both get a number. It stops waiting at once when a send is marked, and at most two wait per
/// vault (`VaultLocks::wait_slot`), so a flood cannot park the pool.
const WALLET_WAIT: std::time::Duration = std::time::Duration::from_secs(10);

/// Run `read` with the vault's wallet. Free: now. Held while a send is marked: 503 `busy` at once.
/// Held by anything else, including a send that has not yet passed its checks (its funding check
/// runs the engine before it is marked): a bounded wait, then 503 `busy`. The read gate has already
/// run (a caller without the key never learns a send is going on).
fn with_the_wallet<T>(
    locks: &concurrency::VaultLocks,
    reg: &VaultRegistration,
    read: impl FnOnce() -> T,
) -> Result<T, Resp> {
    let vault = reg.vault_id.as_str();
    let wallet = locks.wallet_for_vault(vault);
    let guard = locks.take(vault, &wallet, WALLET_WAIT);
    let answer = match guard {
        Some(_) => Ok(read()),
        None => {
            let text = if locks.sending(vault).is_some() {
                WALLET_BUSY_SENDING_TEXT
            } else {
                WALLET_BUSY_TEXT
            };
            Err(resp(
                503,
                json!({ "error": text, "busy": "wallet" }).to_string(),
            ))
        }
    };
    drop(guard);
    answer
}

/// Everything a worker does with a request once its body is read: admission, the vault's lock,
/// the handler.
///
/// ONE function, called by the worker loop and by the tests. The lock used to be taken inline in
/// `main()`, where no test could reach it, so what the tests said about serialisation was said
/// about something other than what production runs (#576).
#[allow(clippy::too_many_arguments)]
fn serve(
    state: &HelperState,
    cfg: &HelperConfig,
    locks: &concurrency::VaultLocks,
    limits: &admission::Limits,
    client: &ClientAddress,
    now: i64,
    method: &Method,
    path: &str,
    body: &[u8],
    read_token: Option<&str>,
) -> Resp {
    // A path no handler answers needs no vault, no allowance and no lock.
    let class = lock_class(method, path);
    if class == LockClass::Unrouted {
        return resp(404, json!({ "error": "not found" }).to_string());
    }

    // First, because there is no right vault to lock for a request that names two, or whose body
    // cannot be read by name, and because a registration refused here must not be counted against
    // its sender's allowance below (#576).
    let query = path.split_once('?').map_or("", |(_, q)| q);
    let vault = match concurrency::request_vault(query, body) {
        Ok(vault) => vault,
        Err(why) => return resp(400, json!({ "error": why.message() }).to_string()),
    };

    // A registration body the coordinator will refuse (malformed, a quorum that cannot be, a
    // creation protocol below the minimum, a vault it would have to create while creation is closed)
    // is answered here: its answer depends on nothing but the body and one look at the volume, so it
    // needs neither the vault's lock nor an allowance, and must not queue behind that vault's send.
    // The question is asked of the same function the handler asks.
    let mut reaches_engine = false;
    if *method == Method::Post && path.split('?').next() == Some("/api/vault") {
        let reg = match read_registration(state, cfg, body) {
            Ok(reg) => reg,
            Err(refused) => return refused,
        };
        // A new vault's bundle is counted ONCE, here: one that does not count is answered now, with
        // no allowance, no lock and no log line; one that counts goes on, and only then spends its
        // sender's allowance, before the vault's lock so it never queues behind a vault that is busy
        // signing.
        match count_new_registration(state, &reg) {
            NewRegistration::Refused(answer) => return answer,
            NewRegistration::ReachesEngine => {
                reaches_engine = true;
                if let Some(refused) = new_vault_allowance(limits, client, &reg, now) {
                    return refusal(refused);
                }
            }
            NewRegistration::NotNew => {}
        }
    }

    // Held for the whole request, and only when the request names a vault AND can change it - so
    // health and every READ never wait for it (S3: a send used to hold this for its whole ceremony
    // and every read of the vault queued behind it). A route nobody classified, and a method other
    // than GET, still take it: the table lists what is free. Whichever field the
    // handler reads the vault from, it is this one: `request_vault` refused the request if any two
    // disagreed, and refused any body it could not read by name.
    // A lock exists only for a vault that exists, or for a registration that WILL reach the engine
    // (the same parser admission asks, #558): it has to be serialised on the key it creates. Any
    // other name is a 404 or a 400 that needs no ordering, and a name chosen by the caller must not
    // be kept in a map for the life of the process. (A request that names a vault the instant its
    // registration lands can find no lock here and run unserialised once: two syncs on a wallet
    // nobody has used yet.)
    let route = path.split('?').next().unwrap_or(path);
    let vault = vault.filter(|v| {
        state.contains(v) || (*method == Method::Post && route == "/api/vault" && reaches_engine)
    });
    let (write, wallet) = match (class, vault.as_deref()) {
        (LockClass::Write { wallet }, Some(v)) => (
            Some(locks.for_vault(v)),
            wallet.then(|| locks.wallet_for_vault(v)),
        ),
        _ => (None, None),
    };
    // A handler that panicked would poison a lock and wedge that vault forever; taking the inner
    // value keeps the vault serving instead (`try_acquire` does). Always the write lock first, then
    // the wallet lock: readers only ever TRY the wallet lock, so this order cannot deadlock.
    // The write lock is waited for a moment only, by a few requests at a time, and not at all while
    // the vault is sending: whoever holds it may hold it for minutes, and a worker parked here is one
    // fewer for everyone else. One rule with a wallet read: `VaultLocks::take`.
    let vault_id = vault.as_deref().unwrap_or("");
    let _write = match write.as_ref() {
        None => None,
        Some(m) => match locks.take(vault_id, m, VAULT_WAIT) {
            Some(guard) => Some(guard),
            None => {
                return resp(
                    503,
                    json!({ "error": VAULT_BUSY_TEXT, "busy": "vault", "retry_after": 2 })
                        .to_string(),
                )
            }
        },
    };
    let _wallet = wallet
        .as_ref()
        .map(|m| m.lock().unwrap_or_else(|e| e.into_inner()));

    handle_request(state, cfg, locks, method, path, body, read_token)
}

fn main() {
    // Which value of `X-Forwarded-For` names the client for the limits. First, before a migration
    // or a bind: a setting that is not understood stops the coordinator (exit 2), and a restart loop
    // on a typo must not run the migrations on every turn.
    konclave_http::boot_forwarding_rule("konclave-helper");
    let addr = std::env::var("KONCLAVE_HELPER_ADDR").unwrap_or_else(|_| "0.0.0.0:4780".to_string());
    let cfg = Arc::new(config_from_env());
    // More than one light-client server: a background probe keeps the choice current. With one there
    // is no thread and nothing changes (the probe never runs inside a request).
    for (i, host) in cfg.servers.list().iter().enumerate() {
        eprintln!("konclave-helper: light server {}: {host}", i + 1);
    }
    if orchestrator::lightclient::spawn_probe(&cfg.servers, std::path::PathBuf::from("curl")) {
        eprintln!(
            "konclave-helper: light servers probed every {}s, never inside a request",
            orchestrator::lightclient::PROBE_EVERY.as_secs()
        );
    }
    let state = Arc::new(HelperState::new());
    // Reseed the registry from disk (a restart / redeploy keeps every vault when vaults_dir is on a
    // persistent volume). Only public / view-only material is loaded - never a share.
    //
    // Migrations run FIRST, then the read - `boot_registry` owns that order (#482). This used to
    // seed the registry and then back-fill, so the corrections landed on DISK while the running
    // process kept serving what it had already read: an empty change receiver from `/api/vault` and
    // a null birthday from `/api/vault/ufvk`, for the life of that process, right after a log line
    // saying "recorded". It healed on the next restart, which is the worst kind of bug - it looks
    // fixed by the time anyone goes to check.
    let (restored, birthdays, receivers) =
        orchestrator::helper::boot_registry(&cfg.vaults_dir, &cfg.network);
    let restored_n = restored.len();
    // Counts only, so a roll back to a build that does not keep the field is visible afterwards:
    // a registration without one is not proof that the vault predates it.
    let (with_cp, without_cp) = creation_counts(&restored);
    eprintln!("registrations: {with_cp} carry a creation protocol, {without_cp} do not");
    // What needs an operator in the registrations: a wallet with no registration next to it is either
    // a failed attempt that was not set aside, or a vault served before a record that could not be
    // written stopped being accepted, whose viewing key is in that wallet and nowhere else. Nothing
    // is touched here; this is where it is said.
    for line in boot_attention_lines(&cfg.vaults_dir, &restored) {
        eprintln!("{line}");
    }
    for reg in restored {
        state.insert(reg);
    }

    // Sweep every leftover send scratch directory before serving a single request (#297).
    //
    // Sends now wipe their own on the way out, but this volume is durable and every payroll ever
    // sent before that fix left its beneficiary roster and its PCZTs sitting here. Boot is the only
    // moment when no send can be in flight, which is what makes deleting these safe to automate
    // rather than something to type into a shell against a live service.
    //
    // Nothing of record lives here: the txid is in the proposal and in ceremonies.jsonl, and the
    // registration, wallet, roster and proposals are sibling paths this never touches.
    let swept = sweep_send_work(&cfg.vaults_dir);
    // The private temporary files of an earlier process (a tool's output it never got to delete).
    // Boot is when none of this process's is in flight, so every file of our own prefix is a leftover.
    let swept_private = orchestrator::secrets::sweep_private_leftovers();
    if swept_private > 0 {
        eprintln!("swept {swept_private} private temporary file(s)");
    }
    // The record of a send needs a volume that can hard-link and sync a directory. Say so now, in the
    // log, rather than at the first payment, which would be refused after its devices had signed.
    // The directory is made first: a first boot on an empty volume is not a volume that cannot.
    match std::fs::create_dir_all(&cfg.vaults_dir)
        .map_err(|e| format!("cannot create the vaults directory: {e}"))
        .and_then(|()| orchestrator::send_record::probe_volume(&cfg.vaults_dir))
        .and_then(|()| orchestrator::send_record::probe_records_root(&cfg.vaults_dir))
    {
        Ok(()) => eprintln!("send records: this volume can hold them"),
        Err(why) => eprintln!(
            "send records: ALERT this volume could not be shown able to hold them ({why}); a real send is refused if it cannot"
        ),
    }
    // Payments whose send is on record and not yet settled, and records that cannot be read (those
    // refuse every Send for their proposal and nothing clears them). Nothing is decided here: the next
    // Send, or a read of the vault after the transaction is mined, settles each one.
    let held = orchestrator::send_record::unsettled_attempts(&cfg.vaults_dir);
    let unreadable = held.iter().filter(|h| h.unreadable).count();
    eprintln!(
        "send records: {} held payment(s), {unreadable} of them with an unreadable record",
        held.len()
    );
    // The network-upgrade cap in `settle` (#638): on only when the coordinator's table and the engine
    // agree on the next upgrade's height. The line says which, and why when it is off.
    eprintln!(
        "{}",
        orchestrator::epoch::boot_check_live(&cfg.konclave_signer)
    );
    // A device registry that is there and cannot be read refuses every governance write for its vault
    // (and the viewing key, and sealed sends). Say so at boot, once per vault, rather than when a
    // member first tries to vote.
    let unreadable_registries: Vec<String> = std::fs::read_dir(&cfg.vaults_dir)
        .map(|dirs| {
            dirs.flatten()
                .filter(|e| e.path().is_dir())
                .filter_map(|e| {
                    let vault = e.file_name().to_string_lossy().into_owned();
                    orchestrator::helper::load_device_records(&cfg.vaults_dir, &vault)
                        .err()
                        .map(|_| orchestrator::helper::short_id(&vault).to_string())
                })
                .collect()
        })
        .unwrap_or_default();
    eprintln!(
        "device registries: {} unreadable (their vaults refuse governance writes until restored)",
        unreadable_registries.len()
    );
    for vault in unreadable_registries.iter().take(20) {
        eprintln!("device registries: UNREADABLE, vault {vault}");
    }
    // A registered comms key that is not a key cannot be sealed to: the vault's sealed sends are
    // refused until the entry is restored. Name the vault, by prefix, once.
    let unusable_keys: Vec<(String, usize)> = std::fs::read_dir(&cfg.vaults_dir)
        .map(|dirs| {
            dirs.flatten()
                .filter(|e| e.path().is_dir())
                .filter_map(|e| {
                    let vault = e.file_name().to_string_lossy().into_owned();
                    let n = orchestrator::helper::unusable_device_keys(&cfg.vaults_dir, &vault);
                    (n > 0).then(|| (orchestrator::helper::short_id(&vault).to_string(), n))
                })
                .collect()
        })
        .unwrap_or_default();
    eprintln!(
        "device registries: {} vault(s) hold a device key that is not a key (their sealed sends are refused until it is restored)",
        unusable_keys.len()
    );
    for (vault, n) in unusable_keys.iter().take(20) {
        eprintln!("device registries: NOT A KEY, vault {vault}, {n} entry(ies)");
    }
    // A read key file that is there and cannot be read refuses every read of its vault. Same boot line.
    let unreadable_read_keys = unreadable_read_keys(&cfg.vaults_dir);
    eprintln!(
        "read keys: {} unreadable (their vaults refuse reads until restored)",
        unreadable_read_keys.len()
    );
    for vault in unreadable_read_keys.iter().take(20) {
        eprintln!("read keys: UNREADABLE, vault {vault}");
    }
    for h in held.iter().take(20) {
        eprintln!(
            "send records: held{}, vault {} proposal {}",
            if h.unreadable {
                " (UNREADABLE record)"
            } else {
                ""
            },
            h.vault,
            h.proposal
        );
    }
    // Every accepted connection inherits a read and write timeout from this listener, so one that
    // stops sending ends instead of holding a worker (see `konclave_http::body`).
    let listener = konclave_http::body::listen(&addr).expect("bind");
    let server = Server::from_listener(listener, None).expect("serve");
    eprintln!(
        "konclave-helper listening on {addr} (network={}, {restored_n} vault(s) restored, {birthdays} birthday(s) recorded, {receivers} change receiver(s) recorded, {swept} scratch dir(s) swept)",
        cfg.network
    );

    // One request at a time is what took the vault down (#375): a send polls the relay for the
    // browsers' signatures for up to five minutes, and while it did, nothing else was answered -
    // not reads, not other vaults, not even `/api/health`, so "busy" and "dead" looked identical.
    //
    // `tiny_http::Server` hands out requests from any thread, so a fixed pool is enough; this needs
    // no async runtime. Concurrency on its own would be worse than the bug, though: each vault owns
    // a directory on the durable volume that the handlers reach through subprocesses, so two
    // requests for the SAME vault would write over each other. `VaultLocks` serialises the WRITES to
    // one vault, and only those: reads take no write lock, and the wallet has a second lock that
    // readers only try or wait a few seconds for. A send still holds its own vault's writes for as long as the quorum
    // takes; what it stops holding is everybody else, and every read.
    install_panic_hook();
    let locks = Arc::new(concurrency::VaultLocks::new());
    let workers = concurrency::worker_count(
        std::env::var("KONCLAVE_HELPER_WORKERS").ok().as_deref(),
        std::thread::available_parallelism().map_or(1, |n| n.get()),
    );
    eprintln!("konclave-helper serving with {workers} worker(s)");

    let server = Arc::new(server);
    let limits = Arc::new(admission::Limits::new());
    // A worker that ends, by a panic outside `guarded` or otherwise, ends the process with a
    // failure code so the platform restarts it, instead of the pool thinning out to an exit 0.
    let slots = Arc::new(konclave_http::body::BodySlots::new());
    konclave_http::run_workers("konclave-helper", workers, move || {
        serve_requests(&server, &state, &cfg, &locks, &limits, &slots)
    })
}

/// One worker's loop. Returns only when the server stops handing out requests.
fn serve_requests(
    server: &Server,
    state: &HelperState,
    cfg: &HelperConfig,
    locks: &concurrency::VaultLocks,
    limits: &admission::Limits,
    slots: &konclave_http::body::BodySlots,
) {
    loop {
        // `recv` fails when the server is gone, and also when tiny_http's accept thread hits an
        // accept error and stops for good; the other workers would then wait forever, so this
        // worker ending ends the process, which is what gets the server restarted.
        let Ok(mut req) = server.recv() else { return };
        if req.method() == &Method::Options {
            let _ = req.respond(with_cors(Response::from_data(Vec::new())).with_status_code(204));
            continue;
        }
        let method = req.method().clone();
        let path = req.url().to_string();
        // The #388 read token rides in a header (never the URL/query, §6.3). Read it before
        // as_reader() takes the mutable borrow.
        let read_token = req
            .headers()
            .iter()
            .find(|h| h.field.equiv(READ_TOKEN_HEADER))
            .map(|h| h.value.as_str().to_string());
        // Who is asking, for the limits below (#558). Behind the platform's proxy the socket is
        // the proxy, so the address comes from the forwarded header, and which value of it to
        // believe is the booted rule (default: the first hop, only as good as the platform).
        let remote = req.remote_addr().map(|a| a.ip().to_string());
        let client = konclave_http::request_client_address(
            req.headers()
                .iter()
                .filter(|h| h.field.equiv("X-Forwarded-For"))
                .map(|h| h.value.as_str()),
            remote.as_deref(),
        );
        let now = i64::try_from(now_unix()).unwrap_or(i64::MAX);
        // BEFORE the body is read. A refused request should cost a map lookup, not two
        // megabytes of buffering and the worker that reads them. Refusals are deliberately not
        // logged: a line per refused request would turn a flood of requests into a flood of
        // log, and would write client addresses to disk, which nothing here needs.
        if let Some(refused) = admission::refuse_flood(limits, &client, &path, now) {
            let _ = req.respond(http_response(refusal(refused)));
            continue;
        }
        // A public POST with no ceiling is memory exhaustion by one request (#269), and one with
        // no deadline holds the worker that reads it. Both rules live in `konclave-http`, so the
        // relay, the coordinator and the bridge read a body the same way.
        let declared = req.body_length().map(|n| n as u64);
        let headers: Vec<(String, String)> = req
            .headers()
            .iter()
            .map(|h| (h.field.as_str().to_string(), h.value.as_str().to_string()))
            .collect();
        let body = match konclave_http::body::read_request_body(
            declared,
            headers.iter().map(|(n, v)| (n.as_str(), v.as_str())),
            req.as_reader(),
            client,
            slots,
        ) {
            Ok(body) => body,
            Err(refused) => {
                let resp = Response::from_string(refused.json()).with_status_code(refused.status());
                let _ = req.respond(with_cors(resp));
                continue;
            }
        };

        let r = guarded(&method, &path, || {
            serve(
                state,
                cfg,
                locks,
                limits,
                &client,
                now,
                &method,
                &path,
                &body,
                read_token.as_deref(),
            )
        });
        let _ = req.respond(http_response(r));
    }
}

#[cfg(test)]
use orchestrator::helper::set_read_key;

#[cfg(test)]
mod tests {
    /// A sealed viewing-key answer that cannot be serialised is a 500, never the plaintext answer.
    /// Not reachable with today's envelope; the arm is tested with a value serde_json refuses.
    #[test]
    fn a_sealed_answer_that_cannot_be_serialised_is_a_500_not_plaintext() {
        let refused: std::collections::HashMap<(u8, u8), u8> = [((1, 2), 3)].into();
        let r = sealed_answer(&refused);
        assert_eq!(r.status, 500);
        assert!(!r.body.contains("uview"), "no viewing key in the body");
        let ok = sealed_answer(&serde_json::json!({ "kind": "k" }));
        assert_eq!(ok.status, 200);
        assert_eq!(ok.body, r#"{"kind":"k"}"#);
    }

    /// A key a vault can have (#590), from `n`: the point `n·G`, or its negation when that one has
    /// the even y, so distinct small `n` give distinct keys. `0` is the identity, which is not one.
    fn point_key(n: u64) -> String {
        use pasta_curves::group::{Group, GroupEncoding};
        let p = pasta_curves::pallas::Point::generator() * pasta_curves::pallas::Scalar::from(n);
        let mut b = p.to_bytes();
        if b[31] & 0x80 != 0 {
            b = (-p).to_bytes();
        }
        b.iter().map(|x| format!("{x:02x}")).collect()
    }

    /// No answer of the coordinator may be kept by the browser's HTTP cache. Its private reads
    /// (proposals, ledger, transactions, members, the viewing key) are fetched under URLs that carry
    /// the vault id, and a cached copy would outlive the session, the lock and a removal of the vault
    /// from the device. Asserted on what a worker sends (`http_response`) for a gated read, and on
    /// the preflight, with the header name and value as literals.
    #[test]
    fn no_answer_may_be_kept_by_the_browser_cache() {
        let st = HelperState::new();
        let read = handle(
            &st,
            &cfg(),
            &Method::Get,
            "/api/vault/proposals?vault=00",
            b"",
        );
        for r in [
            http_response(read),
            with_cors(Response::from_data(Vec::new())),
        ] {
            let cache = r
                .headers()
                .iter()
                .find(|h| h.field.equiv("Cache-Control"))
                .map(|h| h.value.as_str().to_string());
            assert_eq!(cache.as_deref(), Some("no-store"));
        }
    }

    /// The preflight must ANNOUNCE the read token, or a browser never sends it and every private
    /// read fails before it reaches a handler - which is what production did on 2026-09-06: the
    /// dashboard showed a vault with no balance, no proposals and no members.
    ///
    /// It asserts against the response `with_cors` actually emits, and against the header name as a
    /// LITERAL rather than the constant, so renaming or dropping the constant fails here instead of
    /// quietly agreeing with itself.
    #[test]
    fn the_preflight_announces_the_read_token_header() {
        let r = with_cors(Response::from_data(Vec::new()));
        let allow = r
            .headers()
            .iter()
            .find(|h| h.field.equiv("Access-Control-Allow-Headers"))
            .map(|h| h.value.as_str().to_string())
            .expect("with_cors sets Access-Control-Allow-Headers");
        assert!(
            allow.contains("X-Konclave-Read"),
            "a browser will not send the read token the helper requires: {allow}"
        );
    }
    use super::*;
    use std::time::Duration;

    /// A client address for a test: 203.0.113.`host` (a documentation range). `serve` takes the
    /// typed address the worker loop builds with `konclave_http::request_client_address`.
    /// A registration older than protocol 3, for asking the read gate about a vault.
    fn legacy_reg(vault: &str) -> VaultRegistration {
        VaultRegistration {
            vault_id: vault.to_string(),
            address: String::new(),
            ufvk: String::new(),
            wallet_dir: String::new(),
            account: String::new(),
            threshold: 2,
            total: 2,
            change_receiver: String::new(),
            birthday: None,
            cp: None,
            created_at_unix: None,
        }
    }

    const fn client_at(host: u8) -> ClientAddress {
        ClientAddress::from_ip(std::net::IpAddr::V4(std::net::Ipv4Addr::new(
            203, 0, 113, host,
        )))
    }

    /// The client address most of these tests send from.
    const CLIENT: ClientAddress = client_at(7);

    /// The screen turns an error into a message by keyword (`humanError`, ui/src/api.ts). These are
    /// its triggers, copied; each one becomes "nothing was sent" or "expired" or a missing-funds
    /// message, none of which the coordinator can claim about a send it is unsure of.
    const SCREEN_KEYWORDS: &[&str] = &[
        "insufficient",
        "saldo",
        "no connection",
        "failed to fetch",
        "connection",
        "frostd",
        "transport",
        "refused",
        "timed out",
        "signature",
        "apply_signature",
        "share",
        "expiry",
        "expired",
        "transparent",
        // The coordinator's own wordings `humanError` matches and turns into another message.
        "you can only vote for your own seat",
        "you can only propose under your own name",
        "you can only rename your own seat",
        "not a member of this vault",
        "not a valid zcash address",
        "unrecognized address",
        "testnet address",
        "cannot receive shielded",
        "crosses shielded pools",
        "too many actions",
        "payroll has no lines",
    ];

    #[test]
    fn send_error_texts_stay_clear_of_the_screens_keywords() {
        for text in [
            UNSETTLED_TEXT,
            BROADCAST_TEXT,
            RECORD_TEXT,
            REGISTRY_UNREADABLE_TEXT,
            UNSEALED_SEND_TEXT,
            NO_DRY_RUN_TEXT,
            REQUEST_PANICKED_TEXT,
            DEVICE_LIST_UNUSABLE_TEXT,
            WALLET_BUSY_TEXT,
            WALLET_BUSY_SENDING_TEXT,
            VAULT_BUSY_TEXT,
            CREATION_UPDATE_TEXT,
            orchestrator::helper::NOT_PERSISTED_TEXT,
            orchestrator::helper::CLEANUP_FAILED_TEXT,
        ] {
            assert!(
                text.len() < 140,
                "the screen shows only short texts verbatim: {text}"
            );
            let lower = text.to_lowercase();
            for k in SCREEN_KEYWORDS.iter().copied() {
                assert!(!lower.contains(k), "{text:?} would be read as {k:?}");
            }
            assert_ne!(lower.trim(), "send failed");
        }
    }

    /// The network upgrade overtook an earlier attempt, or held a new build: a 409 with the reason the
    /// app words itself, never the 502 "send failed" an engine failure gets.
    #[test]
    fn an_upgrade_refusal_is_a_409_with_its_reason() {
        let body = |r: Resp| serde_json::from_str::<serde_json::Value>(&r.body).unwrap();
        let r = send_result_resp(
            false,
            SendResult::NeedsNewSignature {
                held_until: Some(3_534_560),
            },
        );
        assert_eq!(r.status, 409);
        let b = body(r);
        assert_eq!(
            b["error"],
            orchestrator::epoch::needs_new_signature_text(Some(3_534_560))
        );
        assert_eq!(
            (b["reason"].as_str(), b["held_until"].as_u64()),
            (Some("needs_new_signature"), Some(3_534_560))
        );
        assert!(
            b.get("state").is_none(),
            "an error that says `ready` reads as 'may be on the network'"
        );
        let r = send_result_resp(false, SendResult::NeedsNewSignature { held_until: None });
        let b = body(r);
        assert!(b["held_until"].is_null());
        assert_eq!(b["error"], orchestrator::epoch::NEEDS_NEW_SIGNATURE_TEXT);
        // The reasons are the contract the app decides by: written out here, and pinned on the app's
        // side by a test that reads them from the Rust source.
        for (kind, reason) in [
            (orchestrator::epoch::Refusal::Hold, "hold"),
            (orchestrator::epoch::Refusal::CrossingHold, "crossing_hold"),
            (orchestrator::epoch::Refusal::NotUpdated, "not_updated"),
        ] {
            let text = kind.text();
            let r = send_result_resp(
                false,
                SendResult::PrepareFailed(orchestrator::epoch::refusal(kind)),
            );
            assert_eq!(r.status, 409, "{text}");
            let b = body(r);
            assert_eq!(
                (b["error"].as_str(), b["reason"].as_str()),
                (Some(text), Some(reason))
            );
            assert!(b.get("state").is_none(), "{text}");
            assert!(text.len() < 140, "the screen shows it verbatim: {text}");
        }
        // #821. Too large to sign, found inside the send: the same 422 as at creation, with the numbers
        // and the plan the app words its message from.
        for (payroll, plan) in [(true, "payroll"), (false, "payment")] {
            let r = send_result_resp(
                false,
                SendResult::PrepareFailed(
                    orchestrator::net_send::TooLarge {
                        actions: 7,
                        max: 5,
                        payroll,
                    }
                    .into_error(),
                ),
            );
            assert_eq!(r.status, 422);
            let b = body(r);
            assert_eq!(
                (
                    b["error"].as_str(),
                    b["actions"].as_u64(),
                    b["max_actions"].as_u64(),
                    b["plan"].as_str()
                ),
                (Some("too many actions"), Some(7), Some(5), Some(plan))
            );
            assert!(b.get("state").is_none());
            // The detail is shown only if the app does not recognise the error, and must not be read
            // as one of the other refusals it does recognise.
            let detail = b["detail"].as_str().unwrap().to_lowercase();
            assert!(detail.len() < 140, "{detail}");
            for k in SCREEN_KEYWORDS
                .iter()
                .copied()
                .filter(|k| *k != "too many actions")
            {
                assert!(!detail.contains(k), "{detail:?} would be read as {k:?}");
            }
        }
        // An ordinary engine failure stays a 502.
        let r = send_result_resp(
            false,
            SendResult::PrepareFailed(orchestrator::tools::ToolError::parse(
                "ceremony",
                "a device refused",
            )),
        );
        assert_eq!(r.status, 502);
    }

    /// Stand-ins for the engine a funding check runs, in `dir`: the devtool answers a balance;
    /// `konclave-signer build-payroll` writes `unproven` to its `--out` (found by name); everything else succeeds silently.
    #[cfg(unix)]
    fn funding_engine(dir: &std::path::Path, unproven: &[u8]) -> HelperConfig {
        std::fs::create_dir_all(dir).unwrap();
        let pczt = dir.join("unproven.pczt");
        std::fs::write(&pczt, unproven).unwrap();
        let script = |name: &str, body: String| {
            let path = dir.join(name);
            orchestrator::test_exec::write_script(&path, &format!("#!/bin/sh\n{body}\nexit 0\n"));
            path
        };
        let mut c = cfg();
        c.devtool = script(
            "devtool",
            "if [ \"$4\" = balance ]; then echo '{\"chain_tip_height\":3400100,\"orchard_spendable\":100000000,\"sapling_spendable\":0,\"total\":100000000,\"transparent_spendable\":0}'; fi".to_string(),
        );
        c.konclave_signer = script(
            "signer",
            format!(
                "out=; prev=; for a in \"$@\"; do [ \"$prev\" = --out ] && out=\"$a\"; prev=\"$a\"; done\nif [ \"$1\" = build-payroll ]; then cp {p} \"$out\"; fi",
                p = pczt.display()
            ),
        );
        c.vaults_dir = dir.join("vaults");
        std::fs::create_dir_all(&c.vaults_dir).unwrap();
        c
    }

    /// A payment and a payroll on a 2-of-3 whose registry holds `keys` device records, built by the
    /// stand-ins as the five-action NU7 vector. The two answers, status and body.
    #[cfg(unix)]
    fn propose_five_actions(tag: &str, keys: usize) -> [(u16, serde_json::Value); 2] {
        let dir = std::env::temp_dir().join(format!("konclave-size-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let c = funding_engine(
            &dir,
            include_bytes!("../../konclave-wasm/tests/vectors/nu7_testnet.proven.pczt"),
        );
        let st = HelperState::new();
        let vault = format!("size{tag}");
        seed(&st, &vault);
        let _ = orchestrator::helper::claim_members(
            &c.vaults_dir,
            &vault,
            &["alice".into(), "bob".into(), "carol".into()],
        );
        // Written straight to disk, as a registry from before the limit would be.
        let flat: Vec<String> = (0..keys).map(|i| format!("{i:064x}")).collect();
        std::fs::create_dir_all(c.vaults_dir.join(&vault)).unwrap();
        std::fs::write(
            c.vaults_dir.join(&vault).join("device-keys.json"),
            serde_json::to_string(&flat).unwrap(),
        )
        .unwrap();
        let payment = format!(
            r#"{{"vault":"{vault}","proposer":"alice","to":"{TESTNET_ORCHARD_UA}","amount_zat":1000}}"#
        );
        let payroll = format!(
            r#"{{"vault":"{vault}","proposer":"alice","lines":[{{"label":"a","to":"{TESTNET_ORCHARD_UA}","amount_zat":1000,"memo":null}}]}}"#
        );
        let answer = |path: &str, body: &str| {
            let r = handle(&st, &c, &Method::Post, path, body.as_bytes());
            (r.status, serde_json::from_str(&r.body).unwrap_or_default())
        };
        let out = [
            answer("/api/vault/proposals", &payment),
            answer("/api/vault/payroll", &payroll),
        ];
        let _ = std::fs::remove_dir_all(&dir);
        out
    }

    /// #821, through the router. The creation check is sized for the devices the vault's sends will
    /// be sealed to, which here is the registry on disk (98 records), not the seats (3) and not none:
    /// 98 devices lower the cap to 4, so the five-action transaction is refused, as a payment and as a
    /// payroll, with the counts and the plan.
    #[cfg(unix)]
    #[test]
    fn a_proposal_too_large_for_the_vaults_devices_is_refused_at_creation() {
        assert_eq!(orchestrator::net_send::max_signable_actions(98), 4);
        let [payment, payroll] = propose_five_actions("many", 98);
        for ((status, body), plan) in [(payment, "payment"), (payroll, "payroll")] {
            assert_eq!(status, 422, "{plan}: {body}");
            assert_eq!(body["error"], TOO_MANY_ACTIONS, "{plan}");
            assert_eq!(
                (
                    body["actions"].as_u64(),
                    body["max_actions"].as_u64(),
                    body["plan"].as_str()
                ),
                (Some(5), Some(4), Some(plan))
            );
        }
    }

    /// The control: the same transaction on a vault whose sends are sealed to its three devices fits
    /// (cap 6), so the check refuses only what is too large, and the proposals are created.
    #[cfg(unix)]
    #[test]
    fn the_same_proposal_on_a_vault_with_few_devices_is_created() {
        let [payment, payroll] = propose_five_actions("few", 3);
        assert_eq!(payment.0, 200, "{}", payment.1);
        assert_eq!(payroll.0, 200, "{}", payroll.1);
    }

    /// #821. Every funding answer, the size refusal for both plans included, without a wallet.
    #[test]
    fn a_funding_answer_maps_to_one_refusal() {
        let body = |r: Resp| serde_json::from_str::<serde_json::Value>(&r.body).unwrap();
        let payment = SpendPlan::Payment {
            to: "u1x".into(),
            value_zat: 1,
            memo: None,
        };
        let payroll = SpendPlan::Payroll { lines: vec![] };
        assert!(funding_answer(Funding::Ok, &payment).is_none());
        for (plan, name) in [(&payment, "payment"), (&payroll, "payroll")] {
            let r =
                funding_answer(Funding::TooLarge { actions: 7, max: 6 }, plan).expect("refused");
            assert_eq!(r.status, 422);
            let b = body(r);
            assert_eq!(
                (
                    b["error"].as_str(),
                    b["actions"].as_u64(),
                    b["max_actions"].as_u64(),
                    b["plan"].as_str()
                ),
                (Some(TOO_MANY_ACTIONS), Some(7), Some(6), Some(name))
            );
        }
        let r = funding_answer(Funding::CrossesPools, &payment).expect("refused");
        assert_eq!(
            (r.status, body(r)["error"].as_str()),
            (422, Some("crosses shielded pools"))
        );
        let r = funding_answer(
            Funding::Short {
                available: 1,
                required: 3,
            },
            &payment,
        )
        .expect("refused");
        assert_eq!(r.status, 422);
        assert_eq!(body(r)["short_zat"].as_u64(), Some(2));
    }

    /// #1053. An address the wallet library refused for its expiry is one refusal, at creation and
    /// at the send, named by its line on a payroll, and never the 502 "send failed".
    #[test]
    fn an_expired_destination_is_one_refusal_at_creation_and_at_the_send() {
        use orchestrator::send::{DestinationExpired, Expiry};
        let body = |r: Resp| serde_json::from_str::<serde_json::Value>(&r.body).unwrap();
        let d = DestinationExpired {
            line: 1,
            expiry: Expiry::Expired,
        };
        let payment = SpendPlan::Payment {
            to: "u1x".into(),
            value_zat: 1,
            memo: None,
        };
        let payroll = SpendPlan::Payroll { lines: vec![] };
        let r = funding_answer(Funding::DestinationExpired(d), &payment).expect("refused");
        assert_eq!(r.status, 422);
        let b = body(r);
        assert_eq!(b["reason"], "destination_expired");
        assert!(b.get("line").is_none(), "{b}");
        let r = funding_answer(Funding::DestinationExpired(d), &payroll).expect("refused");
        assert_eq!((r.status, body(r)["line"].as_u64()), (422, Some(2)));

        let failed = |code: i32, stdout: String| {
            SendResult::PrepareFailed(orchestrator::tools::ToolError::NonZero {
                program: "konclave-signer".into(),
                code: Some(code),
                stderr: "Error: the address of line 2 has expired".into(),
                stdout,
            })
        };
        let r = send_result_resp(true, failed(4, d.to_line()));
        assert_eq!(r.status, 422);
        let b = body(r);
        assert_eq!(
            (b["reason"].as_str(), b["line"].as_u64()),
            (Some("destination_expired"), Some(2))
        );
        // The same status without the signer's line is any other failure.
        assert_eq!(send_result_resp(true, failed(4, String::new())).status, 502);
    }

    #[test]
    fn a_send_result_maps_to_one_status_and_body() {
        let body = |r: Resp| serde_json::from_str::<serde_json::Value>(&r.body).unwrap();
        let tx = "ab".repeat(32);

        let r = send_result_resp(false, SendResult::Unsettled { why: "x".into() });
        assert_eq!(r.status, 409);
        assert_eq!(body(r)["error"], UNSETTLED_TEXT);

        // Found mined: the screen reads a 200 with a txid as success, and it is the truth.
        let r = send_result_resp(
            false,
            SendResult::AlreadySent {
                txid: tx.clone(),
                record_error: None,
            },
        );
        assert_eq!(r.status, 200);
        let b = body(r);
        assert_eq!(b["txid"], tx.as_str());
        assert_eq!(b["state"], "sent");
        assert_eq!(b["dry_run"], false);

        // A broadcast that errored is never a clean "nothing was sent": it carries the txid and
        // the cautious text.
        let r = send_result_resp(
            false,
            SendResult::BroadcastFailed {
                txid: tx.clone(),
                error: orchestrator::tools::ToolError::Io(std::io::Error::other("reset")),
            },
        );
        assert_eq!(r.status, 502);
        let b = body(r);
        assert_eq!(b["error"], BROADCAST_TEXT);
        assert_eq!(b["txid"], tx.as_str());

        // A send that went out but whose own record was not written says so, with the txid.
        let r = send_result_resp(
            false,
            SendResult::Sent {
                txid: tx.clone(),
                sighash: "cd".repeat(32),
                record_error: Some("proposal record: disk full".into()),
            },
        );
        assert_eq!(r.status, 200);
        let b = body(r);
        assert_eq!(b["txid"], tx.as_str());
        assert_eq!(b["state"], "sent");
        assert_eq!(b["record_error"], "proposal record: disk full");

        let r = send_result_resp(false, SendResult::RecordFailed("io".into()));
        assert_eq!(r.status, 500);
        assert_eq!(body(r)["error"], RECORD_TEXT);

        let r = send_result_resp(
            false,
            SendResult::NotReady {
                state: "pending".into(),
            },
        );
        assert_eq!(r.status, 409);
        let b = body(r);
        assert_eq!(b["error"], "proposal is not ready to send");
        assert_eq!(b["state"], "pending");
    }

    /// A `zcash-devtool` that never touches a network: logs `$4`, answers `balance` and `list-tx`.
    /// `mined` is the txid its `list-tx` reports as mined, if any.
    #[cfg(unix)]
    fn fake_devtool(dir: &std::path::Path, mined: Option<&str>) -> (PathBuf, PathBuf) {
        let log = dir.join("calls.log");
        let fake = dir.join("fake-devtool");
        let rows = match mined {
            Some(t) => format!(r#"[{{"txid":"{t}","mined_height":3400000}}]"#),
            None => "[]".to_string(),
        };
        let script = format!(
            "#!/bin/sh\necho \"$*\" >> \"{}\"\n\
             if [ \"$4\" = balance ]; then echo '{{\"chain_tip_height\":3400100,\"orchard_spendable\":0,\"sapling_spendable\":0,\"total\":0,\"transparent_spendable\":0}}'; fi\n\
             if [ \"$4\" = list-tx ]; then echo '{rows}'; fi\n",
            log.display()
        );
        orchestrator::test_exec::write_script(&fake, &script);
        (fake, log)
    }

    #[cfg(unix)]
    fn held_send(dir: &std::path::Path, txid: &str) -> orchestrator::send_record::Attempt {
        let a = orchestrator::send_record::Attempt {
            version: 1,
            proposal_id: "p1".into(),
            vault_id: "relayv".into(),
            txid: txid.into(),
            reported_txid: None,
            sighash: "ab".repeat(32),
            signatures: vec!["cd".repeat(64)],
            expiry_height: 3_400_500,
            branch_id: Some(konclave_seal::epochs::NU6_3),
            recorded_at_unix: now_unix(),
        };
        orchestrator::send_record::record_attempt(dir, &a).unwrap();
        a
    }

    #[cfg(unix)]
    fn real_send(st: &HelperState, c: &HelperConfig) -> Resp {
        let body = json!({ "vault": "relayv", "relay_base": TEST_RELAY,
            "room": "0123456789abcdef0123456789abcdef", "dry_run": false })
        .to_string();
        handle(
            st,
            c,
            &Method::Post,
            "/api/vault/proposals/p1/send",
            body.as_bytes(),
        )
    }

    /// The wiring, end to end through the handler: a proposal that has a record of an earlier send is
    /// refused with the held text, the wallet is consulted, and NOTHING is built or broadcast. The
    /// tests of the rule use a stand-in for the engine; this one goes through `send_proposal`,
    /// `LiveSend` and the real wallet reads, against a fake devtool.
    #[cfg(unix)]
    #[test]
    fn the_handler_refuses_a_held_payment_and_builds_nothing() {
        let st = HelperState::new();
        seed(&st, "relayv");
        let mut c = cfg();
        let (fake, log) = fake_devtool(&c.vaults_dir, None);
        c.devtool = fake;
        a_ready_proposal(&c.vaults_dir, "relayv");
        held_send(&c.vaults_dir, &"11".repeat(32));

        let r = real_send(&st, &c);
        assert_eq!(r.status, 409, "{}", r.body);
        assert!(r.body.contains(UNSETTLED_TEXT), "{}", r.body);

        let ran = std::fs::read_to_string(&log).unwrap();
        for step in ["upgrade", "sync", "balance", "list-tx"] {
            assert!(ran.contains(step), "the wallet is settled first: {ran}");
        }
        // The vault's own wallet and the coordinator's own server reach the engine.
        assert!(ran.contains("-w /tmp/relayv/wallet list-tx"), "{ran}");
        assert!(
            ran.contains("-w /tmp/relayv/wallet sync -s testnet.zec.rocks:443"),
            "{ran}"
        );
        assert!(
            !ran.contains("pczt"),
            "nothing is built or broadcast: {ran}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn the_handler_answers_a_mined_attempt_as_sent_and_records_it() {
        let st = HelperState::new();
        seed(&st, "relayv");
        let mut c = cfg();
        let txid = "11".repeat(32);
        let (fake, log) = fake_devtool(&c.vaults_dir, Some(&txid));
        c.devtool = fake;
        a_ready_proposal(&c.vaults_dir, "relayv");
        held_send(&c.vaults_dir, &txid);

        let r = real_send(&st, &c);
        assert_eq!(r.status, 200, "{}", r.body);
        let b: serde_json::Value = serde_json::from_str(&r.body).unwrap();
        assert_eq!(
            (b["state"].as_str(), b["txid"].as_str()),
            (Some("sent"), Some(txid.as_str()))
        );
        assert!(!std::fs::read_to_string(&log).unwrap().contains("pczt"));
        let saved = load_proposal(&c.vaults_dir, "relayv", "p1", now_unix()).unwrap();
        assert_eq!(saved.state, "sent");
    }

    /// Reading a vault settles what is mined: a held proposal can pass its own deadline and then
    /// nobody presses Send again, so a read is the only thing left to record it. Each of the three
    /// reads, because the screen polls `proposals` and the ledger and the CSV are what an accountant
    /// reads, and one of them losing the call must turn a test red.
    #[cfg(unix)]
    #[test]
    fn reading_the_vault_records_a_mined_send_on_each_route_that_reads_it() {
        for route in [
            "/api/vault/proposals?vault=relayv",
            "/api/vault/ledger?vault=relayv",
            "/api/vault/ledger.csv?vault=relayv",
        ] {
            let st = HelperState::new();
            seed(&st, "relayv");
            let mut c = cfg();
            let txid = "11".repeat(32);
            let (fake, _log) = fake_devtool(&c.vaults_dir, Some(&txid));
            c.devtool = fake;
            a_ready_proposal(&c.vaults_dir, "relayv");
            held_send(&c.vaults_dir, &txid);

            let r = handle(&st, &c, &Method::Get, route, b"");
            assert_eq!(r.status, 200, "{route}: {}", r.body);
            assert!(r.body.contains(&txid), "{route} shows the txid: {}", r.body);
            let saved = load_proposal(&c.vaults_dir, "relayv", "p1", now_unix()).unwrap();
            assert_eq!(saved.state, "sent", "{route}");
        }
    }

    /// A screen polls. While a payment that can still be mined is held, each poll must not start a
    /// `list-tx` under the vault's lock: the wallet is read once per window.
    #[cfg(unix)]
    #[test]
    fn polling_a_vault_with_a_held_payment_reads_the_wallet_once() {
        let st = HelperState::new();
        seed(&st, "relayv");
        let mut c = cfg();
        let (fake, log) = fake_devtool(&c.vaults_dir, None); // never mined
        c.devtool = fake;
        a_ready_proposal(&c.vaults_dir, "relayv");
        held_send(&c.vaults_dir, &"11".repeat(32));

        for _ in 0..5 {
            let r = handle(
                &st,
                &c,
                &Method::Get,
                "/api/vault/proposals?vault=relayv",
                b"",
            );
            assert_eq!(r.status, 200, "{}", r.body);
        }
        let ran = std::fs::read_to_string(&log).unwrap();
        assert_eq!(ran.matches("list-tx").count(), 1, "{ran}");
    }

    /// The read gate (#388) comes BEFORE the settling: a stranger without the vault's read key gets a
    /// 401 and starts nothing.
    #[cfg(unix)]
    #[test]
    fn a_read_without_the_key_settles_nothing() {
        let st = HelperState::new();
        seed(&st, "relayv");
        let mut c = cfg();
        let txid = "11".repeat(32);
        let (fake, log) = fake_devtool(&c.vaults_dir, Some(&txid));
        c.devtool = fake;
        a_ready_proposal(&c.vaults_dir, "relayv");
        held_send(&c.vaults_dir, &txid);
        set_read_key(&c.vaults_dir, "relayv", &"ab".repeat(32)).unwrap();

        let r = handle(
            &st,
            &c,
            &Method::Get,
            "/api/vault/proposals?vault=relayv",
            b"",
        );
        assert_eq!(r.status, 401, "{}", r.body);
        assert!(!log.exists(), "the wallet was not touched");
        let saved = load_proposal(&c.vaults_dir, "relayv", "p1", now_unix()).unwrap();
        assert_eq!(saved.state, "ready");
    }

    /// The hosted send takes no practice run, and does not guess which one a request meant: a body
    /// that asks for one, or says nothing, is refused before the engine is touched and before
    /// anything is written, whatever else is true of the vault (a ready proposal, an earlier send
    /// held, every seat's device registered).
    #[cfg(unix)]
    #[test]
    fn the_hosted_send_takes_no_dry_run() {
        for dry_run in [Some(true), None] {
            let st = HelperState::new();
            seed(&st, "relayv");
            let mut c = cfg();
            let (fake, log) = fake_devtool(&c.vaults_dir, None);
            c.devtool = fake;
            a_ready_proposal(&c.vaults_dir, "relayv");
            held_send(&c.vaults_dir, &"11".repeat(32));
            every_seat_has_a_device(&c.vaults_dir, "relayv");

            let mut body = json!({ "vault": "relayv", "relay_base": TEST_RELAY,
                "room": "0123456789abcdef0123456789abcdef" });
            if let Some(dry_run) = dry_run {
                body["dry_run"] = json!(dry_run);
            }
            let r = handle(
                &st,
                &c,
                &Method::Post,
                "/api/vault/proposals/p1/send",
                body.to_string().as_bytes(),
            );
            assert_eq!(r.status, 400, "dry_run {dry_run:?}: {}", r.body);
            assert!(r.body.contains(NO_DRY_RUN_TEXT), "{}", r.body);
            let ran = std::fs::read_to_string(&log).unwrap_or_default();
            assert!(ran.is_empty(), "the engine was not touched: {ran}");
            assert!(
                orchestrator::helper::load_ceremonies(&c.vaults_dir, "relayv").is_empty(),
                "nothing was written to the ceremony trail"
            );
        }
    }

    /// The work for a request that fails unexpectedly is answered, and the thread that ran it is still
    /// there to answer the next.
    #[test]
    fn an_unplanned_failure_in_a_request_is_answered_and_the_next_one_is_served() {
        let r = guarded(&Method::Post, "/api/vault/proposals/p1/approve", || {
            panic!("a handler met something nobody planned for")
        });
        assert_eq!(r.status, 500);
        assert!(r.body.contains(REQUEST_PANICKED_TEXT), "{}", r.body);
        // The same thread, straight after.
        let next = guarded(&Method::Get, "/api/health", || {
            resp(200, json!({ "ok": true }).to_string())
        });
        assert_eq!(next.status, 200);
        // And not by a convention of the caller: the serving loop's own call goes through it, the hook is
        // installed as a statement of its own (a comment does not count), and the hook reads the
        // panic's location and never its payload.
        let src = include_str!("main.rs");
        let call = src
            .find(concat!("let r = guarded(&method, &path, ", "|| {"))
            .expect("the serving loop must run `serve` through `guarded`");
        // `serve` is INSIDE that closure (before the answer is sent), not run beside it.
        let after = &src[call..];
        let closure = &after[..after.find("req.respond").unwrap()];
        assert!(
            closure.contains("serve("),
            "the closure the guard runs must be the one that calls `serve`"
        );
        assert!(
            src.lines()
                .any(|l| l.trim() == concat!("install_panic", "_hook();")),
            "the hook must be installed before the pool starts"
        );
        let hook_body = &src[src.find(concat!("fn install_panic", "_hook()")).unwrap()..];
        let hook_body = &hook_body[..hook_body.find("\n}\n").unwrap()];
        for forbidden in [
            concat!("pay", "load("),
            concat!("downcast", "_ref"),
            "{info",
        ] {
            assert!(
                !hook_body.contains(forbidden),
                "the hook must not print the panic's message ({forbidden})"
            );
        }
    }

    /// The answer for a send has no text and no state: the app reads an error with text as "nothing
    /// was sent" and a bare 5xx as "ask the record", and a failure may come after a broadcast.
    #[test]
    fn the_answer_for_a_send_that_failed_unexpectedly_makes_no_claim() {
        let r = guarded(&Method::Post, "/api/vault/proposals/p1/send", || {
            panic!("after the broadcast")
        });
        assert_eq!(r.status, 500);
        let body: serde_json::Value = serde_json::from_str(&r.body).unwrap();
        for key in ["error", "state", "txid", "reason"] {
            assert!(body.get(key).is_none(), "{key} in {}", r.body);
        }
        // The same path with a query string, and the other routes keep their text.
        let q = guarded(&Method::Post, "/api/vault/proposals/p1/send?x=1", || {
            panic!("again")
        });
        assert!(!q.body.contains("error"), "{}", q.body);
        let other = guarded(&Method::Post, "/api/vault/proposals/p1/refuse", || {
            panic!("no")
        });
        assert!(other.body.contains(REQUEST_PANICKED_TEXT), "{}", other.body);
    }

    /// The line a failed handler leaves in the log carries a place and nothing it was holding.
    #[test]
    fn the_panic_line_names_the_place_and_nothing_else() {
        assert_eq!(
            panic_line(Some(("src/x.rs", 42))),
            "konclave-helper: a request handler panicked at src/x.rs:42"
        );
        assert_eq!(
            panic_line(None),
            "konclave-helper: a request handler panicked"
        );
    }

    /// A send whose list holds a key that cannot be sealed to is refused before the engine is
    /// touched, not after its transaction has been built and proved.
    #[cfg(unix)]
    #[test]
    fn a_send_to_a_device_list_with_an_unusable_key_is_refused_before_the_engine() {
        let st = HelperState::new();
        seed(&st, "relayv");
        let mut c = cfg();
        let (fake, log) = fake_devtool(&c.vaults_dir, None);
        c.devtool = fake;
        a_ready_proposal(&c.vaults_dir, "relayv");
        every_seat_has_a_device(&c.vaults_dir, "relayv");
        // One more entry that is not a key: the list is complete for the seats, so the send would be
        // sealed to all of it.
        orchestrator::helper::upsert_device(&c.vaults_dir, "relayv", &"zz".repeat(32), None)
            .unwrap();
        let r = send_as(&st, &c, None);
        assert_eq!(r.status, 409, "{}", r.body);
        assert!(r.body.contains(DEVICE_LIST_UNUSABLE_TEXT), "{}", r.body);
        let ran = std::fs::read_to_string(&log).unwrap_or_default();
        assert!(!ran.contains("pczt"), "nothing was built: {ran}");
    }

    /// The refusal comes before every other check, not merely before the engine: a request that asks
    /// for a practice run is told so even when its relay is wrong, and a validly signed one does not
    /// spend its nonce.
    #[cfg(unix)]
    #[test]
    fn the_dry_run_refusal_comes_before_the_relay_and_the_write_gate() {
        use konclave_seal::WriteAction;
        let st = HelperState::new();
        seed(&st, "relayv");
        let mut c = cfg();
        let (fake, log) = fake_devtool(&c.vaults_dir, None);
        c.devtool = fake;
        a_ready_proposal(&c.vaults_dir, "relayv");
        let sk = alice_registers_seat_one(&c.vaults_dir, "relayv");
        let send = |body: serde_json::Value| {
            handle(
                &st,
                &c,
                &Method::Post,
                "/api/vault/proposals/p1/send",
                body.to_string().as_bytes(),
            )
        };

        // The three ways of not asking for the send: the flag true, the flag null, no flag at all. Each
        // is refused at the same place, ahead of everything else.
        let flags = [Some(json!(true)), Some(json!(null)), None];
        for (n, flag) in flags.into_iter().enumerate() {
            let with_flag = |mut body: serde_json::Value| {
                if let Some(flag) = &flag {
                    body["dry_run"] = flag.clone();
                }
                body
            };

            // A relay that is not ours: the missing ask is what is refused, not the relay.
            let r = send(with_flag(json!({ "vault": "relayv",
                "relay_base": "https://evil.example",
                "room": "0123456789abcdef0123456789abcdef" })));
            assert_eq!(r.status, 400, "{flag:?}: {}", r.body);
            assert!(r.body.contains(NO_DRY_RUN_TEXT), "{flag:?}: {}", r.body);

            // A validly signed send that does not ask for the send is refused, and its nonce is not
            // spent.
            let nonce = format!("n-practice-{n}");
            let fields = signed_as_seat_one(&sk, "relayv", WriteAction::Send, "p1", &nonce);
            let mut body = with_flag(json!({ "vault": "relayv", "relay_base": TEST_RELAY,
                "room": "0123456789abcdef0123456789abcdef" }));
            let extra: serde_json::Value = serde_json::from_str(&format!("{{{fields}}}")).unwrap();
            for (k, v) in extra.as_object().unwrap() {
                body[k] = v.clone();
            }
            let r = send(body);
            assert_eq!(r.status, 400, "{flag:?}: {}", r.body);
            assert!(r.body.contains(NO_DRY_RUN_TEXT), "{flag:?}: {}", r.body);
            assert!(
                !orchestrator::helper::write_nonce_seen(&c.vaults_dir, "relayv", &nonce),
                "{flag:?}: a refused request spent the nonce of its signature"
            );
        }
        let ran = std::fs::read_to_string(&log).unwrap_or_default();
        assert!(ran.is_empty(), "the engine was not touched: {ran}");
    }

    /// Every odd shape of the flag is refused before the engine: `null` as a practice run, anything
    /// that is not a boolean, the key twice, and bodies that are not a request at all.
    #[cfg(unix)]
    #[test]
    fn every_odd_shape_of_the_dry_run_flag_is_refused_before_the_engine() {
        let request = |extra: &str| {
            format!(
                r#"{{"vault":"relayv","relay_base":"{TEST_RELAY}","room":"0123456789abcdef0123456789abcdef"{extra}}}"#
            )
            .into_bytes()
        };
        let cases: Vec<(&str, Vec<u8>, &str)> = vec![
            ("null", request(r#","dry_run":null"#), NO_DRY_RUN_TEXT),
            ("a string", request(r#","dry_run":"false""#), "invalid json"),
            ("a number", request(r#","dry_run":0"#), "invalid json"),
            ("a list", request(r#","dry_run":[false]"#), "invalid json"),
            (
                "the key twice",
                request(r#","dry_run":true,"dry_run":false"#),
                "invalid json",
            ),
            ("an empty body", Vec::new(), "invalid json"),
            ("bytes that are not text", vec![0xff; 4096], "invalid json"),
        ];
        for (name, body, text) in cases {
            let st = HelperState::new();
            seed(&st, "relayv");
            let mut c = cfg();
            let (fake, log) = fake_devtool(&c.vaults_dir, None);
            c.devtool = fake;
            a_ready_proposal(&c.vaults_dir, "relayv");
            every_seat_has_a_device(&c.vaults_dir, "relayv");
            let r = handle(
                &st,
                &c,
                &Method::Post,
                "/api/vault/proposals/p1/send",
                &body,
            );
            assert_eq!(r.status, 400, "{name}: {}", r.body);
            assert!(r.body.contains(text), "{name}: {}", r.body);
            let ran = std::fs::read_to_string(&log).unwrap_or_default();
            assert!(ran.is_empty(), "{name}: the engine was not touched: {ran}");
        }
    }

    /// The signature of a signed write is the caller's: whatever it holds, the answer is a refusal.
    #[cfg(unix)]
    #[test]
    fn a_signed_write_with_a_signature_that_is_not_hex_is_refused() {
        let st = HelperState::new();
        seed(&st, "relayv");
        let c = cfg();
        a_ready_proposal(&c.vaults_dir, "relayv");
        let _sk = alice_registers_seat_one(&c.vaults_dir, "relayv");
        for sig in ["€€", "ab€c", &"€".repeat(64), &"+f".repeat(64)] {
            let body = json!({ "vault": "relayv", "member": "alice", "seat": 1,
                "ts": 1_700_000_000_000i64, "nonce": "n-bad", "sig": sig })
            .to_string();
            let r = handle(
                &st,
                &c,
                &Method::Post,
                "/api/vault/proposals/p1/approve",
                body.as_bytes(),
            );
            assert!(
                (400..500).contains(&r.status),
                "{sig:?}: {} {}",
                r.status,
                r.body
            );
        }
    }

    /// The proposal is authorized under the vault the request names; its record is keyed by its own.
    /// A proposal file that says it belongs to another vault is not that vault's to send.
    #[test]
    fn a_proposal_that_belongs_to_another_vault_is_not_sent() {
        let st = HelperState::new();
        seed(&st, "relayv");
        let c = cfg();
        a_ready_proposal(&c.vaults_dir, "relayv");
        let path = c
            .vaults_dir
            .join("relayv")
            .join("proposals")
            .join("p1.json");
        let text = std::fs::read_to_string(&path)
            .unwrap()
            .replace("\"vault_id\":\"relayv\"", "\"vault_id\":\"other\"");
        std::fs::write(&path, text).unwrap();
        let body = json!({ "vault": "relayv", "relay_base": TEST_RELAY,
            "room": "0123456789abcdef0123456789abcdef", "dry_run": false })
        .to_string();
        let r = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/proposals/p1/send",
            body.as_bytes(),
        );
        assert_eq!(r.status, 404, "{}", r.body);
    }

    #[cfg(unix)]
    fn a_proposal_with_a_bad_destination(dir: &std::path::Path) {
        let p = HelperProposal {
            to: "not-an-address".into(),
            ..load_proposal(dir, "relayv", "p1", now_unix()).unwrap()
        };
        orchestrator::helper::save_proposal(dir, &p).unwrap();
    }

    /// The plan is validated INSIDE the gate, after an earlier send has been settled: a payment
    /// already made is recorded even when its lines no longer validate, and one that was never made
    /// is refused as invalid.
    #[cfg(unix)]
    #[test]
    fn a_plan_that_does_not_validate_is_refused_after_settling_not_before() {
        let txid = "11".repeat(32);

        // No earlier send: the proposal is refused for what it is.
        let st = HelperState::new();
        seed(&st, "relayv");
        let mut c = cfg();
        let (fake, log) = fake_devtool(&c.vaults_dir, None);
        c.devtool = fake;
        a_ready_proposal(&c.vaults_dir, "relayv");
        a_proposal_with_a_bad_destination(&c.vaults_dir);
        let r = real_send(&st, &c);
        assert_eq!(r.status, 400, "{}", r.body);
        assert!(!std::fs::read_to_string(&log)
            .map(|t| t.contains("pczt"))
            .unwrap_or(false));

        // An earlier send found mined: recorded, not refused.
        let st = HelperState::new();
        seed(&st, "relayv");
        let mut c = cfg();
        let (fake, _log) = fake_devtool(&c.vaults_dir, Some(&txid));
        c.devtool = fake;
        a_ready_proposal(&c.vaults_dir, "relayv");
        a_proposal_with_a_bad_destination(&c.vaults_dir);
        held_send(&c.vaults_dir, &txid);
        let r = real_send(&st, &c);
        assert_eq!(r.status, 200, "{}", r.body);
        let saved = load_proposal(&c.vaults_dir, "relayv", "p1", now_unix()).unwrap();
        assert_eq!(saved.state, "sent");
    }

    // ---- device registration: write-once seats, valid keys, an unreadable registry fails closed ----

    /// The hex of a real Ed25519 verifying key, derived from a one-byte seed: canonical, not weak.
    fn real_write_key(n: u8) -> String {
        ed25519_dalek::SigningKey::from_bytes(&[n; 32])
            .verifying_key()
            .as_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }

    /// A vault the registration route can find: a 64-hex id (the route validates it first) with
    /// `total` = 3 (what `seed` registers) and no read key, so no token is needed.
    fn device_vault(st: &HelperState, tag: &str) -> String {
        let id = tag.repeat(32);
        seed(st, &id);
        id
    }

    fn register(
        st: &HelperState,
        c: &HelperConfig,
        vault: &str,
        comms: &str,
        seat: Option<u16>,
        write: Option<&str>,
    ) -> Resp {
        let mut body = json!({ "group_key": vault, "device_pub": comms });
        if let Some(s) = seat {
            body["seat"] = json!(s);
        }
        if let Some(w) = write {
            body["write_pub"] = json!(w);
        }
        handle(
            st,
            c,
            &Method::Post,
            "/api/vault/devicekey",
            body.to_string().as_bytes(),
        )
    }

    fn registry(c: &HelperConfig, vault: &str) -> String {
        std::fs::read_to_string(c.vaults_dir.join(vault).join("device-keys.json"))
            .unwrap_or_default()
    }

    /// V1: a member who can see a device's comms key (every member can) re-registers it with a write
    /// key of their own. The record must keep the key it was registered with.
    #[test]
    fn a_member_cannot_swap_the_write_key_of_a_registered_seat() {
        let st = HelperState::new();
        let v = device_vault(&st, "a1");
        let c = cfg();
        let comms = "aa".repeat(32);
        let (w_victim, w_attacker) = (real_write_key(1), real_write_key(2));
        assert_eq!(
            register(&st, &c, &v, &comms, Some(2), Some(&w_victim)).status,
            200
        );

        let r = register(&st, &c, &v, &comms, Some(2), Some(&w_attacker));
        assert_eq!(r.status, 409, "{}", r.body);
        assert!(registry(&c, &v).contains(&w_victim));
        assert!(!registry(&c, &v).contains(&w_attacker));
    }

    /// V2: the same device record moved to another seat with the attacker's key.
    #[test]
    fn a_member_cannot_move_a_registered_device_to_another_seat() {
        let st = HelperState::new();
        let v = device_vault(&st, "a2");
        let c = cfg();
        let comms = "aa".repeat(32);
        let (w_victim, w_attacker) = (real_write_key(1), real_write_key(2));
        assert_eq!(
            register(&st, &c, &v, &comms, Some(2), Some(&w_victim)).status,
            200
        );

        let r = register(&st, &c, &v, &comms, Some(3), Some(&w_attacker));
        assert_eq!(r.status, 409, "{}", r.body);
        let keys = orchestrator::helper::load_device_records(&c.vaults_dir, &v).unwrap();
        assert_eq!(keys.len(), 1);
        assert_eq!(
            (keys[0].seat, keys[0].write.as_deref()),
            (Some(2), Some(w_victim.as_str()))
        );
    }

    /// What every legitimate path presents: the SAME `(comms, seat, write)`. Unlock after a reload,
    /// an import after clearing storage, a new browser, a reinstall and a passphrase change all
    /// derive both keys from the stored KeyPackage, so each answers `added: false`.
    #[test]
    fn presenting_the_same_registration_again_changes_nothing() {
        let st = HelperState::new();
        let v = device_vault(&st, "a3");
        let c = cfg();
        let comms = "aa".repeat(32);
        let w = real_write_key(1);
        let first = register(&st, &c, &v, &comms, Some(2), Some(&w));
        assert_eq!(
            (first.status, first.body.contains("\"added\":true")),
            (200, true)
        );
        for _ in 0..3 {
            let again = register(&st, &c, &v, &comms, Some(2), Some(&w));
            assert_eq!(again.status, 200, "{}", again.body);
            assert!(again.body.contains("\"added\":false"), "{}", again.body);
        }
    }

    /// A device on an older build registers its comms key only. After it has a seat and key on
    /// record, a comms-only message is not a conflict and not a change.
    #[test]
    fn a_comms_only_registration_of_a_bound_device_is_a_no_op() {
        let st = HelperState::new();
        let v = device_vault(&st, "a4");
        let c = cfg();
        let comms = "aa".repeat(32);
        let w = real_write_key(1);
        register(&st, &c, &v, &comms, Some(1), Some(&w));
        let r = register(&st, &c, &v, &comms, None, None);
        assert_eq!(r.status, 200, "{}", r.body);
        assert!(r.body.contains("\"added\":false"), "{}", r.body);
        assert!(registry(&c, &v).contains(&w));
    }

    /// A record that registered for sealing before write keys existed gains its seat once: that is
    /// how every vault upgrades, and it stays allowed.
    #[test]
    fn a_comms_only_record_gains_its_seat_and_key_once() {
        let st = HelperState::new();
        let v = device_vault(&st, "a5");
        let c = cfg();
        let comms = "aa".repeat(32);
        let w = real_write_key(1);
        assert!(register(&st, &c, &v, &comms, None, None)
            .body
            .contains("\"added\":true"));
        let bind = register(&st, &c, &v, &comms, Some(1), Some(&w));
        assert_eq!(bind.status, 200, "{}", bind.body);
        assert!(bind.body.contains("\"added\":true"), "{}", bind.body);
        let rebind = register(&st, &c, &v, &comms, Some(1), Some(&real_write_key(9)));
        assert_eq!(
            rebind.status, 409,
            "once bound, the key is fixed: {}",
            rebind.body
        );
    }

    #[test]
    fn a_seat_outside_the_vault_is_refused() {
        let st = HelperState::new();
        let v = device_vault(&st, "a6"); // total = 3
        let c = cfg();
        let w = real_write_key(1);
        for seat in [0u16, 4, 100, u16::MAX] {
            let r = register(&st, &c, &v, &"aa".repeat(32), Some(seat), Some(&w));
            assert_eq!(r.status, 400, "seat {seat}: {}", r.body);
        }
        assert_eq!(registry(&c, &v), "", "nothing was written");
        assert_eq!(
            register(&st, &c, &v, &"aa".repeat(32), Some(3), Some(&w)).status,
            200,
            "the last seat is inside"
        );
    }

    /// A3: a small-order comms key makes every sealed send and `/ufvk` fail until someone edits the
    /// file by hand. It is refused at registration.
    #[test]
    fn a_low_order_comms_key_is_refused_at_registration() {
        let st = HelperState::new();
        let v = device_vault(&st, "a7");
        let c = cfg();
        let identity = format!("01{}", "00".repeat(31));
        for bad in ["00".repeat(32), identity] {
            let r = register(&st, &c, &v, &bad, None, None);
            assert_eq!(r.status, 400, "{bad}: {}", r.body);
        }
        assert_eq!(registry(&c, &v), "");
    }

    /// One spelling per key: lower case.
    #[test]
    fn a_comms_key_has_one_spelling() {
        let st = HelperState::new();
        let v = device_vault(&st, "a8");
        let c = cfg();
        assert_eq!(
            register(&st, &c, &v, &"AA".repeat(32), None, None).status,
            400
        );
        assert_eq!(
            register(&st, &c, &v, &"aa".repeat(32), None, None).status,
            200
        );
    }

    #[test]
    fn a_write_key_that_is_not_a_canonical_strong_point_is_refused() {
        let st = HelperState::new();
        let v = device_vault(&st, "a9");
        let c = cfg();
        let comms = "aa".repeat(32);
        let identity = format!("01{}", "00".repeat(31));
        // A valid point written in a non-canonical way: y = 2^255 - 13 + 3, which is y = 3 again.
        // Only a check that re-encodes the point sees it (`to_bytes()` hands the input back).
        let alias = format!("f0{}7f", "ff".repeat(30));
        for (name, bad) in [
            ("the identity point", identity),
            ("a non-canonical alias", alias),
            ("bytes that decode to no point", "dd".repeat(32)),
            ("upper case", real_write_key(1).to_uppercase()),
        ] {
            let r = register(&st, &c, &v, &comms, Some(1), Some(&bad));
            assert_eq!(r.status, 400, "{name}: {}", r.body);
        }
        assert_eq!(registry(&c, &v), "");
    }

    /// The semantic checks come AFTER the read-key gate: a stranger holding only the vault id learns
    /// nothing about what a valid registration looks like, and is told to authenticate.
    #[test]
    fn a_stranger_is_asked_for_the_read_key_before_the_registration_is_judged() {
        let st = HelperState::new();
        let v = device_vault(&st, "b1");
        let c = cfg();
        set_read_key(&c.vaults_dir, &v, &"ab".repeat(32)).unwrap();
        let r = register(&st, &c, &v, &"00".repeat(32), Some(9), Some("nonsense"));
        assert_eq!(r.status, 401, "{}", r.body);
    }

    /// An unparseable registry is NOT an empty one. An empty one means no write keys were ever
    /// registered, which leaves a vault open to unsigned writes; a half-written one is the trace of
    /// a cut write, and reading it as empty would turn the gate off for the vault whose keys it held.
    fn gated_vault_with_a_registry_that_will_break(
        st: &HelperState,
        tag: &str,
    ) -> (String, HelperConfig) {
        let v = device_vault(st, tag);
        let c = cfg();
        let _ =
            orchestrator::helper::claim_members(&c.vaults_dir, &v, &["alice".into(), "bob".into()]);
        let now = now_unix();
        let mut p = HelperProposal {
            id: "p1".into(),
            vault_id: v.clone(),
            kind: "payment".into(),
            to: "u1dest".into(),
            amount_zat: 1000,
            memo: None,
            title: None,
            lines: vec![],
            proposer: "alice".into(),
            state: "pending".into(),
            approvals: vec![],
            refusals: vec![],
            votes: vec![],
            threshold: 2,
            total: 2,
            created_at_unix: now,
            expiry_unix: now + 86_400,
            txid: None,
        };
        p.recompute_with(now, &orchestrator::helper::VoteBasis::default().as_basis());
        orchestrator::helper::save_proposal(&c.vaults_dir, &p).unwrap();
        // Alice registered her key, so the vault is gated.
        let r = register(
            st,
            &c,
            &v,
            &"aa".repeat(32),
            Some(1),
            Some(&real_write_key(1)),
        );
        assert_eq!(r.status, 200, "{}", r.body);
        (v, c)
    }

    fn unsigned_approve(st: &HelperState, c: &HelperConfig, v: &str) -> Resp {
        handle(
            st,
            c,
            &Method::Post,
            "/api/vault/proposals/p1/approve",
            format!(r#"{{"vault":"{v}","member":"alice"}}"#).as_bytes(),
        )
    }

    #[test]
    fn an_unparseable_device_registry_refuses_an_unsigned_vote() {
        let breaks: [(&str, &[u8]); 4] = [
            ("half a record", br#"[{"comms":"aa","seat":1,"wri"#),
            ("zero bytes, the trace of a cut write", b""),
            ("only spaces", b"   \n"),
            ("garbage", b"\xff\xfe not json"),
        ];
        for (i, (name, bytes)) in breaks.iter().enumerate() {
            let st = HelperState::new();
            let (v, c) = gated_vault_with_a_registry_that_will_break(&st, &format!("c{i}"));
            // Sanity: while the registry is fine, an unsigned vote is refused.
            assert_eq!(unsigned_approve(&st, &c, &v).status, 401);
            std::fs::write(c.vaults_dir.join(&v).join("device-keys.json"), bytes).unwrap();
            let r = unsigned_approve(&st, &c, &v);
            assert_eq!(r.status, 503, "{name}: {}", r.body);
        }
    }

    #[test]
    fn a_registry_that_is_a_directory_refuses_an_unsigned_vote() {
        let st = HelperState::new();
        let (v, c) = gated_vault_with_a_registry_that_will_break(&st, "d1");
        let path = c.vaults_dir.join(&v).join("device-keys.json");
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        assert_eq!(unsigned_approve(&st, &c, &v).status, 503);
    }

    /// The opposite guards: a registry that is absent, empty (`[]`) or the legacy flat list is a
    /// vault with no write keys, and stays open exactly as before (ADR-0011 D5).
    #[test]
    fn an_absent_empty_or_legacy_registry_is_still_an_open_vault() {
        for (i, content) in [None, Some("[]"), Some(r#"["aa","bb"]"#)]
            .iter()
            .enumerate()
        {
            let st = HelperState::new();
            let (v, c) = gated_vault_with_a_registry_that_will_break(&st, &format!("e{i}"));
            let path = c.vaults_dir.join(&v).join("device-keys.json");
            match content {
                None => std::fs::remove_file(&path).unwrap(),
                Some(text) => std::fs::write(&path, text).unwrap(),
            }
            assert_eq!(unsigned_approve(&st, &c, &v).status, 200, "{content:?}");
        }
    }

    /// An unreadable registry is never "healed" by a registration: starting from empty would drop
    /// every other seat's key and make the vault first-come for all of them.
    #[test]
    fn an_unreadable_registry_is_never_rewritten_by_a_registration() {
        let st = HelperState::new();
        let (v, c) = gated_vault_with_a_registry_that_will_break(&st, "f1");
        let path = c.vaults_dir.join(&v).join("device-keys.json");
        let broken: &[u8] = br#"[{"comms":"aa","seat":1,"wri"#;
        std::fs::write(&path, broken).unwrap();

        let r = register(
            &st,
            &c,
            &v,
            &"bb".repeat(32),
            Some(2),
            Some(&real_write_key(2)),
        );
        assert_eq!(r.status, 503, "{}", r.body);
        assert_eq!(
            std::fs::read(&path).unwrap(),
            broken,
            "the file is untouched"
        );
    }

    /// `/ufvk` with a registry it cannot read answers 503 instead of the viewing key in clear: the
    /// code already says a vault with devices whose seal fails must not fall back to plaintext.
    #[test]
    fn an_unreadable_registry_does_not_serve_the_viewing_key_in_clear() {
        let st = HelperState::new();
        let (v, c) = gated_vault_with_a_registry_that_will_break(&st, "f2");
        let tok = "ab".repeat(32);
        set_read_key(&c.vaults_dir, &v, &tok).unwrap();
        std::fs::write(
            c.vaults_dir.join(&v).join("device-keys.json"),
            b"{ not a registry",
        )
        .unwrap();
        let r = handle_with_token(
            &st,
            &c,
            &Method::Get,
            &format!("/api/vault/ufvk?vault={v}"),
            b"",
            Some(&tok),
        );
        assert_eq!(r.status, 503, "{}", r.body);
        assert!(
            !r.body.contains("uviewtest"),
            "no viewing key in the answer: {}",
            r.body
        );
    }

    fn plain_hex(b: &[u8]) -> String {
        b.iter().map(|x| format!("{x:02x}")).collect()
    }

    /// The REAL device-side derivations (konclave-seal, the same code the wasm build runs) feed the
    /// REAL registration door: no legitimate (comms, write) pair may be refused. 300 distinct
    /// pseudo-KeyPackages, each registered on its own vault.
    #[test]
    fn every_pair_a_real_device_derives_is_accepted_by_the_door() {
        let mut state: u64 = 0x9E37_79B9_7F4A_7C15;
        let mut next = || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };
        let dir = std::env::temp_dir().join(format!("konclave-x1-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut refused = Vec::new();
        let n: u32 = 300;
        for i in 0..n {
            let kp: Vec<u8> = (0..120).map(|_| (next() >> 24) as u8).collect();
            let comms = plain_hex(&konclave_seal::device_key_from_share(&kp).public_bytes());
            let seed = konclave_seal::write_key_seed_from_share(&kp);
            let write = plain_hex(
                ed25519_dalek::SigningKey::from_bytes(&seed)
                    .verifying_key()
                    .as_bytes(),
            );
            let seat = 1 + (i % 3) as u16;
            let r = orchestrator::helper::register_device(
                &dir,
                &format!("v{i:05}"),
                3,
                &comms,
                Some(seat),
                Some(&write),
            );
            if !matches!(r, Ok(true)) {
                refused.push((i, comms, write, format!("{r:?}")));
            }
        }
        std::fs::remove_dir_all(&dir).ok();
        assert!(
            refused.is_empty(),
            "legitimate keys refused: {:?}",
            &refused[..refused.len().min(3)]
        );
    }

    /// Sixteen threads register the SAME device on the SAME seat with sixteen different write keys,
    /// through `serve` (the vault lock the workers take). Exactly one wins, the rest are conflicts, and
    /// the registry holds exactly the winner. 40 rounds, each on its own vault.
    #[test]
    fn concurrent_conflicting_registrations_have_one_winner() {
        for round in 0..40u32 {
            let st = HelperState::new();
            let v = device_vault(&st, &format!("{:02x}", round));
            let c = cfg();
            let locks = concurrency::VaultLocks::new();
            let limits = admission::Limits::new();
            let comms = "aa".repeat(32);
            let barrier = std::sync::Barrier::new(16);
            let outcomes: Vec<(u16, String, String)> = std::thread::scope(|s| {
                let hs: Vec<_> = (0..16u8)
                    .map(|k| {
                        let (st, c, locks, limits, barrier, v, comms) =
                            (&st, &c, &locks, &limits, &barrier, &v, &comms);
                        s.spawn(move || {
                            let w = real_write_key(k + 1);
                            let body = json!({"group_key": v, "device_pub": comms, "seat": 2, "write_pub": w}).to_string();
                            barrier.wait();
                            let r = serve(st, c, locks, limits, &CLIENT, T0, &Method::Post,
                                          "/api/vault/devicekey", body.as_bytes(), None);
                            (r.status, r.body, w)
                        })
                    })
                    .collect();
                hs.into_iter().map(|h| h.join().unwrap()).collect()
            });
            let wins: Vec<_> = outcomes
                .iter()
                .filter(|o| o.0 == 200 && o.1.contains("\"added\":true"))
                .collect();
            // Every other one is a conflict, or (only a few requests may wait for one vault) the
            // busy answer the device retries on its next unlock.
            let others = outcomes
                .iter()
                .filter(|o| o.0 == 409 || (o.0 == 503 && o.1.contains("\"busy\":\"vault\"")))
                .count();
            assert_eq!(
                wins.len(),
                1,
                "round {round}: {:?}",
                outcomes.iter().map(|o| o.0).collect::<Vec<_>>()
            );
            assert_eq!(others, 15, "round {round}");
            let recs = orchestrator::helper::load_device_records(&c.vaults_dir, &v).unwrap();
            assert_eq!(recs.len(), 1, "round {round}");
            assert_eq!(
                recs[0].write.as_deref(),
                Some(wins[0].2.as_str()),
                "round {round}: the registry holds the winner"
            );
        }
    }

    /// A legacy vault registered with total = 0 keeps `seat >= 1` only (the documented rule).
    #[test]
    fn a_legacy_vault_with_no_total_accepts_any_seat_from_one() {
        let st = HelperState::new();
        let id = "b3".repeat(32);
        st.insert(VaultRegistration {
            vault_id: id.clone(),
            address: format!("utest1{id}"),
            ufvk: format!("uviewtest1{id}"),
            wallet_dir: format!("/tmp/{id}/wallet"),
            account: format!("acct-{id}"),
            threshold: 0,
            total: 0,
            change_receiver: String::new(),
            birthday: None,
            cp: None,
            created_at_unix: None,
        });
        let c = cfg();
        let w = real_write_key(1);
        assert_eq!(
            register(&st, &c, &id, &"aa".repeat(32), Some(0), Some(&w)).status,
            400
        );
        let r = register(&st, &c, &id, &"aa".repeat(32), Some(7), Some(&w));
        assert_eq!(r.status, 200, "{}", r.body);
    }

    /// Padding around a key is trimmed, as the route always did.
    #[test]
    fn padded_keys_are_trimmed_not_refused() {
        let st = HelperState::new();
        let v = device_vault(&st, "b4");
        let c = cfg();
        let w = real_write_key(1);
        let r = register(
            &st,
            &c,
            &v,
            &format!(" {} ", "aa".repeat(32)),
            Some(1),
            Some(&format!(" {w}\n")),
        );
        assert_eq!(r.status, 200, "{}", r.body);
        let recs = orchestrator::helper::load_device_records(&c.vaults_dir, &v).unwrap();
        assert_eq!(recs[0].comms, "aa".repeat(32));
        assert_eq!(recs[0].write.as_deref(), Some(w.as_str()));
        // And the padded spelling of the same registration is the same device, not a second record.
        let again = register(
            &st,
            &c,
            &v,
            &"aa".repeat(32),
            Some(1),
            Some(&format!("{w} ")),
        );
        assert_eq!(again.status, 200, "{}", again.body);
        assert!(again.body.contains("\"added\":false"), "{}", again.body);
    }

    /// A seat without a key, or a key without a seat, is not a registration.
    #[test]
    fn a_half_pair_is_refused() {
        let st = HelperState::new();
        let v = device_vault(&st, "b5");
        let c = cfg();
        let w = real_write_key(1);
        assert_eq!(
            register(&st, &c, &v, &"aa".repeat(32), Some(1), None).status,
            400
        );
        assert_eq!(
            register(&st, &c, &v, &"aa".repeat(32), None, Some(&w)).status,
            400
        );
        assert_eq!(registry(&c, &v), "");
    }

    /// A registry the coordinator has no permission to read is unreadable, not empty (EACCES).
    #[cfg(unix)]
    #[test]
    fn a_registry_without_permission_refuses_an_unsigned_vote() {
        use std::os::unix::fs::PermissionsExt;
        let st = HelperState::new();
        let (v, c) = gated_vault_with_a_registry_that_will_break(&st, "b6");
        let path = c.vaults_dir.join(&v).join("device-keys.json");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o000)).unwrap();
        if std::fs::read(&path).is_ok() {
            eprintln!("a user that ignores file modes: skipped");
            return;
        }
        let r = unsigned_approve(&st, &c, &v);
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(r.status, 503, "{}", r.body);
    }

    /// Keys of the wrong LENGTH are refused (66 and 62 hex characters).
    #[test]
    fn a_key_of_the_wrong_length_is_refused() {
        let st = HelperState::new();
        let v = device_vault(&st, "b7");
        let c = cfg();
        let w = real_write_key(1);
        for comms in [format!("{}ab", "aa".repeat(32)), "aa".repeat(31)] {
            assert_eq!(
                register(&st, &c, &v, &comms, None, None).status,
                400,
                "{comms}"
            );
        }
        for write in [format!("{w}ab"), w[..62].to_string()] {
            assert_eq!(
                register(&st, &c, &v, &"aa".repeat(32), Some(1), Some(&write)).status,
                400,
                "{write}"
            );
        }
        assert_eq!(registry(&c, &v), "");
    }

    /// A legacy flat registry with an UPPER-CASE comms key: the lower-case registration of the same
    /// key is the same device (it gains its seat), not a second record.
    #[test]
    fn a_legacy_upper_case_entry_is_the_same_device() {
        let st = HelperState::new();
        let v = device_vault(&st, "b8");
        let c = cfg();
        std::fs::create_dir_all(c.vaults_dir.join(&v)).unwrap();
        let upper = "AA".repeat(32);
        std::fs::write(
            c.vaults_dir.join(&v).join("device-keys.json"),
            format!(r#"["{upper}"]"#),
        )
        .unwrap();
        let w = real_write_key(1);
        let r = register(&st, &c, &v, &"aa".repeat(32), Some(1), Some(&w));
        assert_eq!(r.status, 200, "{}", r.body);
        let recs = orchestrator::helper::load_device_records(&c.vaults_dir, &v).unwrap();
        assert_eq!(recs.len(), 1, "one device, not two: {recs:?}");
        assert_eq!(recs[0].seat, Some(1));
    }

    /// Every governance write refuses on an unreadable registry BEFORE it has an effect: a payment
    /// proposal, a rename, a refusal, a send. (The shipped test covers an approval only.)
    #[test]
    fn every_governance_write_refuses_on_an_unreadable_registry() {
        let st = HelperState::new();
        let (v, c) = gated_vault_with_a_registry_that_will_break(&st, "b9");
        std::fs::write(c.vaults_dir.join(&v).join("device-keys.json"), b"").unwrap();
        let before = std::fs::read_dir(c.vaults_dir.join(&v).join("proposals"))
            .map(|d| d.count())
            .unwrap_or(0);
        let post = |path: &str, body: String| handle(&st, &c, &Method::Post, path, body.as_bytes());
        let cases: Vec<(&str, String)> = vec![
            (
                "/api/vault/proposals/p1/refuse",
                format!(r#"{{"vault":"{v}","member":"alice"}}"#),
            ),
            (
                "/api/vault/proposals/p1/approve",
                format!(r#"{{"vault":"{v}","member":"alice"}}"#),
            ),
            (
                "/api/vault/proposals/p1/send",
                format!(
                    r#"{{"vault":"{v}","relay_base":"{TEST_RELAY}","room":"0123456789abcdef0123456789abcdef","dry_run":false}}"#
                ),
            ),
            (
                "/api/vault/members/rename",
                format!(r#"{{"vault":"{v}","old":"alice","new":"carol"}}"#),
            ),
            (
                "/api/vault/proposals",
                format!(r#"{{"vault":"{v}","proposer":"alice","to":"u1dest","amount_zat":1000}}"#),
            ),
            (
                "/api/vault/payroll",
                format!(
                    r#"{{"vault":"{v}","proposer":"alice","lines":[{{"label":"a","to":"u1dest","amount_zat":1000}}]}}"#
                ),
            ),
        ];
        let mut report = Vec::new();
        for (path, body) in cases {
            let r = post(path, body);
            report.push((path, r.status, r.body));
        }
        let after = std::fs::read_dir(c.vaults_dir.join(&v).join("proposals"))
            .map(|d| d.count())
            .unwrap_or(0);
        for (path, status, body) in &report {
            assert_eq!(*status, 503, "{path}: {body}");
            assert!(
                body.contains("device list cannot be read"),
                "{path}: {body}"
            );
        }
        assert_eq!(before, after, "no proposal was created");
    }

    /// A small-order comms key is refused on a SEATED registration too, and a bad write key on
    /// every seat (the shipped tests try the comms key with no seat and the write key on seat 1).
    #[test]
    fn the_key_checks_hold_on_every_seat_and_on_a_seated_registration() {
        let st = HelperState::new();
        let v = device_vault(&st, "c2");
        let c = cfg();
        let w = real_write_key(1);
        let r = register(&st, &c, &v, &"00".repeat(32), Some(1), Some(&w));
        assert_eq!(
            r.status, 400,
            "seated registration with a small-order comms key: {}",
            r.body
        );
        let identity = format!("01{}", "00".repeat(31));
        for seat in [1u16, 2, 3] {
            let r = register(&st, &c, &v, &"aa".repeat(32), Some(seat), Some(&identity));
            assert_eq!(
                r.status, 400,
                "identity write key on seat {seat}: {}",
                r.body
            );
        }
        assert_eq!(registry(&c, &v), "");
    }

    /// Every small-order point of Curve25519, in every spelling the encoding allows (canonical,
    /// non-canonical p, p+1, p-1, and the bit-255 aliases of each), is refused as a comms key by the
    /// real door; none may be accepted.
    #[test]
    fn every_small_order_spelling_is_refused_as_a_comms_key() {
        let le = |hex_be: &str| -> String {
            // the published u-coordinates are written big-endian; the wire is little-endian
            let mut b: Vec<u8> = konclave_seal::hex::decode(hex_be).unwrap();
            b.reverse();
            plain_hex(&b)
        };
        let order8_a = le("00b8495f16056286fdb1329ceb8d09da6ac49ff1fae35616aeb8413b7c7aebe0");
        let order8_b = le("57119fd0dd4e22d8868e1c58c45c44045bef839c55b1d0b1248c50a3bc959c5f");
        let p = format!("ed{}7f", "ff".repeat(30));
        let p_plus_1 = format!("ee{}7f", "ff".repeat(30));
        let p_minus_1 = format!("ec{}7f", "ff".repeat(30));
        let zero = "00".repeat(32);
        let one = format!("01{}", "00".repeat(31));
        let mut all = vec![zero, one, order8_a, order8_b, p, p_plus_1, p_minus_1];
        // the bit-255 alias of each
        let aliases: Vec<String> = all
            .iter()
            .map(|h| {
                let mut b: Vec<u8> = konclave_seal::hex::decode(h).unwrap();
                assert_eq!(b.len(), 32, "a small-order spelling is 32 bytes");
                b[31] |= 0x80;
                plain_hex(&b)
            })
            .collect();
        all.extend(aliases);
        let mut accepted = Vec::new();
        for (i, bad) in all.iter().enumerate() {
            let st = HelperState::new();
            let v = device_vault(&st, &format!("{:02x}", 0x50 + i));
            let c = cfg();
            let r = register(&st, &c, &v, bad, None, None);
            if r.status != 400 {
                accepted.push((bad.clone(), r.status, r.body));
            }
        }
        assert!(
            accepted.is_empty(),
            "small-order comms keys that were NOT refused: {accepted:?}"
        );
    }

    /// One rule, one implementation (CLAUDE.md §11): the hosted coordinator cannot broadcast except
    /// through `send_proposal`, which records the attempt first. The names are assembled here so
    /// this file does not contain them and trip itself.
    #[test]
    fn the_hosted_coordinator_names_no_way_to_broadcast_but_send_proposal() {
        let forbidden = [
            ["net_orchestrate", "_send"].concat(),
            ["net_prepare", "_send"].concat(),
            ["broadcast", "_signed"].concat(),
            ["pczt", "::send"].concat(),
            // The operator's wrappers, whole or aliased: the name is what matters, not a call.
            ["orchestrate", "_send"].concat(),
            [".broad", "cast("].concat(),
            ["send", "_with"].concat(),
            ["Send", "Steps"].concat(),
        ];
        fn walk(dir: &std::path::Path, forbidden: &[String], seen: &mut usize) {
            for entry in std::fs::read_dir(dir).unwrap().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    walk(&path, forbidden, seen);
                    continue;
                }
                if path.extension().and_then(|e| e.to_str()) != Some("rs") {
                    continue;
                }
                *seen += 1;
                let text = std::fs::read_to_string(&path).unwrap();
                for name in forbidden {
                    assert!(
                        !text.contains(name.as_str()),
                        "{} names {name}: broadcast only through send_proposal",
                        path.display()
                    );
                }
            }
        }
        let mut seen = 0;
        walk(
            &std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
            &forbidden,
            &mut seen,
        );
        assert!(seen > 0);
    }

    #[test]
    fn parse_mem_available_reads_the_meminfo_line() {
        let meminfo = "MemTotal:        2048000 kB\nMemFree:          123456 kB\nMemAvailable:     524288 kB\nBuffers:            1000 kB\n";
        assert_eq!(parse_mem_available_mb(meminfo), Some(512)); // 524288 kB / 1024 = 512 MiB
    }

    #[test]
    fn parse_mem_available_none_when_absent_or_garbage() {
        assert_eq!(parse_mem_available_mb("MemFree: 1000 kB\n"), None);
        assert_eq!(
            parse_mem_available_mb("MemAvailable: not-a-number kB\n"),
            None
        );
        assert_eq!(parse_mem_available_mb(""), None);
    }

    #[test]
    fn over_capacity_disabled_by_default() {
        // With MIN_PROVE_MB unset, the guard never blocks (default behavior unchanged).
        std::env::remove_var("MIN_PROVE_MB");
        assert!(!over_capacity());
    }

    fn cfg() -> HelperConfig {
        HelperConfig {
            zcash_sign: PathBuf::from("/nonexistent/zcash-sign"),
            devtool: PathBuf::from("/nonexistent/zcash-devtool"),
            servers: orchestrator::lightclient::Servers::parse("testnet.zec.rocks:443", "test"),
            network: "test".into(),
            konclave_signer: PathBuf::from("/nonexistent/konclave-signer"),
            // A FRESH directory per call, so no test can see what another wrote - and, more to
            // the point, so no test can see what a PREVIOUS RUN wrote. Every test shared
            // `/tmp/helper-vaults`, which made anything asserting a "before" state fail on its
            // first line once an earlier run had registered something. That cost me twice today
            // and looked like a bug in the code under test both times.
            //
            // A test calling `cfg()` twice therefore gets two directories; the few that did were
            // hoisted to call it once.
            vaults_dir: {
                use std::sync::atomic::{AtomicU64, Ordering};
                static N: AtomicU64 = AtomicU64::new(0);
                let dir = std::env::temp_dir().join(format!(
                    "konclave-helper-test-{}-{}",
                    std::process::id(),
                    N.fetch_add(1, Ordering::Relaxed)
                ));
                let _ = std::fs::create_dir_all(&dir);
                dir
            },
            relays: vec![TEST_RELAY.into()],
            send_max_polls: orchestrator::helper::DEFAULT_SEND_MAX_POLLS,
            fee_switch: Default::default(),
            clock: orchestrator::helper::now_secs,
        }
    }

    /// The one relay the test coordinator is configured to publish to (#270).
    const TEST_RELAY: &str = "https://relay.test";

    #[test]
    fn the_vault_info_publishes_the_change_receiver_and_still_withholds_the_ufvk() {
        // #281 needs the device to learn the vault's internal change address, because it cannot
        // derive one. It must NOT learn the UFVK doing so: an address grants no ability to detect
        // shielded notes, a viewing key does. Both halves are asserted here so a future widening of
        // this payload has to break a test rather than slip through.
        let st = HelperState::new();
        seed(&st, "aaaa");
        let v = vault_value(&cfg().vaults_dir, &st.get("aaaa").expect("seeded"));
        assert_eq!(v["change_receiver"], "utest1changeaaaa");
        assert_eq!(v["address"], "utest1aaaa");
        assert!(v.get("ufvk").is_none(), "the UFVK must never be published");
        assert!(
            v.get("account").is_none(),
            "the wallet account must never be published"
        );
    }

    fn seed(state: &HelperState, id: &str) {
        state.insert(VaultRegistration {
            vault_id: id.into(),
            address: format!("utest1{id}"),
            ufvk: format!("uviewtest1{id}"),
            wallet_dir: format!("/tmp/{id}/wallet"),
            account: format!("acct-{id}"),
            threshold: 2,
            total: 3,
            change_receiver: format!("utest1change{id}"),
            birthday: Some(3_400_000),
            cp: None,
            created_at_unix: None,
        });
    }

    // #522. "Is what production runs what main says?" had no answer that did not rest on someone
    // remembering the procedure. On 2026-09-16 the deployed helper was nine days behind main and
    // nothing said so; the next day a fix was deployed and the only evidence it arrived was the
    // sequence of steps taken. #466 is the same gap with money on it.
    #[test]
    fn health_says_which_build_is_answering() {
        let st = HelperState::new();
        let r = handle(&st, &cfg(), &Method::Get, "/api/health", b"");
        assert_eq!(r.status, 200);
        assert!(
            r.body.contains("helper_commit"),
            "health must name the build it is running: {}",
            r.body
        );
        assert!(
            r.body.contains("helper_built_at"),
            "and when it was built, since a commit alone does not distinguish two builds of it"
        );
        // The stamp must be a real answer. `unknown` is what build.rs reports when git is absent,
        // and a test that accepts it would pass on a binary that cannot say what it is - which is
        // the state this whole change exists to end.
        // No closing quote in the needle, on purpose. build.rs appends `-dirty` when the tree has
        // changes, so the real failure reads `unknown-dirty` and an exact match for `unknown` sails
        // past it. The first version of this assertion did exactly that, and only a red-check that
        // PRINTED the body caught it: the test passed while the binary said it did not know what it
        // was. A guard that holds only on a clean tree is not a guard.
        assert!(
            !r.body.contains("\"helper_commit\":\"unknown"),
            "the build stamp did not reach the binary: {}",
            r.body
        );
    }

    // The formatter is hand-rolled to keep a date crate out of a dependency surface an auditor
    // reads, so it carries the burden that choice implies: it is tested against known instants,
    // including the leap-year cases that are the whole reason civil-from-days is not obvious.
    #[test]
    fn the_build_time_formatter_agrees_with_known_instants() {
        assert_eq!(iso_from_epoch(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso_from_epoch(1), "1970-01-01T00:00:01Z");
        // 2000-02-29: a leap year because 400 divides it, the case a naive rule gets wrong.
        assert_eq!(iso_from_epoch(951_782_400), "2000-02-29T00:00:00Z");
        // 2100-03-01: NOT a leap year, because 100 divides it and 400 does not.
        assert_eq!(iso_from_epoch(4_107_542_400), "2100-03-01T00:00:00Z");
        assert_eq!(iso_from_epoch(1_789_629_713), "2026-09-17T07:21:53Z");
    }

    /// The forwarding setting is what a deploy has to confirm arrived, and the boot log is not
    /// something every operator can read. So health says it.
    #[test]
    fn health_says_which_forwarding_rule_is_in_force() {
        let st = HelperState::new();
        let r = handle(&st, &cfg(), &Method::Get, "/api/health", b"");
        let v: serde_json::Value = serde_json::from_str(&r.body).unwrap();
        assert!(v.get("trusted_proxy_hops").is_some(), "{}", r.body);
        // A test runs under the default rule, which is reported as `null`, not left out.
        assert!(v["trusted_proxy_hops"].is_null(), "{}", r.body);
        assert_eq!(
            v["trusted_proxy_hops"].as_u64().map(|n| n as usize),
            konclave_http::forwarding_rule().trusted_hops()
        );
    }

    /// Health lists each light-client server from the cache, and reading it starts no probe: with
    /// nothing probed every entry is `null`, whatever the servers are.
    #[test]
    fn health_lists_the_light_servers_from_the_cache_only() {
        use orchestrator::lightclient::{Info, Observed, Servers};
        let st = HelperState::new();
        let mut c = cfg();
        c.servers = Servers::parse("a.test:443,b.test:443,c.test:443", "main");
        let read = |c: &HelperConfig| -> serde_json::Value {
            let r = handle(&st, c, &Method::Get, "/api/health", b"");
            assert_eq!(r.status, 200);
            serde_json::from_str(&r.body).unwrap()
        };
        let v = read(&c);
        let list = v["light_servers"]
            .as_array()
            .expect("light_servers is a list");
        assert_eq!(list.len(), 3);
        assert_eq!(list[0]["host"], "a.test:443");
        assert!(list
            .iter()
            .all(|e| e["ok"].is_null() && e["height_lag"].is_null()));
        // What a probe round recorded is what health says.
        let answer = |h: u64| {
            Observed::Answered(Info {
                version: String::new(),
                chain: "main".into(),
                branch: "77190ad9".into(),
                height: h,
                subversion: String::new(),
            })
        };
        c.servers
            .record(vec![answer(100), answer(101), Observed::Failed]);
        let v = read(&c);
        assert_eq!(v["light_servers"][0]["ok"], true);
        assert_eq!(v["light_servers"][0]["chain"], "main");
        assert_eq!(v["light_servers"][2]["ok"], false);
        // One server, never probed: one entry, ok null.
        let one = read(&cfg());
        assert_eq!(one["light_servers"].as_array().unwrap().len(), 1);
        assert!(one["light_servers"][0]["ok"].is_null());
    }

    #[test]
    fn health_answers_without_saying_anything_about_the_vaults() {
        let st = HelperState::new();
        seed(&st, "aaaa");
        let r = handle(&st, &cfg(), &Method::Get, "/api/health", b"");
        assert_eq!(r.status, 200);
        assert!(r.body.contains("konclave-helper"));
        // No count, and above all no ids: health is liveness, not an inventory.
        assert!(!r.body.contains("vaults"));
        assert!(!r.body.contains("aaaa"));
    }

    #[test]
    fn get_vault_found_and_not_found() {
        let st = HelperState::new();
        seed(&st, "aaaa");
        let ok = handle(&st, &cfg(), &Method::Get, "/api/vault?vault=aaaa", b"");
        assert_eq!(ok.status, 200);
        assert!(ok.body.contains("utest1aaaa"));
        // Never leaks the UFVK or the account.
        assert!(!ok.body.contains("uviewtest1"));
        assert!(!ok.body.contains("acct-"));
        let miss = handle(&st, &cfg(), &Method::Get, "/api/vault?vault=zzzz", b"");
        assert_eq!(miss.status, 404);
    }

    /// The vault's UFVK is the whole transaction history: amounts, memos, counterparties. It is
    /// what makes an export self-sufficient (#214/#434 - today a share export cannot rebuild the
    /// vault, because the viewing key exists only on this volume). Handing it out is therefore
    /// worth doing and worth gating HARDER than the other reads.
    ///
    /// Unlike them, this route is NOT open for a vault with no readKey. Those stay open so pre-#388
    /// vaults keep working, and that is a bearer-by-id read - acceptable for a balance, not for the
    /// key that decrypts every payslip the vault ever sent. A legacy vault must protect itself
    /// (#406) before it can hand out its own viewing key.
    /// #288: once a device has registered a write key, a vote must be SIGNED by the device that
    /// holds that seat. Before this, the roster check stopped a fabricated NAME and nothing stopped
    /// a real name presented by anyone.
    ///
    /// The migration half matters as much: a vault where nobody has registered keeps accepting
    /// unsigned votes, because all 8 live vaults are in that state and requiring proof today would
    /// freeze every one of them.
    /// #288: renaming a seat you do not own is the hijack the issue names - rename Bob's seat away,
    /// rename yours into "Bob", and Bob's future approvals dedup into yours. The "only your own
    /// seat" rule lived ONLY in the client (`Members.tsx`), which is not a rule at all.
    ///
    /// The signature binds `old\0new`, so a rename cannot be replayed onto a different pair, and
    /// the SEAT that signed is the one being renamed.
    #[test]
    fn a_rename_must_be_signed_by_the_seat_it_renames() {
        use ed25519_dalek::Signer;
        use konclave_seal::{write_key_seed_from_share, write_message, WriteAction};
        let st = HelperState::new();
        seed(&st, "renamegate");
        let c = cfg();
        let dir = &c.vaults_dir;

        let _ =
            orchestrator::helper::claim_members(dir, "renamegate", &["alice".into(), "bob".into()]);

        let plain = |old: &str, new: &str| {
            handle(
                &st,
                &c,
                &Method::Post,
                "/api/vault/members/rename",
                format!(r#"{{"vault":"renamegate","old":"{old}","new":"{new}"}}"#).as_bytes(),
            )
        };

        // MIGRATION: nobody registered -> an unsigned rename still works.
        assert_eq!(
            plain("bob", "robert").status,
            200,
            "an unmigrated vault renames"
        );

        // Alice registers for seat 1.
        let sk = ed25519_dalek::SigningKey::from_bytes(&write_key_seed_from_share(b"alice share"));
        let pubhex: String = sk
            .verifying_key()
            .as_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        orchestrator::helper::upsert_device(dir, "renamegate", "aa", Some((1, &pubhex))).unwrap();

        // THE HIJACK: an unsigned rename of someone else's seat is now refused.
        assert_eq!(
            plain("robert", "mallory").status,
            401,
            "a migrated vault refuses an unsigned rename"
        );

        // Alice renames HER OWN seat, signed. `target` is `old\0new`.
        let ts = now_ms();
        let target = "alice\u{0}alicia";
        let msg = write_message("renamegate", WriteAction::Rename, target, 1, ts, "rn1");
        let sig: String = sk
            .sign(&msg)
            .to_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let ok = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/members/rename",
            format!(
                r#"{{"vault":"renamegate","old":"alice","new":"alicia","seat":1,"ts":{ts},"nonce":"rn1","sig":"{sig}"}}"#
            )
            .as_bytes(),
        );
        assert_eq!(
            ok.status, 200,
            "a signed rename of your own seat passes: {}",
            ok.body
        );
        assert!(
            ok.body.contains("alicia"),
            "and it took effect: {}",
            ok.body
        );

        // THE REAL HIJACK, and the reason a signature alone is not enough: Alice signs correctly,
        // for HER seat - and renames BOB. The signature proves who asked, not whose seat it is.
        let target2 = "robert\u{0}mallory";
        let msg2 = write_message("renamegate", WriteAction::Rename, target2, 1, ts, "rn2");
        let sig2: String = sk
            .sign(&msg2)
            .to_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let hijack = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/members/rename",
            format!(
                r#"{{"vault":"renamegate","old":"robert","new":"mallory","seat":1,"ts":{ts},"nonce":"rn2","sig":"{sig2}"}}"#
            )
            .as_bytes(),
        );
        assert_eq!(
            hijack.status, 403,
            "seat 1 must not rename another seat, however well it signs: {}",
            hijack.body
        );
        let after = orchestrator::helper::load_members(dir, "renamegate");
        assert!(
            after.iter().any(|m| m == "robert"),
            "and bob keeps his seat: {after:?}"
        );
    }

    // ---- #568: a signature covers the SEAT, so the name has to be bound to it -----------------
    //
    // Shared by the four tests below. A 2-of-2 vault, "alice" in seat 1 and "bob" in seat 2, where
    // only Alice has registered a write key and Bob has done nothing at all.

    /// Alice's write key, registered for seat 1 of `vault`.
    fn alice_registers_seat_one(dir: &std::path::Path, vault: &str) -> ed25519_dalek::SigningKey {
        let sk = ed25519_dalek::SigningKey::from_bytes(&konclave_seal::write_key_seed_from_share(
            b"alice's key package",
        ));
        let pubhex: String = sk
            .verifying_key()
            .as_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        orchestrator::helper::upsert_device(dir, vault, "aa", Some((1, &pubhex))).unwrap();
        sk
    }

    /// The signed-write fields of a request body, signed by `sk` AS SEAT 1, for any `target`. What
    /// an insider sends: a perfectly valid signature, for their own seat.
    fn signed_as_seat_one(
        sk: &ed25519_dalek::SigningKey,
        vault: &str,
        action: konclave_seal::WriteAction,
        target: &str,
        nonce: &str,
    ) -> String {
        use ed25519_dalek::Signer;
        let ts = now_ms();
        let msg = konclave_seal::write_message(vault, action, target, 1, ts, nonce);
        let sig: String = sk
            .sign(&msg)
            .to_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        format!(r#""seat":1,"ts":{ts},"nonce":"{nonce}","sig":"{sig}""#)
    }

    fn an_open_two_of_two_proposal(dir: &std::path::Path, vault: &str) {
        let now = now_unix();
        let mut p = HelperProposal {
            id: "p1".into(),
            vault_id: vault.into(),
            kind: "payment".into(),
            to: "u1dest".into(),
            amount_zat: 1000,
            memo: None,
            title: None,
            lines: vec![],
            proposer: "alice".into(),
            state: "pending".into(),
            approvals: vec![],
            refusals: vec![],
            votes: vec![],
            threshold: 2,
            total: 2,
            created_at_unix: now,
            expiry_unix: now + 86_400,
            txid: None,
        };
        p.recompute_with(now, &orchestrator::helper::VoteBasis::default().as_basis());
        orchestrator::helper::save_proposal(dir, &p).unwrap();
    }

    /// The defect: the vote was verified for the seat that signed it and then recorded under a name
    /// from the request body, which the signature does not cover. One member took a 2-of-2 proposal
    /// to `ready` alone, with the record showing both.
    #[test]
    fn a_signed_vote_is_recorded_under_the_seat_that_signed_it() {
        use konclave_seal::WriteAction;
        let st = HelperState::new();
        seed(&st, "votename");
        let c = cfg();
        let dir = &c.vaults_dir;
        let _ =
            orchestrator::helper::claim_members(dir, "votename", &["alice".into(), "bob".into()]);
        an_open_two_of_two_proposal(dir, "votename");
        let sk = alice_registers_seat_one(dir, "votename");

        let vote_as = |member: &str, nonce: &str| {
            let env = signed_as_seat_one(&sk, "votename", WriteAction::Approve, "p1", nonce);
            handle(
                &st,
                &c,
                &Method::Post,
                "/api/vault/proposals/p1/approve",
                format!(r#"{{"vault":"votename","member":"{member}",{env}}}"#).as_bytes(),
            )
        };

        assert_eq!(vote_as("alice", "n1").status, 200, "her own vote passes");

        let forged = vote_as("bob", "n2");
        let after = orchestrator::helper::load_proposal(dir, "votename", "p1", now_unix()).unwrap();
        assert_eq!(
            forged.status, 403,
            "seat 1 must not vote as bob: {}",
            forged.body
        );
        assert_eq!(
            after.approvals,
            vec!["alice".to_string()],
            "and bob's approval was never recorded"
        );
        assert_ne!(
            after.state, "ready",
            "so one member cannot reach quorum alone"
        );

        // The refused write did not consume its nonce: refusing is not an accepted write, and a
        // burned nonce on a refusal would let anyone exhaust a member's nonces from outside.
        assert!(
            !orchestrator::helper::write_nonce_seen(dir, "votename", "n2"),
            "a refused write burns nothing"
        );
    }

    /// The same shape in Propose, where the signed TARGET is the proposer's name. A signature over a
    /// name proves the signer chose that name, not that it is theirs.
    #[test]
    fn a_signed_proposal_cannot_name_another_member_as_proposer() {
        use konclave_seal::WriteAction;
        let st = HelperState::new();
        seed(&st, "propname");
        let c = cfg();
        let dir = &c.vaults_dir;
        let _ =
            orchestrator::helper::claim_members(dir, "propname", &["alice".into(), "bob".into()]);
        let sk = alice_registers_seat_one(dir, "propname");

        let propose_as = |proposer: &str, nonce: &str| {
            let env = signed_as_seat_one(&sk, "propname", WriteAction::Propose, proposer, nonce);
            handle(
                &st,
                &c,
                &Method::Post,
                "/api/vault/proposals",
                format!(
                    r#"{{"vault":"propname","proposer":"{proposer}","to":"u1dest","amount_zat":1000,{env}}}"#
                )
                .as_bytes(),
            )
        };

        let forged = propose_as("bob", "n1");
        assert_eq!(
            forged.status, 403,
            "seat 1 must not propose as bob: {}",
            forged.body
        );

        // Her own name passes the GATE. It is then refused for its destination, which is not a
        // real address - and that is the point of asserting on it: a 400 about the address can only
        // be reached by a request the gate let through.
        let own = propose_as("alice", "n2");
        assert!(
            own.status != 401 && own.status != 403,
            "her own proposal must clear the gate, got {}: {}",
            own.status,
            own.body
        );
    }

    /// #288/#508, the plain case the tests above build on: once a seat has registered a write key,
    /// a proposal with NO signature is refused, in both handlers that create one, and nothing is
    /// put on the desk. Without this, a gate that waved unsigned writes through on a registered vault
    /// would still pass every test here, since each of them signs.
    #[test]
    fn an_unsigned_proposal_or_payroll_on_a_registered_vault_is_refused() {
        for (route, body) in [
            (
                "/api/vault/proposals",
                format!(
                    r#"{{"vault":"unsignedp","proposer":"alice","to":"{TESTNET_ORCHARD_UA}","amount_zat":1000}}"#
                ),
            ),
            (
                "/api/vault/payroll",
                format!(
                    r#"{{"vault":"unsignedp","proposer":"alice","lines":[{{"to":"{TESTNET_ORCHARD_UA}","amount_zat":1000}}]}}"#
                ),
            ),
        ] {
            let st = HelperState::new();
            seed(&st, "unsignedp");
            let c = cfg();
            let dir = &c.vaults_dir;

            // Sanity, so the refusal below is the gate's and not the body's: while no device has
            // registered a write key the same request is accepted (ADR-0011 D5).
            let open = handle(&st, &c, &Method::Post, route, body.as_bytes());
            assert_eq!(open.status, 200, "{route}, open vault: {}", open.body);
            let before = list_proposals(dir, "unsignedp", now_unix()).len();

            let _sk = alice_registers_seat_one(dir, "unsignedp");
            let r = handle(&st, &c, &Method::Post, route, body.as_bytes());
            assert_eq!(r.status, 401, "{route}: {}", r.body);
            assert!(
                r.body.contains("this vault requires a signed proposal"),
                "{route}: {}",
                r.body
            );
            assert_eq!(
                list_proposals(dir, "unsignedp", now_unix()).len(),
                before,
                "{route}: a refused proposal put nothing on the desk"
            );
        }
    }

    /// And in Payroll, which goes through its own handler.
    #[test]
    fn a_signed_payroll_cannot_name_another_member_as_proposer() {
        use konclave_seal::WriteAction;
        let st = HelperState::new();
        seed(&st, "payname");
        let c = cfg();
        let dir = &c.vaults_dir;
        let _ =
            orchestrator::helper::claim_members(dir, "payname", &["alice".into(), "bob".into()]);
        let sk = alice_registers_seat_one(dir, "payname");

        let payroll_as = |proposer: &str, nonce: &str| {
            let env = signed_as_seat_one(&sk, "payname", WriteAction::Propose, proposer, nonce);
            handle(
                &st,
                &c,
                &Method::Post,
                "/api/vault/payroll",
                format!(
                    r#"{{"vault":"payname","proposer":"{proposer}","lines":[{{"to":"u1dest","amount_zat":1000}}],{env}}}"#
                )
                .as_bytes(),
            )
        };

        let forged = payroll_as("bob", "n1");
        assert_eq!(
            forged.status, 403,
            "seat 1 must not run a payroll as bob: {}",
            forged.body
        );
        let own = payroll_as("alice", "n2");
        assert!(
            own.status != 401 && own.status != 403,
            "her own payroll must clear the gate, got {}: {}",
            own.status,
            own.body
        );
    }

    /// Found in review of the first version of this fix, and it is #568 again by another door.
    /// The gate compared the TRIMMED proposer and the handler recorded the UNTRIMMED one. So
    /// `"alice "` passed as alice and was stored, auto-approving, as `"alice "`; her vote as
    /// `alice` was then a second approval, since approvals dedup by exact string. One member, two
    /// approvals, `ready`. A non-breaking space does it too and cannot be seen on screen.
    ///
    /// Both the payment and the payroll, because they record in two different handlers.
    #[test]
    fn a_padded_name_is_recorded_as_the_roster_spells_it_and_counts_once() {
        use konclave_seal::WriteAction;
        for (route, body_of) in [
            (
                "/api/vault/proposals",
                (|proposer: &str, env: &str| {
                    format!(
                        r#"{{"vault":"padded","proposer":"{proposer}","to":"{TESTNET_ORCHARD_UA}","amount_zat":1000,{env}}}"#
                    )
                }) as fn(&str, &str) -> String,
            ),
            ("/api/vault/payroll", |proposer: &str, env: &str| {
                format!(
                    r#"{{"vault":"padded","proposer":"{proposer}","lines":[{{"to":"{TESTNET_ORCHARD_UA}","amount_zat":1000}}],{env}}}"#
                )
            }),
        ] {
            for padded in ["alice ", " alice", "alice\u{00a0}"] {
                let st = HelperState::new();
                seed(&st, "padded");
                let c = cfg();
                let dir = &c.vaults_dir;
                let _ = orchestrator::helper::claim_members(
                    dir,
                    "padded",
                    &["alice".into(), "bob".into()],
                );
                let sk = alice_registers_seat_one(dir, "padded");

                // Signed over the trimmed name, which is what the device signs.
                let env = signed_as_seat_one(&sk, "padded", WriteAction::Propose, "alice", "n1");
                let created = handle(
                    &st,
                    &c,
                    &Method::Post,
                    route,
                    body_of(padded, &env).as_bytes(),
                );
                assert_eq!(created.status, 200, "{route} {padded:?}: {}", created.body);
                let id = created
                    .body
                    .split("\"id\":\"")
                    .nth(1)
                    .unwrap()
                    .split('"')
                    .next()
                    .unwrap()
                    .to_string();

                let env = signed_as_seat_one(&sk, "padded", WriteAction::Approve, &id, "n2");
                let voted = handle(
                    &st,
                    &c,
                    &Method::Post,
                    &format!("/api/vault/proposals/{id}/approve"),
                    format!(r#"{{"vault":"padded","member":"alice",{env}}}"#).as_bytes(),
                );
                assert_eq!(voted.status, 200, "{}", voted.body);

                let p =
                    orchestrator::helper::load_proposal(dir, "padded", &id, now_unix()).unwrap();
                assert_eq!(
                    p.proposer, "alice",
                    "{route} {padded:?}: recorded as the roster spells it"
                );
                assert_eq!(
                    p.approvals,
                    vec!["alice".to_string()],
                    "{route} {padded:?}: one member is one approval"
                );
                assert_ne!(
                    p.state, "ready",
                    "{route} {padded:?}: and never a quorum of one"
                );
            }
        }
    }

    /// A refusal is forged as readily as an approval, and a forged refusal kills a payment.
    #[test]
    fn a_signed_refusal_cannot_be_cast_in_another_members_name() {
        use konclave_seal::WriteAction;
        let st = HelperState::new();
        seed(&st, "refname");
        let c = cfg();
        let dir = &c.vaults_dir;
        let _ =
            orchestrator::helper::claim_members(dir, "refname", &["alice".into(), "bob".into()]);
        an_open_two_of_two_proposal(dir, "refname");
        let sk = alice_registers_seat_one(dir, "refname");

        let env = signed_as_seat_one(&sk, "refname", WriteAction::Refuse, "p1", "n1");
        let forged = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/proposals/p1/refuse",
            format!(r#"{{"vault":"refname","member":"bob",{env}}}"#).as_bytes(),
        );
        assert_eq!(forged.status, 403, "{}", forged.body);
        let after = orchestrator::helper::load_proposal(dir, "refname", "p1", now_unix()).unwrap();
        assert!(
            after.refusals.is_empty(),
            "bob refused nothing: {:?}",
            after.refusals
        );
    }

    /// A roster keeps names as they arrived, so it can hold `"bob "`. Bob's device sends `bob`.
    ///
    /// Two things have to be true at once, and the second review found neither was tested: the
    /// seat is NOT locked out by its own roster entry, and what is recorded is the roster's
    /// spelling, not the request's - for the vote and for the rename, which record in handlers of
    /// their own. Reverting either handler to the request's string fails here.
    #[test]
    fn a_vote_and_a_rename_record_the_rosters_spelling_not_the_requests() {
        use ed25519_dalek::Signer;
        use konclave_seal::{write_key_seed_from_share, write_message, WriteAction};
        let st = HelperState::new();
        seed(&st, "spelling");
        let c = cfg();
        let dir = &c.vaults_dir;
        let _ =
            orchestrator::helper::claim_members(dir, "spelling", &["alice".into(), "bob ".into()]);
        an_open_two_of_two_proposal(dir, "spelling");

        let bob =
            ed25519_dalek::SigningKey::from_bytes(&write_key_seed_from_share(b"bob's key package"));
        let pubhex: String = bob
            .verifying_key()
            .as_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        orchestrator::helper::upsert_device(dir, "spelling", "bb", Some((2, &pubhex))).unwrap();
        let envelope = |action: WriteAction, target: &str, nonce: &str| {
            let ts = now_ms();
            let msg = write_message("spelling", action, target, 2, ts, nonce);
            let sig: String = bob
                .sign(&msg)
                .to_bytes()
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect();
            format!(r#""seat":2,"ts":{ts},"nonce":"{nonce}","sig":"{sig}""#)
        };

        // The vote: sent as `bob`, recorded as the roster spells it.
        let env = envelope(WriteAction::Approve, "p1", "n1");
        let voted = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/proposals/p1/approve",
            format!(r#"{{"vault":"spelling","member":"bob",{env}}}"#).as_bytes(),
        );
        assert_eq!(
            voted.status, 200,
            "seat 2 is not locked out: {}",
            voted.body
        );
        let p = orchestrator::helper::load_proposal(dir, "spelling", "p1", now_unix()).unwrap();
        assert_eq!(
            p.approvals,
            vec!["bob ".to_string()],
            "recorded as the roster spells it"
        );

        // The rename: `old` sent as `bob`. `rename_member` looks the old name up exactly, so it
        // only finds the seat if it is handed the roster's spelling.
        let env = envelope(WriteAction::Rename, "bob\0robert", "n2");
        let renamed = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/members/rename",
            format!(r#"{{"vault":"spelling","old":"bob","new":"robert",{env}}}"#).as_bytes(),
        );
        assert_eq!(
            renamed.status, 200,
            "and it can repair its own name: {}",
            renamed.body
        );
        assert_eq!(
            orchestrator::helper::load_members(dir, "spelling"),
            vec!["alice".to_string(), "robert".to_string()]
        );
    }

    /// The other direction, which is the one that would freeze a real vault: the binding must not
    /// refuse a member voting for THEMSELVES. Tested on seat 2 on purpose - a positional rule that is
    /// off by one passes every test written against seat 1.
    #[test]
    fn the_second_seat_votes_under_its_own_name_and_no_other() {
        use ed25519_dalek::Signer;
        use konclave_seal::{write_key_seed_from_share, write_message, WriteAction};
        let st = HelperState::new();
        seed(&st, "seat2");
        let c = cfg();
        let dir = &c.vaults_dir;
        let _ = orchestrator::helper::claim_members(dir, "seat2", &["alice".into(), "bob".into()]);
        an_open_two_of_two_proposal(dir, "seat2");

        let bob =
            ed25519_dalek::SigningKey::from_bytes(&write_key_seed_from_share(b"bob's key package"));
        let pubhex: String = bob
            .verifying_key()
            .as_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        orchestrator::helper::upsert_device(dir, "seat2", "bb", Some((2, &pubhex))).unwrap();

        let vote_as = |member: &str, nonce: &str| {
            let ts = now_ms();
            let msg = write_message("seat2", WriteAction::Approve, "p1", 2, ts, nonce);
            let sig: String = bob
                .sign(&msg)
                .to_bytes()
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect();
            handle(
                &st,
                &c,
                &Method::Post,
                "/api/vault/proposals/p1/approve",
                format!(
                    r#"{{"vault":"seat2","member":"{member}","seat":2,"ts":{ts},"nonce":"{nonce}","sig":"{sig}"}}"#
                )
                .as_bytes(),
            )
        };

        let forged = vote_as("alice", "n1");
        assert_eq!(forged.status, 403, "seat 2 is not alice: {}", forged.body);
        let own = vote_as("bob", "n2");
        assert_eq!(own.status, 200, "seat 2 is bob: {}", own.body);
        let after = orchestrator::helper::load_proposal(dir, "seat2", "p1", now_unix()).unwrap();
        assert_eq!(after.approvals, vec!["bob".to_string()]);
    }

    /// A seat cannot be bound to a name that was never recorded, so a vault with write keys and no
    /// roster fails CLOSED. The alternative is the defect again, for the vaults least able to show it.
    #[test]
    fn a_vault_with_write_keys_and_no_roster_refuses_a_vote_it_cannot_bind() {
        use konclave_seal::WriteAction;
        let st = HelperState::new();
        seed(&st, "noroster");
        let c = cfg();
        let dir = &c.vaults_dir;
        an_open_two_of_two_proposal(dir, "noroster");
        let sk = alice_registers_seat_one(dir, "noroster");

        let env = signed_as_seat_one(&sk, "noroster", WriteAction::Approve, "p1", "n1");
        let r = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/proposals/p1/approve",
            format!(r#"{{"vault":"noroster","member":"anyone",{env}}}"#).as_bytes(),
        );
        assert_eq!(r.status, 403, "no roster, no binding, no vote: {}", r.body);
    }

    #[test]
    fn a_vote_must_be_signed_once_the_vault_has_write_keys() {
        use konclave_seal::{write_key_seed_from_share, write_message, WriteAction};
        let st = HelperState::new();
        seed(&st, "votegate");
        let c = cfg();
        let dir = &c.vaults_dir;

        // The vault has a roster and an open proposal.
        let _ =
            orchestrator::helper::claim_members(dir, "votegate", &["alice".into(), "bob".into()]);
        let now = now_unix();
        let mut p = HelperProposal {
            id: "p1".into(),
            vault_id: "votegate".into(),
            kind: "payment".into(),
            to: "u1dest".into(),
            amount_zat: 1000,
            memo: None,
            title: None,
            lines: vec![],
            proposer: "alice".into(),
            state: "pending".into(),
            approvals: vec![],
            refusals: vec![],
            votes: vec![],
            threshold: 2,
            total: 2,
            created_at_unix: now,
            expiry_unix: now + 86_400,
            txid: None,
        };
        p.recompute_with(now, &orchestrator::helper::VoteBasis::default().as_basis());
        orchestrator::helper::save_proposal(dir, &p).unwrap();

        let unsigned = |member: &str| {
            handle(
                &st,
                &c,
                &Method::Post,
                "/api/vault/proposals/p1/approve",
                format!(r#"{{"vault":"votegate","member":"{member}"}}"#).as_bytes(),
            )
        };

        // MIGRATION: nobody registered -> the unsigned vote still works.
        assert_eq!(
            unsigned("alice").status,
            200,
            "an unmigrated vault keeps voting"
        );

        // Alice registers her write key for seat 1.
        let share = b"alice's key package";
        let sk = ed25519_dalek::SigningKey::from_bytes(&write_key_seed_from_share(share));
        let pubhex: String = sk
            .verifying_key()
            .as_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        orchestrator::helper::upsert_device(dir, "votegate", "aa", Some((1, &pubhex))).unwrap();

        // Now an UNSIGNED vote is refused - which is the whole point.
        assert_eq!(
            unsigned("alice").status,
            401,
            "a migrated vault refuses an unsigned vote"
        );

        // And a properly signed one is accepted.
        let ts = now_ms();
        let msg = write_message("votegate", WriteAction::Approve, "p1", 1, ts, "n1");
        let sig: String = {
            use ed25519_dalek::Signer;
            sk.sign(&msg)
                .to_bytes()
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect()
        };
        let body = format!(
            r#"{{"vault":"votegate","member":"alice","seat":1,"ts":{ts},"nonce":"n1","sig":"{sig}"}}"#
        );
        let ok = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/proposals/p1/approve",
            body.as_bytes(),
        );
        assert_eq!(ok.status, 200, "a signed vote passes: {}", ok.body);

        // And the SAME signed vote sent twice is refused: the nonce is burned. Without this a
        // captured approve is an approve for every time it is replayed.
        let again = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/proposals/p1/approve",
            body.as_bytes(),
        );
        assert_eq!(again.status, 401, "a replayed signed vote is refused");
    }

    /// A signed vote is good once, near the moment it was signed, and is never handed back out. An
    /// answer that carried the signed write let another member send it again, so it carries none; a
    /// used nonce stays used for as long as its write could still be fresh, however many writes come
    /// after it; and a write signed too long ago, or too far ahead, is refused.
    #[test]
    fn a_signed_vote_is_not_served_and_cannot_be_sent_again_later() {
        use konclave_seal::{write_key_seed_from_share, write_message, WriteAction};
        let st = HelperState::new();
        seed(&st, "replayvote");
        let c = cfg();
        let dir = &c.vaults_dir;
        let _ =
            orchestrator::helper::claim_members(dir, "replayvote", &["alice".into(), "bob".into()]);
        let now = now_unix();
        let mut p = HelperProposal {
            id: "p1".into(),
            vault_id: "replayvote".into(),
            kind: "payment".into(),
            to: "u1dest".into(),
            amount_zat: 1000,
            memo: None,
            title: None,
            lines: vec![],
            proposer: "alice".into(),
            state: "pending".into(),
            approvals: vec![],
            refusals: vec![],
            votes: vec![],
            threshold: 2,
            total: 2,
            created_at_unix: now,
            expiry_unix: now + 86_400,
            txid: None,
        };
        p.recompute_with(now, &orchestrator::helper::VoteBasis::default().as_basis());
        orchestrator::helper::save_proposal(dir, &p).unwrap();

        let sk =
            ed25519_dalek::SigningKey::from_bytes(&write_key_seed_from_share(b"alice's share"));
        let pubhex: String = sk
            .verifying_key()
            .as_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        orchestrator::helper::upsert_device(dir, "replayvote", "aa", Some((1, &pubhex))).unwrap();

        let signed = |ts: i64, nonce: &str| {
            use ed25519_dalek::Signer;
            let msg = write_message("replayvote", WriteAction::Approve, "p1", 1, ts, nonce);
            let sig: String = sk
                .sign(&msg)
                .to_bytes()
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect();
            format!(
                r#"{{"vault":"replayvote","member":"alice","seat":1,"ts":{ts},"nonce":"{nonce}","sig":"{sig}"}}"#
            )
        };
        let approve = |body: &str| {
            handle(
                &st,
                &c,
                &Method::Post,
                "/api/vault/proposals/p1/approve",
                body.as_bytes(),
            )
        };
        let now_ms = i64::try_from(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_millis(),
        )
        .unwrap();

        let body = signed(now_ms, "victim-nonce");
        let ok = approve(&body);
        assert_eq!(ok.status, 200, "a fresh signed vote passes: {}", ok.body);
        assert!(
            !ok.body.contains("victim-nonce") && !ok.body.contains(r#""sig""#),
            "the answer to a vote carries the signed write: {}",
            ok.body
        );
        let read = handle(
            &st,
            &c,
            &Method::Get,
            "/api/vault/proposals?vault=replayvote",
            b"",
        );
        assert_eq!(read.status, 200, "{}", read.body);
        assert!(
            read.body.contains(r#""approvals_counted":1"#),
            "{}",
            read.body
        );
        assert!(
            !read.body.contains("victim-nonce")
                && !read.body.contains(r#""sig""#)
                && !read.body.contains(r#""proof""#),
            "the proposals answer carries the signed write: {}",
            read.body
        );

        // Many writes later, the same signed vote is still a used one.
        for i in 0..2_001 {
            orchestrator::helper::burn_write_nonce(dir, "replayvote", &format!("later-{i}"))
                .unwrap();
        }
        assert_eq!(
            approve(&body).status,
            401,
            "a signed vote is accepted again once later writes pushed its nonce out"
        );

        // Signed too long ago, or too far ahead: refused, and the member is told to check the clock.
        for (ts, nonce) in [
            (now_ms - 11 * 60 * 1000, "too-old"),
            (now_ms + 11 * 60 * 1000, "too-far-ahead"),
        ] {
            let r = approve(&signed(ts, nonce));
            assert_eq!(r.status, 401, "{nonce}: {}", r.body);
            assert!(r.body.contains("clock"), "{nonce}: {}", r.body);
        }
    }

    /// #481. TLS covers the wire, but the browser's own extensions and any TLS-terminating proxy
    /// read the plaintext at the endpoint - and this endpoint serves the key that decrypts every
    /// payslip the vault ever sent. So once a vault has a registered device, the viewing key goes
    /// out SEALED to those devices and the plaintext path closes.
    ///
    /// Per vault, turning on the moment a device registers, which is the #388 / ADR-0011 D5 shape:
    /// the vaults that exist keep working until one of their devices migrates, and nobody is ever
    /// locked out of a key they already hold.
    #[test]
    fn the_viewing_key_goes_out_sealed_once_the_vault_has_a_device() {
        let st = HelperState::new();
        seed(&st, "sealufvk");
        let c = cfg();
        let tok = "ef".repeat(32);
        set_read_key(&c.vaults_dir, "sealufvk", &tok).unwrap();

        let ask = || {
            handle_with_token(
                &st,
                &c,
                &Method::Get,
                "/api/vault/ufvk?vault=sealufvk",
                b"",
                Some(&tok),
            )
        };

        // No device registered yet: the plaintext compat path, exactly like #63's fallback. A vault
        // whose members are all on older builds must not lose access to its own viewing key.
        let before = ask();
        assert_eq!(before.status, 200);
        assert!(
            before.body.contains("uviewtest1sealufvk"),
            "an unmigrated vault still gets it: {}",
            before.body
        );

        // A device registers its comms key (#63).
        let dk = konclave_seal::DeviceKey::generate();
        let pubhex: String = dk
            .public_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        orchestrator::helper::upsert_device(&c.vaults_dir, "sealufvk", &pubhex, None).unwrap();

        let after = ask();
        assert_eq!(after.status, 200);
        assert!(
            !after.body.contains("uviewtest1sealufvk"),
            "THE POINT: the key is no longer in the clear, so an extension reading the response \
             learns nothing: {}",
            after.body
        );
        assert!(
            after.body.contains(&pubhex),
            "and it is sealed to that device"
        );

        // And the device opens it, which is what makes closing the plaintext path safe to do.
        let env: serde_json::Value = serde_json::from_str(&after.body).expect("an envelope");
        let unhex = |s: &str| -> Vec<u8> { konclave_seal::hex::decode(s).unwrap() };
        let mine = env["boxes"][&pubhex].as_str().expect("my box");
        let body_key: [u8; 32] = konclave_seal::open(&dk, &unhex(mine), &unhex(&pubhex))
            .expect("my own box opens")
            .try_into()
            .expect("32 bytes");
        let opened =
            konclave_seal::open_body(&body_key, &unhex(env["body"].as_str().expect("body")))
                .expect("and the body");
        let inner = String::from_utf8(opened).expect("utf8");
        assert!(
            inner.contains("uviewtest1sealufvk") && inner.contains("3400000"),
            "the key AND the scan floor are inside: {inner}"
        );

        // The helper's writer and the one reader agree on the payload's field names: renaming a
        // field on either side turns the answer malformed, and this goes red.
        use konclave_seal::ufvk::{read_answer, Answer, Keys};
        let keys = Keys {
            ufvk: "uviewtest1sealufvk".into(),
            birthday: Some(3_400_000),
        };
        assert_eq!(read_answer(None, &before.body), Answer::Plain(keys.clone()));
        assert_eq!(read_answer(Some(&dk), &after.body), Answer::Sealed(keys));
    }

    #[test]
    fn the_ufvk_is_served_only_to_a_member_who_proves_the_read_key() {
        let st = HelperState::new();
        seed(&st, "ufvkopen");
        seed(&st, "ufvkset");
        let c = cfg();
        let _ = std::fs::remove_file(c.vaults_dir.join("ufvkopen").join("read-key.json"));

        // An OPEN vault must NOT hand out its UFVK, even though its other reads are open.
        let open = handle(&st, &c, &Method::Get, "/api/vault/ufvk?vault=ufvkopen", b"");
        assert_eq!(
            open.status, 401,
            "an unprotected vault cannot export its viewing key by id alone"
        );

        let tok = "cd".repeat(32);
        set_read_key(&c.vaults_dir, "ufvkset", &tok).unwrap();

        let no_tok = handle(&st, &c, &Method::Get, "/api/vault/ufvk?vault=ufvkset", b"");
        assert_eq!(no_tok.status, 401, "no token is refused");

        let wrong = "00".repeat(32);
        let bad = handle_with_token(
            &st,
            &c,
            &Method::Get,
            "/api/vault/ufvk?vault=ufvkset",
            b"",
            Some(&wrong),
        );
        assert_eq!(bad.status, 401, "a wrong token is refused");

        let good = handle_with_token(
            &st,
            &c,
            &Method::Get,
            "/api/vault/ufvk?vault=ufvkset",
            b"",
            Some(&tok),
        );
        assert_eq!(good.status, 200, "the seated member gets it");
        let expected_ufvk = st.get("ufvkset").expect("seeded").ufvk;
        assert!(
            good.body.contains(&expected_ufvk),
            "and it is the vault's own UFVK: {}",
            good.body
        );
        // The BIRTHDAY rides with it (#480). A restore that gets the viewing key without the scan
        // floor rebuilds a wallet that starts at NOW and buries every note the vault holds - the
        // exact failure #434 exists to prevent, arrived at from the export instead of the volume.
        // They are served together because they are needed together: neither rebuilds a vault alone.
        assert!(
            good.body.contains("3400000"),
            "and the scan floor, or the rebuilt wallet sees nothing: {}",
            good.body
        );
        // No device is registered here, so the route still writes the registry's version 0 of the
        // answer: plaintext, with no `kind` (#642).
        let j: serde_json::Value = serde_json::from_str(&good.body).unwrap();
        assert!(j.get("kind").is_none(), "{}", good.body);
        let v0 =
            &konclave_seal::formats::spec(konclave_seal::formats::Family::UfvkAnswer).versions[0];
        assert_eq!((v0.number, v0.kind), (0, None));
        assert!(
            konclave_seal::formats::spec(konclave_seal::formats::Family::UfvkAnswer)
                .produced
                .contains(&0)
        );

        // The OPEN read still withholds it, so this adds a door rather than widening one.
        let public = handle(&st, &c, &Method::Get, "/api/vault?vault=ufvkset", b"");
        assert_eq!(public.status, 200);
        assert!(
            !public.body.contains(&expected_ufvk),
            "/api/vault must still never carry the UFVK: {}",
            public.body
        );
    }

    #[test]
    fn a_roster_claim_still_works_before_a_read_key_exists() {
        // The ordering that makes the gate safe, pinned so a later change cannot break vault
        // creation quietly. At the DKG the roster is claimed BEFORE the creator registers the read
        // key, so gating this endpoint would deadlock creation if `read_authorized` did not answer
        // "open while unmigrated". It does, and this is what proves the two halves agree.
        let st = HelperState::new();
        let gk = "77".repeat(32);
        seed(&st, &gk);
        let c = cfg();
        let _ = std::fs::remove_file(c.vaults_dir.join(&gk).join("read-key.json"));

        let claim = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/members",
            format!(r#"{{"vault":"{gk}","names":["Zka","Daniel","Bob"]}}"#).as_bytes(),
        );
        assert_eq!(
            claim.status, 200,
            "a vault with no read key must still be able to claim its roster, or the DKG deadlocks"
        );

        // Once armed, changing it needs the key. The write-once rule already refuses a DIFFERENT
        // list with 409, so this only bites a caller who has both a new list and no key - but the
        // order of the two checks is itself a decision, and it is this one.
        set_read_key(&c.vaults_dir, &gk, &"ab".repeat(32)).unwrap();
        let after = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/members",
            format!(r#"{{"vault":"{gk}","names":["Mallory"]}}"#).as_bytes(),
        );
        assert_eq!(
            after.status, 401,
            "an armed vault must not take a roster from an id alone"
        );
    }

    #[test]
    fn changing_a_read_key_requires_the_current_one() {
        // `set_read_key` overwrites unconditionally and this endpoint asked for nothing, so a vault
        // id - a bearer credential by design - was enough to REPLACE the key of any vault, a
        // protected one included. The members' devices then derive the right key, present it, and
        // are refused: 401 on balance, ledger, proposals, members, transactions. Their own books.
        //
        // It leaks nothing and moves no money. It locks people out, and it does not heal:
        // `registerReadKey` runs only at the DKG from the creator, so no screen re-registers the
        // true key.
        let st = HelperState::new();
        let fresh = "55".repeat(32);
        let armed = "66".repeat(32);
        seed(&st, &fresh);
        seed(&st, &armed);
        let c = cfg();
        let _ = std::fs::remove_file(c.vaults_dir.join(&fresh).join("read-key.json"));
        let _ = std::fs::remove_file(c.vaults_dir.join(&armed).join("read-key.json"));

        let body = |gk: &str, rk: &str| {
            format!(r#"{{"group_key":"{gk}","read_key":"{rk}"}}"#).into_bytes()
        };
        let mine = "ab".repeat(32);
        let theirs = "cd".repeat(32);

        // A first key is taken on nobody's word.
        let first = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/readkey",
            &body(&fresh, &mine),
        );
        assert_eq!(first.status, 401, "{}", first.body);
        assert!(!c.vaults_dir.join(&fresh).join("read-key.json").exists());

        // Now armed. An id alone must not be able to change it.
        set_read_key(&c.vaults_dir, &armed, &mine).unwrap();
        let hijack = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/readkey",
            &body(&armed, &theirs),
        );
        assert_eq!(
            hijack.status, 401,
            "an id alone replaced a protected vault's read key, locking its members out"
        );
        // And it must not have taken effect. A refusal that wrote anyway would be the whole bug
        // with a different status code.
        assert_eq!(
            orchestrator::helper::read_key_state(&c.vaults_dir, &legacy_reg(&armed)),
            orchestrator::helper::ReadKey::Set(mine.clone()),
            "the refusal still overwrote the key"
        );

        // Whoever holds the current key can rotate it.
        let rotate = handle_with_token(
            &st,
            &c,
            &Method::Post,
            "/api/vault/readkey",
            &body(&armed, &theirs),
            Some(&mine),
        );
        assert_eq!(
            rotate.status, 200,
            "the holder of the current key must be able to rotate it"
        );
        assert_eq!(
            orchestrator::helper::read_key_state(&c.vaults_dir, &legacy_reg(&armed)),
            orchestrator::helper::ReadKey::Set(theirs.clone())
        );
    }

    #[test]
    fn claiming_a_seat_requires_the_vaults_read_key() {
        // The hole: this endpoint asked for NOTHING. `upsert_device` refuses to move a seat another
        // device already holds, but an UNCLAIMED seat was free to whoever had the vault id - and the
        // id is a bearer credential by design. The claimer could then sign governance writes AS that
        // member, and the real holder's registration would be refused from then on: locked out of
        // their own seat, permanently. No funds were reachable (signing is FROST and needs real
        // shares); what it defeats is the deliberate human confirm the money gate rests on.
        //
        // ADR-0011 deferred it as "self-attested". That is true of a signature made with a key the
        // claimer chose, and NOT true of `readKey`: `HKDF(S, "read")`, with `S` minted at the DKG,
        // sealed to the seated devices, and verified by the coordinator against what IT stored.
        let pub_hex = "aa".repeat(32);
        let other_pub = "bb".repeat(32);
        // 64-hex ids: the endpoint validates `group_key` before it looks anything up, so the
        // seed names the other tests use would be rejected as malformed rather than reaching the
        // gate this test is about.
        let gated = "33".repeat(32);
        let unmigrated = "44".repeat(32);
        let st = HelperState::new();
        seed(&st, &gated);
        seed(&st, &unmigrated);
        let c = cfg();
        let _ = std::fs::remove_file(c.vaults_dir.join(&gated).join("read-key.json"));
        let _ = std::fs::remove_file(c.vaults_dir.join(&unmigrated).join("read-key.json"));

        let body = |gk: &str, dp: &str| {
            format!(
                r#"{{"group_key":"{gk}","device_pub":"{dp}","seat":1,"write_pub":"{}"}}"#,
                "cc".repeat(32)
            )
            .into_bytes()
        };

        // A vault with NO readKey stays open, exactly as its reads do: migration is per vault and a
        // pre-#388 vault must keep being able to register its own devices.
        let open = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/devicekey",
            &body(&unmigrated, &pub_hex),
        );
        assert_eq!(
            open.status, 200,
            "an unmigrated vault must still register devices"
        );

        // Migrated: the id alone is no longer enough.
        let tok = "ab".repeat(32);
        set_read_key(&c.vaults_dir, &gated, &tok).unwrap();

        let no_tok = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/devicekey",
            &body(&gated, &pub_hex),
        );
        assert_eq!(
            no_tok.status, 401,
            "an outsider holding only the vault id claimed a seat"
        );

        let wrong = "00".repeat(32);
        let bad = handle_with_token(
            &st,
            &c,
            &Method::Post,
            "/api/vault/devicekey",
            &body(&gated, &other_pub),
            Some(&wrong),
        );
        assert_eq!(bad.status, 401, "a wrong token must not claim a seat");

        // And the seat is still FREE afterwards - a refused claim must not have taken it, or the
        // refusal would lock the real holder out exactly as the hole did.
        let good = handle_with_token(
            &st,
            &c,
            &Method::Post,
            "/api/vault/devicekey",
            &body(&gated, &pub_hex),
            Some(&tok),
        );
        assert_eq!(
            good.status, 200,
            "the member holding S must be able to register"
        );
        assert!(good.body.contains("\"added\":true"));
    }

    #[test]
    fn read_gate_requires_the_token_once_a_readkey_is_set() {
        // #388: a private read route is open until the vault has a readKey; once set, the read must
        // present exactly it via the X-Konclave-Read header.
        let st = HelperState::new();
        seed(&st, "gateopen");
        seed(&st, "gateset");
        let c = cfg();
        let _ = std::fs::remove_file(c.vaults_dir.join("gateset").join("read-key.json"));

        // No readKey: members read is open (pre-#388 compat).
        let open = handle(
            &st,
            &c,
            &Method::Get,
            "/api/vault/members?vault=gateopen",
            b"",
        );
        assert_eq!(open.status, 200);

        // Migrate gateset.
        let tok = "ab".repeat(32);
        set_read_key(&c.vaults_dir, "gateset", &tok).unwrap();

        // No token -> 401, wrong token -> 401, right token -> passes the gate (200).
        let no_tok = handle(
            &st,
            &c,
            &Method::Get,
            "/api/vault/members?vault=gateset",
            b"",
        );
        assert_eq!(
            no_tok.status, 401,
            "a migrated vault refuses an untokened read"
        );
        let wrong = "00".repeat(32);
        let bad = handle_with_token(
            &st,
            &c,
            &Method::Get,
            "/api/vault/members?vault=gateset",
            b"",
            Some(&wrong),
        );
        assert_eq!(bad.status, 401, "a wrong token is refused");
        let good = handle_with_token(
            &st,
            &c,
            &Method::Get,
            "/api/vault/members?vault=gateset",
            b"",
            Some(&tok),
        );
        assert_eq!(good.status, 200, "the right token passes");

        let _ = std::fs::remove_file(c.vaults_dir.join("gateset").join("read-key.json"));
    }

    /// #267: the enumeration endpoint is gone and must stay gone. A regression here would re-open
    /// the leak in one line, so the test asserts on the ids themselves, not just the status.
    /// #297: the boot sweep clears the historical leak. The test that matters is not that it
    /// deletes - it is that it deletes ONLY that, on a volume holding the vaults' only copy of
    /// their registration, wallet, roster, proposals and ceremony trail.
    #[test]
    fn the_boot_sweep_removes_scratch_dirs_and_nothing_else() {
        let root = std::env::temp_dir().join(format!("konclave-sweep-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let vault = root.join("aaaa");
        // Everything a real vault directory holds.
        std::fs::create_dir_all(vault.join("send-work")).unwrap();
        std::fs::create_dir_all(vault.join("wallet")).unwrap();
        std::fs::create_dir_all(vault.join("proposals")).unwrap();
        std::fs::write(
            vault.join("send-work/payroll-spec.json"),
            b"[{\"to\":\"u1...\"}]",
        )
        .unwrap();
        std::fs::write(vault.join("registration.json"), b"{}").unwrap();
        std::fs::write(vault.join("members.json"), b"[]").unwrap();
        std::fs::write(vault.join("ceremonies.jsonl"), b"{}").unwrap();
        std::fs::write(vault.join("proposals/p1.json"), b"{}").unwrap();
        // A vault that never sent anything must survive untouched too.
        std::fs::create_dir_all(root.join("bbbb/wallet")).unwrap();
        std::fs::write(root.join("bbbb/registration.json"), b"{}").unwrap();
        // A directory that is NOT a vault (no registration) is never touched, even if something
        // inside it happens to be called send-work. This is the guard against a misconfigured
        // KONCLAVE_VAULTS_DIR pointing the sweep at an unrelated tree.
        std::fs::create_dir_all(root.join("not-a-vault/send-work")).unwrap();
        std::fs::write(root.join("not-a-vault/send-work/keep.txt"), b"x").unwrap();

        assert_eq!(sweep_send_work(&root), 1);
        assert!(
            root.join("not-a-vault/send-work/keep.txt").exists(),
            "a directory with no registration.json is not a vault and must be left alone"
        );

        assert!(!vault.join("send-work").exists(), "the roster is gone");
        for kept in [
            "registration.json",
            "members.json",
            "ceremonies.jsonl",
            "wallet",
            "proposals",
            "proposals/p1.json",
        ] {
            assert!(vault.join(kept).exists(), "{kept} must survive the sweep");
        }
        assert!(root.join("bbbb/wallet").exists());

        // Idempotent: a second boot finds nothing and does nothing.
        assert_eq!(sweep_send_work(&root), 0);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// First boot, before any volume exists.
    #[test]
    fn the_boot_sweep_is_a_no_op_when_there_is_no_volume() {
        let missing = std::env::temp_dir().join("konclave-sweep-does-not-exist-xyz");
        let _ = std::fs::remove_dir_all(&missing);
        assert_eq!(sweep_send_work(&missing), 0);
    }

    #[test]
    fn vault_enumeration_is_refused_and_leaks_no_id() {
        let st = HelperState::new();
        seed(&st, "bbbb");
        seed(&st, "aaaa");
        let r = handle(&st, &cfg(), &Method::Get, "/api/vaults", b"");
        assert_eq!(r.status, 404);
        assert!(!r.body.contains("aaaa"));
        assert!(!r.body.contains("bbbb"));
    }

    /// Knowing an id still reads that ONE vault. Closing discovery is not authorization, and the
    /// test says so out loud so the remaining half of #267 is not mistaken for done.
    #[test]
    fn a_known_id_still_reads_its_own_vault() {
        let st = HelperState::new();
        seed(&st, "aaaa");
        let r = handle(&st, &cfg(), &Method::Get, "/api/vault?vault=aaaa", b"");
        assert_eq!(r.status, 200);
    }

    #[test]
    fn register_rejects_bad_json_and_bad_key_before_exec() {
        let st = HelperState::new();
        let bad_json = handle(&st, &cfg(), &Method::Post, "/api/vault", b"not json");
        assert_eq!(bad_json.status, 400);
        let bad_key = handle(
            &st,
            &cfg(),
            &Method::Post,
            "/api/vault",
            br#"{"group_key":"short"}"#,
        );
        assert_eq!(bad_key.status, 400);
        assert!(st.is_empty());
    }

    #[test]
    fn register_is_idempotent_for_a_known_vault() {
        let st = HelperState::new();
        seed(
            &st,
            "6ed62d0ba95e25668f80104425723a57d2be9ae525b28535f04850e4456edd1b",
        );
        // A valid, already-registered group key returns without touching the (bogus) tooling.
        let r = handle(
            &st,
            &cfg(),
            &Method::Post,
            "/api/vault",
            br#"{"group_key":"6ed62d0ba95e25668f80104425723a57d2be9ae525b28535f04850e4456edd1b"}"#,
        );
        assert_eq!(r.status, 200);
        assert_eq!(st.len(), 1);
    }

    #[test]
    fn devicekey_registers_for_a_known_vault_and_validates_input() {
        let gk = "1111111111111111111111111111111111111111111111111111111111111111";
        let pub_hex = "aa".repeat(32); // 64 hex chars = a 32-byte X25519 pubkey
        let st = HelperState::new();
        // One config for the whole test: it asserts that a registration PERSISTS from one request
        // to the next, so every call has to see the same vaults_dir. `cfg()` now hands out a fresh
        // one per call (test isolation), which is exactly what this test must not have.
        let c = cfg();

        // Unknown vault → 404 (must register the vault before its devices).
        let unknown = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/devicekey",
            format!(r#"{{"group_key":"{gk}","device_pub":"{pub_hex}"}}"#).as_bytes(),
        );
        assert_eq!(unknown.status, 404);

        seed(&st, gk);
        let dir = c.vaults_dir.join(gk);
        let _ = std::fs::remove_dir_all(&dir);

        // A malformed device_pub is rejected at the boundary.
        let bad = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/devicekey",
            format!(r#"{{"group_key":"{gk}","device_pub":"nothex"}}"#).as_bytes(),
        );
        assert_eq!(bad.status, 400);

        // First registration is new; a repeat is idempotent.
        let body = format!(r#"{{"group_key":"{gk}","device_pub":"{pub_hex}"}}"#);
        let first = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/devicekey",
            body.as_bytes(),
        );
        assert_eq!(first.status, 200);
        assert!(first.body.contains("\"added\":true"));
        let second = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/devicekey",
            body.as_bytes(),
        );
        assert!(second.body.contains("\"added\":false"));

        assert_eq!(
            orchestrator::helper::load_device_keys(&c.vaults_dir, gk).unwrap(),
            vec![pub_hex],
            "the pubkey is persisted in the vault's seal-set",
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---- #847: the seat's fee report, and the version matrix of the release (v0.20 <-> v0.21) ----

    fn seat_body(gk: &str, comms: &str, seat: u16, extra: &str) -> Vec<u8> {
        format!(
            r#"{{"group_key":"{gk}","device_pub":"{comms}","seat":{seat},"write_pub":"{}"{extra}}}"#,
            "cc".repeat(32)
        )
        .into_bytes()
    }

    #[test]
    fn fee_report_is_stored_per_seat_cleared_by_a_registration_without_it_and_refused_when_malformed(
    ) {
        let gk = "55".repeat(32);
        let st = HelperState::new();
        seed(&st, &gk);
        let c = cfg();
        let _ = std::fs::remove_dir_all(c.vaults_dir.join(&gk));
        let call = |b: Vec<u8>| handle(&st, &c, &Method::Post, "/api/vault/devicekey", &b);
        let reports = || orchestrator::helper::seat_fee_reports(&c.vaults_dir, &gk, 3).unwrap();
        let (a, b) = ("aa".repeat(32), "bb".repeat(32));

        assert_eq!(
            call(seat_body(&gk, &a, 1, r#","fee_from":3590000"#)).status,
            200
        );
        assert_eq!(call(seat_body(&gk, &b, 2, "")).status, 200);
        assert_eq!(
            reports(),
            vec![Some(3_590_000), None, None],
            "seat 2 reported nothing, seat 3 has no record"
        );

        // The same seat registering again WITHOUT the field clears its report, and says it is not new.
        let again = call(seat_body(&gk, &a, 1, ""));
        assert!(again.body.contains("\"added\":false"), "{}", again.body);
        assert_eq!(reports(), vec![None, None, None]);

        // A newer report from the same seat (same registration: two devices of one seat) speaks.
        call(seat_body(&gk, &a, 1, r#","fee_from":3590000"#));
        call(seat_body(&gk, &a, 1, r#","fee_from":3600000"#));
        assert_eq!(reports()[0], Some(3_600_000));

        // A malformed value is refused and changes nothing.
        for bad in [r#""3590000""#, "-1", "1.5", "4294967296", "true", "[1]"] {
            let r = call(seat_body(&gk, &a, 1, &format!(r#","fee_from":{bad}"#)));
            assert_eq!(r.status, 400, "fee_from {bad}: {}", r.body);
        }
        assert_eq!(reports()[0], Some(3_600_000));
        // A registration that names no seat (comms key only) writes and clears nothing: it cannot say
        // which seat it speaks for, and a comms key is public among the members.
        let no_seat = |extra: &str| {
            format!(r#"{{"group_key":"{gk}","device_pub":"{a}"{extra}}}"#).into_bytes()
        };
        assert_eq!(call(no_seat(r#","fee_from":7"#)).status, 200);
        assert_eq!(reports()[0], Some(3_600_000), "no seat, no write");
        assert_eq!(call(no_seat("")).status, 200);
        assert_eq!(reports()[0], Some(3_600_000), "no seat, no clear");
        // An explicit null is the same as absent.
        assert_eq!(
            call(seat_body(&gk, &a, 1, r#","fee_from":null"#)).status,
            200
        );
        assert_eq!(reports()[0], None);
    }

    /// VERSION MATRIX (a): a v0.20 coordinator takes a v0.21 registration that carries `fee_from`.
    /// This is the request struct of `POST /api/vault/devicekey` as it was at f5bb899a (v0.20.0), frozen:
    /// no `deny_unknown_fields`, so an unknown field is ignored. And `fee_from` sits in no signed
    /// payload (seat certificate, write signature), so the old verification path cannot see it.
    #[test]
    fn version_matrix_a_v020_coordinator_ignores_fee_from_and_it_is_in_no_signed_payload() {
        #[derive(Deserialize)]
        #[allow(dead_code)]
        struct FrozenV020Req {
            group_key: String,
            device_pub: String,
            #[serde(default)]
            seat: Option<u16>,
            #[serde(default)]
            write_pub: Option<String>,
            #[serde(default)]
            proof: Option<orchestrator::seat_registry::ProofJson>,
        }
        let body = seat_body(
            &"55".repeat(32),
            &"aa".repeat(32),
            1,
            r#","fee_from":3590000"#,
        );
        let parsed: FrozenV020Req = serde_json::from_slice(&body).expect("a v0.20 route parses it");
        assert_eq!((parsed.seat, parsed.device_pub.len()), (Some(1), 64));
        // Neither signed payload carries it. Read as FIELD LISTS, not only as a name: a renamed field
        // (`fee_height`) or one added to the signed statement fails here too.
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        let read = |f: &str| std::fs::read_to_string(root.join(f)).unwrap();
        let production = |text: &str| text.split("\n#[cfg(test)]").next().unwrap().to_string();
        let seal = production(&read("konclave-seal/src/share_sig.rs"));
        let fields = seal
            .split("pub struct SeatStatement {")
            .nth(1)
            .and_then(|r| r.split('}').next())
            .unwrap()
            .lines()
            .filter_map(|l| l.trim().strip_prefix("pub "))
            .map(|l| l.split(':').next().unwrap().to_string())
            .collect::<Vec<_>>();
        assert_eq!(
            fields,
            [
                "vault_id",
                "cp",
                "t",
                "n",
                "seat",
                "pkp_digest",
                "read_key_hash",
                "comms_pub",
                "write_pub"
            ],
            "the seat certificate signs exactly these"
        );
        // The signature too: a new parameter under any name would change what the seat signs.
        assert!(
            seal.contains("pub fn seat_message(st: &SeatStatement) -> Vec<u8> {"),
            "seat_message takes the statement and nothing else"
        );
        let message = seal
            .split("pub fn seat_message")
            .nth(1)
            .and_then(|r| r.split("\n}\n").next())
            .unwrap();
        for f in &fields {
            assert!(
                message.contains(&format!("st.{f}")),
                "seat_message lacks {f}"
            );
        }
        assert_eq!(
            message.matches("st.").count(),
            fields.len(),
            "seat_message reads nothing but the statement's fields"
        );
        let lib = production(&read("konclave-seal/src/lib.rs"));
        let write_sig = lib
            .split("pub fn write_message(")
            .nth(1)
            .and_then(|r| r.split(") -> Vec<u8>").next())
            .unwrap();
        let params = write_sig
            .split(',')
            .filter_map(|p| p.split(':').next())
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty())
            .collect::<Vec<_>>();
        assert_eq!(
            params,
            ["vault_id", "action", "target", "seat", "ts", "nonce"],
            "the write signature covers exactly these"
        );
        // The device builds the statement in the wasm and the coordinator checks it here: neither
        // construction site names the report.
        for (file, text) in [
            ("konclave-wasm/src/lib.rs", read("konclave-wasm/src/lib.rs")),
            (
                "seat_registry.rs",
                read("orchestrator/src/seat_registry.rs"),
            ),
        ] {
            for chunk in text.split("SeatStatement {").skip(1) {
                let body = chunk.split("};").next().unwrap();
                assert!(
                    !body.contains("fee"),
                    "{file}: a SeatStatement carries a fee field"
                );
            }
        }
        assert!(!seal.contains("fee_from") && !lib.contains("fee_from"));
    }

    /// VERSION MATRIX (c): a rollback. A v0.20 coordinator reads the `device-keys.json` a v0.21 one
    /// wrote, with `fee_from` in it. This is the `DeviceRecord` of f5bb899a (v0.20.0), frozen, and
    /// `load_device_records` there tries a list of records first: no `deny_unknown_fields`, so the
    /// field is ignored. If it were not, the registry would read as unreadable and every write on
    /// the vault would be refused.
    #[test]
    fn version_matrix_c_a_v020_coordinator_reads_the_registry_a_v021_wrote() {
        #[derive(Deserialize, Debug, PartialEq)]
        struct FrozenV020Record {
            comms: String,
            #[serde(default)]
            seat: Option<u16>,
            #[serde(default)]
            write: Option<String>,
        }
        let gk = "57".repeat(32);
        let st = HelperState::new();
        seed(&st, &gk);
        let c = cfg();
        let _ = std::fs::remove_dir_all(c.vaults_dir.join(&gk));
        let a = "aa".repeat(32);
        let r = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/devicekey",
            &seat_body(&gk, &a, 1, r#","fee_from":3590000"#),
        );
        assert_eq!(r.status, 200);
        let file =
            std::fs::read_to_string(c.vaults_dir.join(&gk).join("device-keys.json")).unwrap();
        assert!(
            file.contains("fee_from"),
            "the v0.21 file carries the report: {file}"
        );
        let read: Vec<FrozenV020Record> = serde_json::from_str(&file).expect("a v0.20 reads it");
        assert_eq!(
            read,
            vec![FrozenV020Record {
                comms: a,
                seat: Some(1),
                write: Some("cc".repeat(32)),
            }]
        );
    }

    /// VERSION MATRIX (b): a v0.21 coordinator takes a v0.20 web that sends no `fee_from`: the seat's
    /// report is cleared, which reads as 5,000 only (the safe side).
    #[test]
    fn version_matrix_b_v021_coordinator_takes_a_registration_without_fee_from_as_no_report() {
        let gk = "56".repeat(32);
        let st = HelperState::new();
        seed(&st, &gk);
        let c = cfg();
        let _ = std::fs::remove_dir_all(c.vaults_dir.join(&gk));
        let a = "aa".repeat(32);
        let v021 = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/devicekey",
            &seat_body(&gk, &a, 1, r#","fee_from":3590000"#),
        );
        assert_eq!(v021.status, 200);
        assert_eq!(
            orchestrator::helper::seat_fee_reports(&c.vaults_dir, &gk, 3).unwrap(),
            vec![Some(3_590_000), None, None],
            "the v0.21 report was stored before the v0.20 body clears it"
        );
        let v020 = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/devicekey",
            &seat_body(&gk, &a, 1, ""),
        );
        assert_eq!(v020.status, 200, "{}", v020.body);
        assert_eq!(
            orchestrator::helper::seat_fee_reports(&c.vaults_dir, &gk, 3).unwrap(),
            vec![None, None, None]
        );
    }

    /// #821: what a seat says it reads is stored on that seat's record, beside its fee
    /// report and apart from it, cleared by a registration without it, and refused when malformed.
    /// Nothing reads it yet.
    #[test]
    fn read_version_report_is_stored_per_seat_apart_from_the_fee_and_refused_when_malformed() {
        let gk = "58".repeat(32);
        let st = HelperState::new();
        seed(&st, &gk);
        let c = cfg();
        let _ = std::fs::remove_dir_all(c.vaults_dir.join(&gk));
        let call = |b: Vec<u8>| handle(&st, &c, &Method::Post, "/api/vault/devicekey", &b);
        let reads = |seat: u16| {
            orchestrator::helper::load_device_records(&c.vaults_dir, &gk)
                .unwrap()
                .into_iter()
                .find(|r| r.seat == Some(seat))
                .and_then(|r| r.reads_sign_request)
        };
        let fees = || orchestrator::helper::seat_fee_reports(&c.vaults_dir, &gk, 3).unwrap();
        let (a, b) = ("aa".repeat(32), "bb".repeat(32));

        let r = call(seat_body(&gk, &a, 1, r#","reads_sign_request":2"#));
        assert_eq!(r.status, 200, "{}", r.body);
        assert_eq!(call(seat_body(&gk, &b, 2, "")).status, 200);
        assert_eq!((reads(1), reads(2)), (Some(2), None));

        // Each field speaks for itself: a fee report alone clears what the seat reads, and back.
        call(seat_body(&gk, &a, 1, r#","fee_from":3590000"#));
        assert_eq!((reads(1), fees()[0]), (None, Some(3_590_000)));
        let both = call(seat_body(
            &gk,
            &a,
            1,
            r#","fee_from":3590000,"reads_sign_request":2"#,
        ));
        assert!(both.body.contains("\"added\":false"), "{}", both.body);
        assert_eq!((reads(1), fees()[0]), (Some(2), Some(3_590_000)));

        for bad in [
            "0",
            "-1",
            "2.5",
            "65536",
            "65537",
            r#""2""#,
            "true",
            "[2]",
            r#"{"v":2}"#,
        ] {
            let r = call(seat_body(
                &gk,
                &a,
                1,
                &format!(r#","reads_sign_request":{bad}"#),
            ));
            assert_eq!(r.status, 400, "reads_sign_request {bad}: {}", r.body);
        }
        assert_eq!(reads(1), Some(2), "a refused body changes nothing");

        // No seat named: writes and clears nothing.
        let no_seat = |extra: &str| {
            format!(r#"{{"group_key":"{gk}","device_pub":"{a}"{extra}}}"#).into_bytes()
        };
        assert_eq!(call(no_seat(r#","reads_sign_request":3"#)).status, 200);
        assert_eq!(call(no_seat("")).status, 200);
        assert_eq!(reads(1), Some(2));

        // The largest version fits; null is the same as absent.
        call(seat_body(&gk, &a, 1, r#","reads_sign_request":65535"#));
        assert_eq!(reads(1), Some(65535));
        assert_eq!(
            call(seat_body(&gk, &a, 1, r#","reads_sign_request":null"#)).status,
            200
        );
        assert_eq!(reads(1), None);
    }

    /// VERSION MATRIX for #821: a rollback to a coordinator without the field (the `DeviceRecord`
    /// of staging f7cc7a43, frozen) still reads the registry, and the field rides in no signed
    /// payload.
    #[test]
    fn a_coordinator_without_the_read_version_field_reads_the_registry_and_it_is_unsigned() {
        #[derive(Deserialize, Debug, PartialEq)]
        struct FrozenRecord {
            comms: String,
            #[serde(default)]
            seat: Option<u16>,
            #[serde(default)]
            write: Option<String>,
            #[serde(default)]
            fee_from: Option<u32>,
        }
        let gk = "59".repeat(32);
        let st = HelperState::new();
        seed(&st, &gk);
        let c = cfg();
        let _ = std::fs::remove_dir_all(c.vaults_dir.join(&gk));
        let a = "aa".repeat(32);
        let r = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/devicekey",
            &seat_body(&gk, &a, 1, r#","reads_sign_request":2"#),
        );
        assert_eq!(r.status, 200, "{}", r.body);
        let file =
            std::fs::read_to_string(c.vaults_dir.join(&gk).join("device-keys.json")).unwrap();
        assert!(file.contains("\"reads_sign_request\":2"), "{file}");
        let read: Vec<FrozenRecord> = serde_json::from_str(&file).expect("the older one reads it");
        assert_eq!(read[0].seat, Some(1));
        let seal = include_str!("../../konclave-seal/src/share_sig.rs");
        assert!(!seal.contains("reads_sign_request"));
    }

    #[test]
    fn unknown_route_is_404() {
        let st = HelperState::new();
        let r = handle(&st, &cfg(), &Method::Get, "/api/nope", b"");
        assert_eq!(r.status, 404);
    }

    // All send rejections below fire BEFORE the engine/relay run, so no tooling is touched.

    #[test]
    fn the_ungoverned_direct_send_route_is_gone() {
        // #387: `POST /api/vault/send` opened a ceremony to an arbitrary destination with no
        // proposal/approval/roster check. It is removed; the only send path is an approved proposal.
        let st = HelperState::new();
        seed(&st, "aaaa");
        let body = br#"{"vault":"aaaa","to":"utest1xyz","amount_zat":1000,"relay_base":"https://relay.test","room":"r"}"#;
        let r = handle(&st, &cfg(), &Method::Post, "/api/vault/send", body);
        assert_eq!(r.status, 404, "the raw send route must not exist");
    }

    // A real testnet Orchard-capable unified address (payment_plan accepts it on "test").
    const TESTNET_ORCHARD_UA: &str = "utest1snsykvxrx7csenfxks3g7w865hhkmhxpdkfu3t4wrmes697vac86vw3a3nu3eylqdmp3l9svg65s86tu0djwcdfxa65fkvgz4qpnlqkr";

    /// One worker, and a client that announces a body larger than tiny_http buffers and then sends
    /// one byte. The body's deadline frees that worker, and `/api/health` answers.
    #[test]
    fn a_body_that_stops_arriving_does_not_hold_the_only_worker() {
        use std::io::{Read as _, Write as _};
        use std::time::{Duration, Instant};
        let dir = std::env::temp_dir().join(format!("konclave-hs-slowbody-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let cfg = cfg_at(&dir);
        let listener =
            konclave_http::body::listen_with_timeout("127.0.0.1:0", Duration::from_millis(300))
                .unwrap();
        let addr = listener.local_addr().unwrap();
        let server = Server::from_listener(listener, None).unwrap();
        std::thread::spawn(move || {
            let (state, locks) = (HelperState::new(), concurrency::VaultLocks::new());
            let (limits, slots) = (
                admission::Limits::new(),
                konclave_http::body::BodySlots::new(),
            );
            serve_requests(&server, &state, &cfg, &locks, &limits, &slots)
        });
        let mut stalled = std::net::TcpStream::connect(addr).unwrap();
        stalled
            .write_all(
                b"POST /api/vault/propose HTTP/1.1\r\nHost: x\r\nContent-Length: 4096\r\n\r\n{",
            )
            .unwrap();
        std::thread::sleep(Duration::from_millis(100));
        let t = Instant::now();
        let mut c = std::net::TcpStream::connect(addr).unwrap();
        c.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        c.write_all(b"GET /api/health HTTP/1.1\r\nHost: x\r\n\r\n")
            .unwrap();
        let mut got = [0u8; 64];
        let n = c.read(&mut got).unwrap_or(0);
        let got = String::from_utf8_lossy(&got[..n]);
        assert!(got.starts_with("HTTP/1.1 200"), "got {got:?}");
        assert!(t.elapsed() < Duration::from_secs(3));
        drop(stalled);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A coordinator that receives no connection for longer than the socket timeout still answers
    /// the next one: a quiet stretch never ends the server.
    #[test]
    fn a_quiet_coordinator_still_answers_the_next_request() {
        use std::io::{Read as _, Write as _};
        use std::time::Duration;
        let dir = std::env::temp_dir().join(format!("konclave-hs-quiet-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let cfg = cfg_at(&dir);
        let listener =
            konclave_http::body::listen_with_timeout("127.0.0.1:0", Duration::from_millis(200))
                .unwrap();
        let addr = listener.local_addr().unwrap();
        let server = Server::from_listener(listener, None).unwrap();
        std::thread::spawn(move || {
            let (state, locks) = (HelperState::new(), concurrency::VaultLocks::new());
            let (limits, slots) = (
                admission::Limits::new(),
                konclave_http::body::BodySlots::new(),
            );
            serve_requests(&server, &state, &cfg, &locks, &limits, &slots)
        });
        std::thread::sleep(Duration::from_millis(700));
        let mut c = std::net::TcpStream::connect(addr).unwrap();
        c.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        c.write_all(b"GET /api/health HTTP/1.1\r\nHost: x\r\n\r\n")
            .unwrap();
        let mut got = [0u8; 64];
        let n = c.read(&mut got).unwrap_or(0);
        let got = String::from_utf8_lossy(&got[..n]);
        assert!(got.starts_with("HTTP/1.1 200"), "got {got:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A body framed by a transfer encoding is refused before any of it is read, so a chunk-size
    /// line that never ends costs the coordinator nothing. Every route, before it is served.
    #[test]
    fn a_chunked_body_is_refused_before_it_is_read() {
        use std::io::{Read as _, Write as _};
        use std::time::Duration;
        let dir = std::env::temp_dir().join(format!("konclave-hs-chunked-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let cfg = cfg_at(&dir);
        let listener =
            konclave_http::body::listen_with_timeout("127.0.0.1:0", Duration::from_millis(500))
                .unwrap();
        let addr = listener.local_addr().unwrap();
        let server = Server::from_listener(listener, None).unwrap();
        std::thread::spawn(move || {
            let (state, locks) = (HelperState::new(), concurrency::VaultLocks::new());
            let (limits, slots) = (
                admission::Limits::new(),
                konclave_http::body::BodySlots::new(),
            );
            serve_requests(&server, &state, &cfg, &locks, &limits, &slots)
        });
        let ask = |head: &'static str, tail: Vec<u8>| {
            let mut c = std::net::TcpStream::connect(addr).unwrap();
            c.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
            let mut w = c.try_clone().unwrap();
            let sender = std::thread::spawn(move || {
                let _ = w.write_all(head.as_bytes());
                let _ = w.write_all(&tail);
            });
            let mut got = [0u8; 64];
            let n = c.read(&mut got).unwrap_or(0);
            drop(c);
            let _ = sender.join();
            String::from_utf8_lossy(&got[..n]).into_owned()
        };
        let got = ask(
            "POST /api/vault/proposals HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n",
            b"5\r\nhello\r\n0\r\n\r\n".to_vec(),
        );
        assert!(got.starts_with("HTTP/1.1 411"), "got {got:?}");
        let got = ask(
            "POST /api/health HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n",
            vec![b'f'; 8 << 20],
        );
        assert!(got.starts_with("HTTP/1.1 411"), "got {got:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A declared length past the ceiling is refused unread. The request is then dropped with its
    /// body undrained, and the server must neither try to take that length into memory nor go on
    /// reading the connection as if the next request started inside the body.
    #[test]
    fn a_huge_declared_body_does_not_end_the_coordinator() {
        use std::io::{Read as _, Write as _};
        use std::time::Duration;
        let dir = std::env::temp_dir().join(format!("konclave-hs-hugebody-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let cfg = cfg_at(&dir);
        let listener =
            konclave_http::body::listen_with_timeout("127.0.0.1:0", Duration::from_millis(500))
                .unwrap();
        let addr = listener.local_addr().unwrap();
        let server = Server::from_listener(listener, None).unwrap();
        std::thread::spawn(move || {
            let (state, locks) = (HelperState::new(), concurrency::VaultLocks::new());
            let (limits, slots) = (
                admission::Limits::new(),
                konclave_http::body::BodySlots::new(),
            );
            serve_requests(&server, &state, &cfg, &locks, &limits, &slots)
        });
        let ask = |raw: &[u8]| {
            let mut c = std::net::TcpStream::connect(addr).unwrap();
            c.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
            let _ = c.write_all(raw);
            let mut got = [0u8; 64];
            let n = c.read(&mut got).unwrap_or(0);
            String::from_utf8_lossy(&got[..n]).into_owned()
        };
        for path in ["/api/vault/proposals", "/api/health", "/nowhere"] {
            let raw = format!(
                "POST {path} HTTP/1.1\r\nHost: x\r\nContent-Length: 9223372036854775807\r\n\r\n{{"
            );
            let _ = ask(raw.as_bytes());
        }
        let got = ask(b"GET /api/health HTTP/1.1\r\nHost: x\r\n\r\n");
        assert!(got.starts_with("HTTP/1.1 200"), "got {got:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn cfg_at(dir: &std::path::Path) -> HelperConfig {
        let mut c = cfg();
        c.vaults_dir = dir.to_path_buf();
        c
    }

    #[test]
    fn create_proposal_rejects_before_persisting() {
        let st = HelperState::new();
        // bad json
        assert_eq!(
            handle(&st, &cfg(), &Method::Post, "/api/vault/proposals", b"x").status,
            400
        );
        // unknown vault
        let body = format!(
            r#"{{"vault":"zzzz","proposer":"a","to":"{TESTNET_ORCHARD_UA}","amount_zat":1000}}"#
        );
        assert_eq!(
            handle(
                &st,
                &cfg(),
                &Method::Post,
                "/api/vault/proposals",
                body.as_bytes()
            )
            .status,
            404
        );
        // known vault but empty proposer, then bad address (both 400, nothing written)
        seed(&st, "aaaa");
        let no_proposer = br#"{"vault":"aaaa","proposer":"","to":"utest1x","amount_zat":1000}"#;
        assert_eq!(
            handle(
                &st,
                &cfg(),
                &Method::Post,
                "/api/vault/proposals",
                no_proposer
            )
            .status,
            400
        );
        let bad_addr = br#"{"vault":"aaaa","proposer":"alice","to":"garbage","amount_zat":1000}"#;
        assert_eq!(
            handle(&st, &cfg(), &Method::Post, "/api/vault/proposals", bad_addr).status,
            400
        );
    }

    /// #288: votes are unauthenticated, so a stranger with the vault id could vote as ANY name.
    /// That is how a refusal list gets filled with seats that do not exist.
    #[test]
    fn a_vote_from_someone_who_is_not_a_member_is_refused() {
        let dir = std::env::temp_dir().join(format!("konclave-hs-roster-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let cfg = cfg_at(&dir);
        let st = HelperState::new();
        seed(&st, "aaaa");
        handle(
            &st,
            &cfg,
            &Method::Post,
            "/api/vault/members",
            br#"{"vault":"aaaa","names":["alice","bob"]}"#,
        );
        let body = format!(
            r#"{{"vault":"aaaa","proposer":"alice","to":"{TESTNET_ORCHARD_UA}","amount_zat":1000000}}"#
        );
        let created = handle(
            &st,
            &cfg,
            &Method::Post,
            "/api/vault/proposals",
            body.as_bytes(),
        );
        let id = created
            .body
            .split("\"id\":\"")
            .nth(1)
            .unwrap()
            .split('"')
            .next()
            .unwrap()
            .to_string();

        let path = format!("/api/vault/proposals/{id}/refuse");
        let outsider = handle(
            &st,
            &cfg,
            &Method::Post,
            &path,
            br#"{"vault":"aaaa","member":"mallory"}"#,
        );
        assert_eq!(
            outsider.status, 403,
            "a name that is not a seat cannot vote"
        );

        // A real seat still can.
        let member = handle(
            &st,
            &cfg,
            &Method::Post,
            &path,
            br#"{"vault":"aaaa","member":"bob"}"#,
        );
        assert_eq!(member.status, 200);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #288: `refused` is DERIVED from the refusal count, not stamped. Treating it as terminal made
    /// one refusal a one-way door, and with unauthenticated votes that door could be shut by a
    /// stranger. A member must be able to withdraw a refusal.
    #[test]
    fn a_refusal_can_be_withdrawn_and_the_proposal_comes_back() {
        let dir = std::env::temp_dir().join(format!("konclave-hs-unbrick-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let cfg = cfg_at(&dir);
        let st = HelperState::new();
        seed(&st, "aaaa"); // 2 of 3
        let body = format!(
            r#"{{"vault":"aaaa","proposer":"alice","to":"{TESTNET_ORCHARD_UA}","amount_zat":1000000}}"#
        );
        let created = handle(
            &st,
            &cfg,
            &Method::Post,
            "/api/vault/proposals",
            body.as_bytes(),
        );
        let id = created
            .body
            .split("\"id\":\"")
            .nth(1)
            .unwrap()
            .split('"')
            .next()
            .unwrap()
            .to_string();

        // Two refusals on a 2-of-3 make the quorum unreachable -> refused.
        for who in ["bob", "carol"] {
            let path = format!("/api/vault/proposals/{id}/refuse");
            let body = format!(r#"{{"vault":"aaaa","member":"{who}"}}"#);
            let r = handle(&st, &cfg, &Method::Post, &path, body.as_bytes());
            assert_eq!(r.status, 200);
        }
        let listed = handle(
            &st,
            &cfg,
            &Method::Get,
            "/api/vault/proposals?vault=aaaa",
            b"",
        );
        assert!(
            listed.body.contains("\"state\":\"refused\""),
            "two refusals kill a 2-of-3"
        );

        // Bob changes his mind. Before this fix the vault was stuck here forever.
        let path = format!("/api/vault/proposals/{id}/approve");
        let back = handle(
            &st,
            &cfg,
            &Method::Post,
            &path,
            br#"{"vault":"aaaa","member":"bob"}"#,
        );
        assert_eq!(back.status, 200, "a refusal must not be a one-way door");
        assert!(
            !back.body.contains("\"state\":\"refused\""),
            "withdrawing the refusal brings the proposal back"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #288: a vault registered with threshold 0 can never reach `ready`, so every proposal it will
    /// ever hold stays pending forever with nothing on screen saying why.
    #[test]
    fn registering_with_an_unusable_quorum_is_refused() {
        let st = HelperState::new();
        let bad = [
            br#"{"group_key":"aa","threshold":0,"total":3}"#.as_slice(),
            br#"{"group_key":"aa","threshold":4,"total":3}"#.as_slice(),
        ];
        for body in bad {
            let key = point_key(9);
            let b = String::from_utf8(body.to_vec())
                .unwrap()
                .replace("\"aa\"", &format!("\"{key}\""));
            let r = handle(&st, &cfg(), &Method::Post, "/api/vault", b.as_bytes());
            assert_eq!(r.status, 400, "an unusable quorum must not register: {b}");
        }
    }

    /// #589. A quorum of one is refused at registration (any member could spend alone, and frost-core
    /// signs nothing below 2), for every vault size; 0/0 from an older client and 2-of-2 still pass.
    #[test]
    fn a_quorum_of_one_is_refused_and_two_or_the_legacy_zero_is_not() {
        let body = |t: u16, n: u16| {
            format!(
                r#"{{"group_key":"{}","threshold":{t},"total":{n}}}"#,
                point_key(9)
            )
        };
        for n in 1..=5 {
            let r = parse_registration(body(1, n).as_bytes())
                .err()
                .unwrap_or_else(|| panic!("1-of-{n} must be refused"));
            assert_eq!(r.status, 400, "1-of-{n}");
            assert!(r.body.contains("at least 2 approvals"), "{}", r.body);
        }
        for (t, n) in [(0, 0), (2, 2), (2, 3)] {
            assert!(
                parse_registration(body(t, n).as_bytes()).is_ok(),
                "{t}-of-{n}"
            );
        }
    }

    /// #590. A key of the right shape that no vault can have is refused with a 400 that names the key,
    /// before the creation gate, the quorum or anything else is read.
    #[test]
    fn a_registration_key_that_is_not_a_vault_key_is_refused() {
        let mut odd = konclave_seal::hex::decode_exact::<32>(&point_key(9)).unwrap();
        odd[31] |= 0x80;
        let odd: String = odd.iter().map(|x| format!("{x:02x}")).collect();
        for key in [
            "00".repeat(32),
            odd,
            "ff".repeat(32),
            "01000000ed302d991bf94c09fc98462200000000000000000000000000000040".to_string(),
        ] {
            let body = format!(r#"{{"group_key":"{key}","threshold":2,"total":3}}"#);
            let r = parse_registration(body.as_bytes())
                .err()
                .unwrap_or_else(|| panic!("{key} must be refused"));
            assert_eq!(r.status, 400, "{key}");
            assert!(
                r.body.contains("not a valid vault key"),
                "{key}: {}",
                r.body
            );
        }
        let real = format!(
            r#"{{"group_key":"{}","threshold":2,"total":3}}"#,
            point_key(9)
        );
        assert!(parse_registration(real.as_bytes()).is_ok());
    }

    /// #821: the signing request is sized for at most `MAX_SEATS` devices, so no vault has more seats.
    #[test]
    fn a_vault_with_more_seats_than_the_app_offers_is_refused() {
        let max = orchestrator::helper::MAX_SEATS;
        let body = |total: u16| {
            format!(
                r#"{{"group_key":"{}","threshold":2,"total":{total}}}"#,
                point_key(9)
            )
        };
        assert!(parse_registration(body(max).as_bytes()).is_ok());
        let r = parse_registration(body(max + 1).as_bytes())
            .err()
            .expect("refused");
        assert_eq!(r.status, 400);
        assert!(
            r.body.contains(&format!("at most {max} seats")),
            "{}",
            r.body
        );
    }

    #[test]
    fn proposals_create_list_vote_flow() {
        let dir = std::env::temp_dir().join(format!("konclave-hs-prop-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let cfg = cfg_at(&dir);
        let st = HelperState::new();
        seed(&st, "aaaa"); // threshold 2 of 3

        // create (proposer alice auto-approves -> 1 of 2 -> pending)
        let body = format!(
            r#"{{"vault":"aaaa","proposer":"alice","to":"{TESTNET_ORCHARD_UA}","amount_zat":1000000}}"#
        );
        let created = handle(
            &st,
            &cfg,
            &Method::Post,
            "/api/vault/proposals",
            body.as_bytes(),
        );
        assert_eq!(created.status, 200);
        assert!(created.body.contains("\"state\":\"pending\""));
        let id = created
            .body
            .split("\"id\":\"")
            .nth(1)
            .unwrap()
            .split('"')
            .next()
            .unwrap()
            .to_string();

        // list shows it
        let listed = handle(
            &st,
            &cfg,
            &Method::Get,
            "/api/vault/proposals?vault=aaaa",
            b"",
        );
        assert_eq!(listed.status, 200);
        assert!(listed.body.contains(&id));

        // bob approves -> 2 of 2 -> ready
        let vote = br#"{"vault":"aaaa","member":"bob"}"#;
        let path = format!("/api/vault/proposals/{id}/approve");
        let voted = handle(&st, &cfg, &Method::Post, &path, vote);
        assert_eq!(voted.status, 200);
        assert!(voted.body.contains("\"state\":\"ready\""));

        // voting on a nonexistent proposal is 404
        let miss = handle(
            &st,
            &cfg,
            &Method::Post,
            "/api/vault/proposals/nope/approve",
            vote,
        );
        assert_eq!(miss.status, 404);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn create_payroll_validates_and_sums() {
        let dir = std::env::temp_dir().join(format!("konclave-hs-payroll-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let cfg = cfg_at(&dir);
        let st = HelperState::new();
        seed(&st, "aaaa"); // 2 of 3

        // bad json / unknown vault / empty lines / bad line -> all rejected before persisting
        assert_eq!(
            handle(&st, &cfg, &Method::Post, "/api/vault/payroll", b"x").status,
            400
        );
        let unknown = format!(
            r#"{{"vault":"zzz","proposer":"a","lines":[{{"to":"{TESTNET_ORCHARD_UA}","amount_zat":1000}}]}}"#
        );
        assert_eq!(
            handle(
                &st,
                &cfg,
                &Method::Post,
                "/api/vault/payroll",
                unknown.as_bytes()
            )
            .status,
            404
        );
        assert_eq!(
            handle(
                &st,
                &cfg,
                &Method::Post,
                "/api/vault/payroll",
                br#"{"vault":"aaaa","proposer":"a","lines":[]}"#
            )
            .status,
            400
        );
        let bad_line =
            br#"{"vault":"aaaa","proposer":"a","lines":[{"to":"garbage","amount_zat":1000}]}"#;
        assert_eq!(
            handle(&st, &cfg, &Method::Post, "/api/vault/payroll", bad_line).status,
            400
        );

        // valid 2-line payroll: kind=payroll, amount_zat = the sum
        let ok = format!(
            r#"{{"vault":"aaaa","proposer":"alice","lines":[{{"label":"Rent","to":"{TESTNET_ORCHARD_UA}","amount_zat":1000000}},{{"to":"{TESTNET_ORCHARD_UA}","amount_zat":2000000}}]}}"#
        );
        let r = handle(
            &st,
            &cfg,
            &Method::Post,
            "/api/vault/payroll",
            ok.as_bytes(),
        );
        assert_eq!(r.status, 200);
        assert!(r.body.contains("\"kind\":\"payroll\""));
        assert!(r.body.contains("\"amount_zat\":3000000"));
        assert!(r.body.contains("Rent"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #296. A payroll on the web path carries its own name: stored on the record, returned on the
    /// read, and absent (no key at all) when none was sent.
    #[test]
    fn a_payroll_title_is_stored_and_returned_on_the_read() {
        let dir = std::env::temp_dir().join(format!("konclave-hs-ptitle-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let cfg = cfg_at(&dir);
        let st = HelperState::new();
        seed(&st, "aaaa");
        let titled = format!(
            r#"{{"vault":"aaaa","proposer":"alice","title":"  Payroll · April 2026 ","lines":[{{"to":"{TESTNET_ORCHARD_UA}","amount_zat":1000}}]}}"#
        );
        let r = handle(
            &st,
            &cfg,
            &Method::Post,
            "/api/vault/payroll",
            titled.as_bytes(),
        );
        assert_eq!(r.status, 200, "{}", r.body);
        let made: HelperProposal = serde_json::from_str(&r.body).unwrap();
        assert_eq!(made.title.as_deref(), Some("Payroll · April 2026"));
        // The payroll's memo stays empty: the title is not smuggled into the on-chain memo field.
        assert_eq!(made.memo, None);
        let listed = orchestrator::helper::list_proposals(&cfg.vaults_dir, "aaaa", now_unix());
        assert_eq!(listed[0].title.as_deref(), Some("Payroll · April 2026"));

        let untitled = format!(
            r#"{{"vault":"aaaa","proposer":"alice","lines":[{{"to":"{TESTNET_ORCHARD_UA}","amount_zat":1000}}]}}"#
        );
        let r = handle(
            &st,
            &cfg,
            &Method::Post,
            "/api/vault/payroll",
            untitled.as_bytes(),
        );
        assert_eq!(r.status, 200, "{}", r.body);
        assert!(!r.body.contains("\"title\""), "{}", r.body);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #296. A title the rule refuses is a 400 before anything is stored, never a silently cut name.
    #[test]
    fn a_payroll_with_a_bad_title_is_refused_and_stores_nothing() {
        let dir =
            std::env::temp_dir().join(format!("konclave-hs-pbadtitle-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let cfg = cfg_at(&dir);
        let st = HelperState::new();
        seed(&st, "aaaa");
        let long = "a".repeat(orchestrator::helper::PAYROLL_TITLE_MAX_CHARS + 1);
        for title in [long.as_str(), "Payroll\\nApril", "Payroll \\u202Elirpa"] {
            let body = format!(
                r#"{{"vault":"aaaa","proposer":"alice","title":"{title}","lines":[{{"to":"{TESTNET_ORCHARD_UA}","amount_zat":1000}}]}}"#
            );
            let r = handle(
                &st,
                &cfg,
                &Method::Post,
                "/api/vault/payroll",
                body.as_bytes(),
            );
            assert_eq!(r.status, 400, "{title:?}: {}", r.body);
            assert!(r.body.contains("payroll title"), "{}", r.body);
        }
        no_proposal_stored(&cfg, "aaaa");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #296. A single payment takes no title: `memo` is its on-chain memo, and a `title` in the body
    /// is not stored on it.
    #[test]
    fn a_single_payment_stores_no_title() {
        let dir = std::env::temp_dir().join(format!("konclave-hs-paytitle-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let cfg = cfg_at(&dir);
        let st = HelperState::new();
        seed(&st, "aaaa");
        let body = format!(
            r#"{{"vault":"aaaa","proposer":"alice","to":"{TESTNET_ORCHARD_UA}","amount_zat":1000,"memo":"rent","title":"x"}}"#
        );
        let r = handle(
            &st,
            &cfg,
            &Method::Post,
            "/api/vault/proposals",
            body.as_bytes(),
        );
        assert_eq!(r.status, 200, "{}", r.body);
        let made: HelperProposal = serde_json::from_str(&r.body).unwrap();
        assert_eq!(made.title, None);
        assert_eq!(made.memo.as_deref(), Some("rent"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn proposal_send_rejects_before_engine() {
        let dir = std::env::temp_dir().join(format!("konclave-hs-psend-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let cfg = cfg_at(&dir);
        let st = HelperState::new();
        seed(&st, "aaaa"); // 2 of 3

        // unknown vault -> 404
        let body =
            br#"{"vault":"zzzz","relay_base":"https://relay.test","room":"r","dry_run":false}"#;
        assert_eq!(
            handle(
                &st,
                &cfg,
                &Method::Post,
                "/api/vault/proposals/x/send",
                body
            )
            .status,
            404
        );
        // unknown proposal -> 404
        let body2 =
            br#"{"vault":"aaaa","relay_base":"https://relay.test","room":"r","dry_run":false}"#;
        assert_eq!(
            handle(
                &st,
                &cfg,
                &Method::Post,
                "/api/vault/proposals/nope/send",
                body2
            )
            .status,
            404
        );
        // a pending (not-ready) proposal -> 409, never reaching the engine
        let create = format!(
            r#"{{"vault":"aaaa","proposer":"alice","to":"{TESTNET_ORCHARD_UA}","amount_zat":1000000}}"#
        );
        let created = handle(
            &st,
            &cfg,
            &Method::Post,
            "/api/vault/proposals",
            create.as_bytes(),
        );
        let id = created
            .body
            .split("\"id\":\"")
            .nth(1)
            .unwrap()
            .split('"')
            .next()
            .unwrap();
        let send_path = format!("/api/vault/proposals/{id}/send");
        let r = handle(&st, &cfg, &Method::Post, &send_path, body2);
        assert_eq!(r.status, 409);
        assert!(r.body.contains("not ready"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---- §8 on the hosted path: a Sapling-only destination is refused at every entry ----
    //
    // These run on a MAINNET coordinator config (the test config is testnet, and inside these tests
    // only). On testnet a mainnet `zs1` address is refused as the wrong network before the pool is
    // ever looked at, which would keep these green whatever the Orchard check said. So each one also
    // asserts the refusal TEXT: a 400 alone is what the wrong-network refusal answers too.

    // A real mainnet Sapling-only address: the same vector as `SAPLING` in orchestrator's
    // `address.rs` tests (`sapling_only_is_not_payable_lock_risk`), which another crate cannot reach.
    const MAIN_SAPLING: &str =
        "zs1qqqqqqqqqqqqqqqqqqcguyvaw2vjk4sdyeg0lc970u659lvhqq7t0np6hlup5lusxle75c8v35z";
    // A real mainnet Unified address with an Orchard receiver (the slice vault's, as in
    // orchestrator's `address.rs` and `helper.rs` tests).
    const MAIN_ORCHARD_UA: &str = "u1vjgxlvz4ewnt43rkq6fzexpl639745spx369tc4j9n9l0qnt9rufxdt2pxe3jtku7lqv4gtzfqafxtf7gal5y9gmz84nkza6z5d406dr";
    // `SendReject::NotOrchard`'s text, as a literal, so a change to it is seen here.
    const NOT_ORCHARD_TEXT: &str = "this address cannot receive shielded Orchard funds";

    fn mainnet(mut c: HelperConfig) -> HelperConfig {
        c.network = "main".into();
        c
    }

    fn assert_refused_as_not_orchard(r: &Resp) {
        assert_eq!(r.status, 400, "{}", r.body);
        let b: serde_json::Value = serde_json::from_str(&r.body).unwrap();
        assert_eq!(b["error"], NOT_ORCHARD_TEXT, "{}", r.body);
        assert_eq!(b["reason"], "sapling_destination", "{}", r.body);
    }

    /// #1187/#1292: the refusal carries its case, so a screen names it instead of matching text,
    /// and the text stays the one app versions already installed word from.
    #[test]
    fn a_payment_to_a_tex_address_is_refused_by_name() {
        let c = mainnet(cfg());
        let st = HelperState::new();
        seed(&st, "aaaa");
        let body = r#"{"vault":"aaaa","proposer":"alice","to":"tex1s2rt77ggv6q989lr49rkgzmh5slsksa9khdgte","amount_zat":1000}"#;
        let r = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/proposals",
            body.as_bytes(),
        );
        assert_eq!(r.status, 400, "{}", r.body);
        let b: serde_json::Value = serde_json::from_str(&r.body).unwrap();
        assert_eq!(b["error"], NOT_ORCHARD_TEXT, "{}", r.body);
        assert_eq!(b["reason"], "tex_address", "{}", r.body);
        no_proposal_stored(&c, "aaaa");
    }

    fn no_proposal_stored(c: &HelperConfig, vault: &str) {
        assert!(
            orchestrator::helper::list_proposals(&c.vaults_dir, vault, now_unix()).is_empty(),
            "a refused destination must leave nothing on the desk"
        );
        assert!(!orchestrator::helper::proposals_dir(&c.vaults_dir, vault).exists());
    }

    #[test]
    fn a_payment_to_a_sapling_only_address_is_refused_and_stores_nothing() {
        let c = mainnet(cfg());
        let st = HelperState::new();
        seed(&st, "aaaa");
        let body = format!(
            r#"{{"vault":"aaaa","proposer":"alice","to":"{MAIN_SAPLING}","amount_zat":1000}}"#
        );
        let r = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/proposals",
            body.as_bytes(),
        );
        assert_refused_as_not_orchard(&r);
        no_proposal_stored(&c, "aaaa");
    }

    #[test]
    fn a_payroll_with_one_sapling_only_line_is_refused_and_stores_nothing() {
        let c = mainnet(cfg());
        let st = HelperState::new();
        seed(&st, "aaaa");
        // The Sapling line sits between two good ones: one line is enough to refuse the payroll.
        let body = format!(
            r#"{{"vault":"aaaa","proposer":"alice","lines":[{{"label":"Rent","to":"{MAIN_ORCHARD_UA}","amount_zat":1000}},{{"label":"Ana","to":"{MAIN_SAPLING}","amount_zat":2000}},{{"to":"{MAIN_ORCHARD_UA}","amount_zat":3000}}]}}"#
        );
        let r = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/payroll",
            body.as_bytes(),
        );
        assert_refused_as_not_orchard(&r);
        no_proposal_stored(&c, "aaaa");
    }

    /// The control for the two refusals: on the same mainnet config, the same requests with Orchard
    /// destinations are stored. So what refused them is the pool, not the network or the vault.
    #[test]
    fn the_same_requests_to_an_orchard_receiver_are_stored_on_mainnet() {
        let c = mainnet(cfg());
        let st = HelperState::new();
        seed(&st, "aaaa");
        let payment = format!(
            r#"{{"vault":"aaaa","proposer":"alice","to":"{MAIN_ORCHARD_UA}","amount_zat":1000}}"#
        );
        let r = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/proposals",
            payment.as_bytes(),
        );
        assert_eq!(r.status, 200, "{}", r.body);
        let payroll = format!(
            r#"{{"vault":"aaaa","proposer":"alice","lines":[{{"to":"{MAIN_ORCHARD_UA}","amount_zat":1000}},{{"to":"{MAIN_ORCHARD_UA}","amount_zat":2000}}]}}"#
        );
        let r = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/payroll",
            payroll.as_bytes(),
        );
        assert_eq!(r.status, 200, "{}", r.body);
        assert_eq!(
            orchestrator::helper::list_proposals(&c.vaults_dir, "aaaa", now_unix()).len(),
            2
        );
    }

    /// The send re-validates what it spends (`send_plan_for`), so a ready proposal whose stored
    /// destination is Sapling-only - however it got there - is refused before anything is built.
    #[cfg(unix)]
    #[test]
    fn a_ready_payment_to_a_sapling_only_address_is_refused_at_the_send() {
        let st = HelperState::new();
        seed(&st, "relayv");
        let mut c = mainnet(cfg());
        let (fake, log) = fake_devtool(&c.vaults_dir, None);
        c.devtool = fake;
        a_ready_proposal(&c.vaults_dir, "relayv");
        let p = HelperProposal {
            to: MAIN_SAPLING.into(),
            ..load_proposal(&c.vaults_dir, "relayv", "p1", now_unix()).unwrap()
        };
        orchestrator::helper::save_proposal(&c.vaults_dir, &p).unwrap();

        let r = real_send(&st, &c);
        assert_refused_as_not_orchard(&r);
        assert!(!std::fs::read_to_string(&log)
            .map(|t| t.contains("pczt"))
            .unwrap_or(false));
        let saved = load_proposal(&c.vaults_dir, "relayv", "p1", now_unix()).unwrap();
        assert_eq!(saved.state, "ready", "a refused send changes nothing");
        assert!(saved.txid.is_none());
    }

    #[cfg(unix)]
    #[test]
    fn a_ready_payroll_with_a_sapling_only_line_is_refused_at_the_send() {
        let st = HelperState::new();
        seed(&st, "relayv");
        let mut c = mainnet(cfg());
        let (fake, log) = fake_devtool(&c.vaults_dir, None);
        c.devtool = fake;
        a_ready_proposal(&c.vaults_dir, "relayv");
        let line = |to: &str, amount_zat: u64| orchestrator::helper::PayrollLine {
            label: String::new(),
            to: to.into(),
            amount_zat,
            memo: None,
        };
        let p = HelperProposal {
            kind: "payroll".into(),
            to: String::new(),
            amount_zat: 3000,
            lines: vec![line(MAIN_ORCHARD_UA, 1000), line(MAIN_SAPLING, 2000)],
            ..load_proposal(&c.vaults_dir, "relayv", "p1", now_unix()).unwrap()
        };
        orchestrator::helper::save_proposal(&c.vaults_dir, &p).unwrap();

        let r = real_send(&st, &c);
        assert_refused_as_not_orchard(&r);
        assert!(!std::fs::read_to_string(&log)
            .map(|t| t.contains("pczt"))
            .unwrap_or(false));
        let saved = load_proposal(&c.vaults_dir, "relayv", "p1", now_unix()).unwrap();
        assert_eq!(saved.state, "ready", "a refused send changes nothing");
        assert!(saved.txid.is_none());
    }

    #[test]
    fn a_stranger_cannot_replace_a_vault_roster() {
        // The roster check on votes is only as strong as who may write the roster. This endpoint is
        // unauthenticated, so before #288 anyone holding a vault id could swap the member list for
        // names of their own and then vote as them.
        let dir = std::env::temp_dir().join(format!("konclave-hs-claim-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let cfg = cfg_at(&dir);
        let st = HelperState::new();
        seed(&st, "aaaa");

        let real = br#"{"vault":"aaaa","names":["Alice","Bob","Carol"]}"#;
        assert_eq!(
            handle(&st, &cfg, &Method::Post, "/api/vault/members", real).status,
            200
        );
        // Every device posts the same list when the DKG finishes: a repeat is normal.
        assert_eq!(
            handle(&st, &cfg, &Method::Post, "/api/vault/members", real).status,
            200
        );

        // The attack: replace the roster, then vote as the name you just installed.
        let hostile = br#"{"vault":"aaaa","names":["Mallory"]}"#;
        let refused = handle(&st, &cfg, &Method::Post, "/api/vault/members", hostile);
        assert_eq!(refused.status, 409);

        let after = handle(
            &st,
            &cfg,
            &Method::Get,
            "/api/vault/members?vault=aaaa",
            b"",
        );
        assert!(
            after.body.contains("Alice") && !after.body.contains("Mallory"),
            "the roster moved: {}",
            after.body
        );

        // And with the roster intact, the installed name is still refused a vote.
        let vote = br#"{"vault":"aaaa","member":"Mallory"}"#;
        assert_eq!(
            handle(
                &st,
                &cfg,
                &Method::Post,
                "/api/vault/proposals/nope/approve",
                vote
            )
            .status,
            403
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn members_set_and_get() {
        let dir = std::env::temp_dir().join(format!("konclave-hs-members-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let cfg = cfg_at(&dir);
        let st = HelperState::new();
        seed(&st, "aaaa");
        // unknown vault -> 404 on both
        assert_eq!(
            handle(&st, &cfg, &Method::Get, "/api/vault/members?vault=zzz", b"").status,
            404
        );
        let bad = br#"{"vault":"zzz","names":["Alice"]}"#;
        assert_eq!(
            handle(&st, &cfg, &Method::Post, "/api/vault/members", bad).status,
            404
        );
        // empty by default
        let empty = handle(
            &st,
            &cfg,
            &Method::Get,
            "/api/vault/members?vault=aaaa",
            b"",
        );
        assert!(empty.body.contains("\"members\":[]"));
        // set then get
        let set = br#"{"vault":"aaaa","names":["Alice","Bob","Carol"]}"#;
        assert_eq!(
            handle(&st, &cfg, &Method::Post, "/api/vault/members", set).status,
            200
        );
        let got = handle(
            &st,
            &cfg,
            &Method::Get,
            "/api/vault/members?vault=aaaa",
            b"",
        );
        assert!(got.body.contains("Alice") && got.body.contains("Carol"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn ledger_lists_only_sent_and_csv() {
        let dir = std::env::temp_dir().join(format!("konclave-hs-ledger-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let cfg = cfg_at(&dir);
        let st = HelperState::new();
        seed(&st, "aaaa");
        // unknown vault -> 404 on both
        assert_eq!(
            handle(&st, &cfg, &Method::Get, "/api/vault/ledger?vault=zzz", b"").status,
            404
        );
        assert_eq!(
            handle(
                &st,
                &cfg,
                &Method::Get,
                "/api/vault/ledger.csv?vault=zzz",
                b""
            )
            .status,
            404
        );
        // a sent proposal (governed payment) + a non-sent one that must NOT appear
        let sent = HelperProposal {
            id: "s1".into(),
            vault_id: "aaaa".into(),
            kind: "payment".into(),
            to: "utest1x".into(),
            amount_zat: 5000,
            memo: Some("hi".into()),
            title: None,
            lines: vec![],
            proposer: "alice".into(),
            state: "sent".into(),
            approvals: vec!["alice".into(), "bob".into()],
            refusals: vec![],
            votes: vec![],
            threshold: 2,
            total: 3,
            created_at_unix: 100,
            expiry_unix: 0,
            txid: Some("abc123txid".into()),
        };
        save_proposal(&cfg.vaults_dir, &sent).unwrap();
        let mut pending = sent.clone();
        pending.id = "pend".into();
        pending.state = "pending".into();
        pending.approvals = vec!["alice".into()];
        pending.txid = None;
        save_proposal(&cfg.vaults_dir, &pending).unwrap();

        let led = handle(&st, &cfg, &Method::Get, "/api/vault/ledger?vault=aaaa", b"");
        assert_eq!(led.status, 200);
        assert!(led.body.contains("abc123txid"));
        assert!(!led.body.contains("\"id\":\"pend\""));
        let csv = handle(
            &st,
            &cfg,
            &Method::Get,
            "/api/vault/ledger.csv?vault=aaaa",
            b"",
        );
        assert_eq!(csv.status, 200);
        assert!(csv.body.starts_with("created_at_unix,amount_zat"));
        assert!(csv.body.contains("abc123txid"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn ceremonies_unknown_vault_is_404() {
        let st = HelperState::new();
        let r = handle(
            &st,
            &cfg(),
            &Method::Get,
            "/api/vault/ceremonies?vault=zzzz",
            b"",
        );
        assert_eq!(r.status, 404);
    }

    #[test]
    fn ceremonies_known_vault_returns_a_list() {
        // A registered vault with no trail yet returns an empty list (no engine needed).
        let st = HelperState::new();
        seed(&st, "aaaa");
        let r = handle(
            &st,
            &cfg(),
            &Method::Get,
            "/api/vault/ceremonies?vault=aaaa",
            b"",
        );
        assert_eq!(r.status, 200);
        assert!(r.body.contains("\"ceremonies\":[]"));
    }

    #[test]
    fn balance_unknown_vault_is_404() {
        // The unknown-vault branch is decided before any sync/engine runs, so it is testable.
        let st = HelperState::new();
        let r = handle(
            &st,
            &cfg(),
            &Method::Get,
            "/api/vault/balance?vault=zzzz",
            b"",
        );
        assert_eq!(r.status, 404);
    }

    // ---- #558: which registrations admission counts ----------------------------------------------
    //
    // The counting itself is tested in `admission.rs`. These are about WHAT gets counted: only a
    // registration that will reach the engine.

    const T0: i64 = 1_800_000_000;

    fn register_body(n: u32, threshold: u16, total: u16) -> Vec<u8> {
        format!(
            r#"{{"group_key":"{}","name":"v","threshold":{threshold},"total":{total}}}"#,
            point_key(n.into())
        )
        .into_bytes()
    }

    fn registering(
        l: &admission::Limits,
        st: &HelperState,
        client: &ClientAddress,
        body: &[u8],
    ) -> Option<admission::Refused> {
        new_vault_refusal(l, st, client, &Method::Post, "/api/vault", body, T0)
    }

    /// Registering a vault the coordinator already knows is what every device of a group does
    /// after the first one, and it runs nothing. It must never use up the allowance for new ones.
    #[test]
    fn a_vault_the_coordinator_already_knows_is_never_counted() {
        let (l, st) = (admission::Limits::new(), HelperState::new());
        let known = point_key(7);
        seed(&st, &known);
        let body = format!(r#"{{"group_key":"{known}","threshold":2,"total":3}}"#);
        for i in 0..200 {
            assert_eq!(
                registering(&l, &st, &CLIENT, body.as_bytes()),
                None,
                "registration {i} of a known vault"
            );
        }
        for n in 0..admission::NEW_VAULTS_MAX as u32 {
            assert_eq!(
                registering(&l, &st, &CLIENT, &register_body(1000 + n, 2, 2)),
                None,
                "and the allowance for new vaults is untouched"
            );
        }
    }

    /// A body the handler refuses never reaches the engine, so it costs nothing worth counting.
    /// Counting it would let anyone behind the same address spend a group's allowance with
    /// garbage. The first version parsed the key alone and counted every one of these.
    #[test]
    fn a_registration_the_handler_will_refuse_is_not_counted() {
        let (l, st) = (admission::Limits::new(), HelperState::new());
        let refused_by_the_handler: Vec<Vec<u8>> = vec![
            b"not json".to_vec(),
            br#"{"group_key":"short"}"#.to_vec(),
            br#"{"name":"no key at all"}"#.to_vec(),
            register_body(1, 3, 2), // threshold above total
            register_body(2, 0, 3), // a quorum of zero
            register_body(3, 2, 0), // a total of zero
            register_body(6, 1, 3), // a quorum of one (#589)
            br#"{"group_key":"0000000000000000000000000000000000000000000000000000000000000000","threshold":2,"total":3}"#.to_vec(), // the identity (#590)
            br#"{"group_key":"ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff","threshold":2,"total":3}"#.to_vec(), // not a vault key (#590)
            format!(r#"{{"group_key":"{}","name":7}}"#, point_key(4)).into_bytes(),
            format!(r#"{{"group_key":"{}","threshold":70000}}"#, point_key(5)).into_bytes(),
        ];
        for body in &refused_by_the_handler {
            // The premise, checked rather than assumed: the handler does refuse each of these.
            let answer = handle(&st, &cfg(), &Method::Post, "/api/vault", body);
            assert_eq!(
                answer.status,
                400,
                "the handler must refuse {:?}",
                String::from_utf8_lossy(body)
            );
            for _ in 0..10 {
                assert_eq!(registering(&l, &st, &CLIENT, body), None);
            }
        }
        for n in 0..admission::NEW_VAULTS_MAX as u32 {
            assert_eq!(
                registering(&l, &st, &CLIENT, &register_body(100 + n, 2, 2)),
                None,
                "the whole allowance is still there"
            );
        }
        assert_eq!(
            registering(&l, &st, &CLIENT, &register_body(999, 2, 2)),
            Some(admission::Refused::TooManyNewVaults)
        );
    }

    /// Only a registration is counted as one. A vote or a read that happens to carry a group key
    /// is not.
    #[test]
    fn only_a_registration_counts_against_new_vaults() {
        let (l, st) = (admission::Limits::new(), HelperState::new());
        let body = register_body(1, 2, 2);
        for (method, path) in [
            (Method::Get, "/api/vault"),
            (Method::Post, "/api/vault/devicekey"),
            (Method::Post, "/api/vault/proposals"),
        ] {
            for _ in 0..20 {
                assert_eq!(
                    new_vault_refusal(&l, &st, &CLIENT, &method, path, &body, T0),
                    None
                );
            }
        }
    }

    // #576. A vault's lock is taken from what the request NAMES, and its handler acts on what it
    // READS. Those were two different readings of one request: the lock preferred the query
    // string, the POST handlers act on the body. So a request could hold one vault's lock and
    // write another vault's directory, which is the corruption the lock exists to prevent.

    /// Runs `body` through `serve` on another thread while THIS thread holds `vault`'s lock, and
    /// asserts that `touched` stays false for as long as the lock is held. Whatever the request
    /// does, it must not change a vault whose lock somebody else holds. Returns its status.
    fn serve_while_locked(
        st: &HelperState,
        c: &HelperConfig,
        vault: &str,
        path: &str,
        body: &str,
        touched: impl Fn() -> bool,
    ) -> u16 {
        let locks = concurrency::VaultLocks::new();
        let limits = admission::Limits::new();
        let held = locks.for_vault(vault);
        let guard = held.lock().expect("hold the vault's lock");
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::scope(|s| {
            let worker = s.spawn(|| {
                let r = serve(
                    st,
                    c,
                    &locks,
                    &limits,
                    &CLIENT,
                    T0,
                    &Method::Post,
                    path,
                    body.as_bytes(),
                    None,
                );
                let _ = tx.send(());
                r.status
            });
            // Long enough for the request to finish if nothing stops it; it either finishes
            // without touching the vault, or it is still waiting for the lock. Both are correct.
            let _ = rx.recv_timeout(Duration::from_secs(2));
            assert!(
                !touched(),
                "{path} changed {vault} while another request held its lock"
            );
            drop(guard);
            worker.join().expect("worker")
        })
    }

    #[test]
    fn a_vote_never_acts_on_a_vault_whose_lock_is_held() {
        let st = HelperState::new();
        seed(&st, "lockedv");
        let c = cfg();
        let dir = c.vaults_dir.clone();
        let _ = claim_members(&dir, "lockedv", &["alice".into(), "bob".into()]);

        for (path, body) in [
            // The body names the vault; the query names another one, which nothing else holds.
            (
                "/api/vault/proposals/p1/approve?vault=decoy",
                r#"{"vault":"lockedv","member":"bob"}"#,
            ),
            // A JSON array: the handler reads its fields by position, and nothing named `vault`
            // is there for the lock to read.
            ("/api/vault/proposals/p1/approve", r#"["lockedv","bob"]"#),
            // A field a JSON value refuses and the handler skips.
            (
                "/api/vault/proposals/p1/approve",
                r#"{"vault":"lockedv","member":"bob","pad":1e400}"#,
            ),
        ] {
            an_open_two_of_two_proposal(&dir, "lockedv");
            let status = serve_while_locked(&st, &c, "lockedv", path, body, || {
                !load_proposal(&dir, "lockedv", "p1", now_unix())
                    .expect("the proposal")
                    .approvals
                    .is_empty()
            });
            assert_eq!(status, 400, "{path} {body}");
        }
    }

    /// The same defect inside the body: a registration route acts on `group_key`, and the lock used
    /// to prefer `vault` when both were present.
    #[test]
    fn a_device_registration_never_acts_on_a_vault_whose_lock_is_held() {
        let st = HelperState::new();
        let gk = "ab".repeat(32);
        seed(&st, &gk);
        let c = cfg();
        let dir = c.vaults_dir.clone();
        let device = "cd".repeat(32);

        for body in [
            format!(r#"{{"group_key":"{gk}","vault":"decoy","device_pub":"{device}"}}"#),
            format!(r#"["{gk}","{device}"]"#),
        ] {
            let status = serve_while_locked(&st, &c, &gk, "/api/vault/devicekey", &body, || {
                !orchestrator::helper::load_device_records(&dir, &gk)
                    .unwrap()
                    .is_empty()
            });
            assert_eq!(status, 400, "{body}");
        }
    }

    /// The case in #576, as it was reproduced against the real binary: a member votes and renames
    /// themselves at the same instant, each request carrying a different query string, and then
    /// votes again under their new name. Serialised, that is one approval whichever request ran
    /// first. Interleaved, the vote saves under the old name after the rename has migrated every
    /// proposal, and the second vote makes it two: one person, a 2-of-2 quorum.
    ///
    /// Rounds of the shapes the app sends and of every shape that used to reach the vault without
    /// its lock, because the honest ones must keep working and the others must never land. It
    /// checks each request's status, so "serialised" cannot pass as "never ran", and asserts on the
    /// raw approvals, not on the state, so that counting members (#575) cannot hide the race.
    #[test]
    fn a_vote_and_a_rename_of_one_vault_never_interleave() {
        let st = HelperState::new();
        seed(&st, "race");
        let c = cfg();
        let dir = c.vaults_dir.clone();
        let locks = concurrency::VaultLocks::new();
        let limits = admission::Limits::new();
        // (vote query, vote body, rename query, rename body, honest). The honest shapes are the two
        // the app sends; each of the others reached the vault without its lock before #576.
        let vote = r#"{"vault":"race","member":"alice601"}"#;
        let rename = r#"{"vault":"race","old":"alice601","new":"alice602"}"#;
        let vote_pad = r#"{"vault":"race","member":"alice601","pad":1e400}"#;
        let rename_pad = r#"{"vault":"race","old":"alice601","new":"alice602","pad":1e400}"#;
        let shapes = [
            ("", vote, "", rename, true),
            ("?vault=race", vote, "?vault=race", rename, true),
            ("?vault=decoy-a", vote, "?vault=decoy-b", rename, false),
            (
                "",
                r#"["race","alice601"]"#,
                "",
                r#"["race","alice601","alice602"]"#,
                false,
            ),
            ("", vote_pad, "", rename_pad, false),
            (
                "?vault=decoy-a",
                vote_pad,
                "?vault=decoy-b",
                rename_pad,
                false,
            ),
        ];
        let post = |path: &str, body: &str| {
            serve(
                &st,
                &c,
                &locks,
                &limits,
                &CLIENT,
                T0,
                &Method::Post,
                path,
                body.as_bytes(),
                None,
            )
            .status
        };
        let mut interleaved = 0;
        for round in 0..300 {
            let (vote_q, vote_body, rename_q, rename_body, honest) = shapes[round % shapes.len()];
            orchestrator::helper::save_members(&dir, "race", &["alice601".into(), "bob".into()])
                .expect("reset the roster");
            an_open_two_of_two_proposal(&dir, "race");

            let start = std::sync::Barrier::new(2);
            let (voted, renamed) = std::thread::scope(|s| {
                let v = s.spawn(|| {
                    start.wait();
                    post(
                        &format!("/api/vault/proposals/p1/approve{vote_q}"),
                        vote_body,
                    )
                });
                let r = s.spawn(|| {
                    start.wait();
                    post(&format!("/api/vault/members/rename{rename_q}"), rename_body)
                });
                (v.join().expect("vote"), r.join().expect("rename"))
            });
            // Serialised and not merely refused: an honest rename runs, and the vote either runs
            // first or finds the name already gone. Every other shape is refused outright.
            if honest {
                assert_eq!(renamed, 200, "round {round}: the honest rename ran");
                assert!(
                    voted == 200 || voted == 403,
                    "round {round}: the honest vote ran, or found the old name gone: {voted}"
                );
            } else {
                assert_eq!((voted, renamed), (400, 400), "round {round}: {vote_body}");
            }

            // She votes again under whatever the roster now calls her seat.
            let her_name = load_members(&dir, "race")[0].clone();
            post(
                "/api/vault/proposals/p1/approve",
                &format!(r#"{{"vault":"race","member":"{her_name}"}}"#),
            );

            let p = load_proposal(&dir, "race", "p1", now_unix()).expect("the proposal");
            if p.approvals.len() != 1 {
                interleaved += 1;
                eprintln!("round {round} ({vote_body}): {:?}", p.approvals);
            }
        }
        assert_eq!(
            interleaved, 0,
            "a vote and a rename of one vault ran at the same time"
        );
    }

    /// Two seats vote on one proposal at the same instant, through `serve`: one approves, the other
    /// withdraws an approval it gave earlier. Every vote the coordinator answered 200 to has to be in
    /// the record afterwards. Without the vault's lock the two requests load the same file and the
    /// later save writes the earlier one's change away: the withdrawal is answered and not kept.
    /// Rounds are many because the unlocked failure is a race; each checks both statuses, so
    /// "serialised" cannot pass as "never ran".
    #[test]
    fn two_concurrent_votes_on_one_proposal_both_land() {
        let st = HelperState::new();
        seed(&st, "lostv");
        let c = cfg();
        let dir = c.vaults_dir.clone();
        let locks = concurrency::VaultLocks::new();
        let limits = admission::Limits::new();
        let _ = claim_members(&dir, "lostv", &["alice".into(), "bob".into()]);
        let post = |path: &str, member: &str| {
            let body = format!(r#"{{"vault":"lostv","member":"{member}"}}"#);
            serve(
                &st,
                &c,
                &locks,
                &limits,
                &CLIENT,
                T0,
                &Method::Post,
                path,
                body.as_bytes(),
                None,
            )
            .status
        };
        let mut both_ran = 0;
        for round in 0..100 {
            an_open_two_of_two_proposal(&dir, "lostv");
            assert_eq!(post("/api/vault/proposals/p1/approve", "bob"), 200);
            let start = std::sync::Barrier::new(2);
            let (a, b) = std::thread::scope(|s| {
                let a = s.spawn(|| {
                    start.wait();
                    post("/api/vault/proposals/p1/approve", "alice")
                });
                let b = s.spawn(|| {
                    start.wait();
                    post("/api/vault/proposals/p1/refuse", "bob")
                });
                (a.join().expect("alice"), b.join().expect("bob"))
            });
            let p = load_proposal(&dir, "lostv", "p1", now_unix()).expect("the proposal");
            if a == 200 {
                assert!(
                    p.approvals.iter().any(|m| m == "alice"),
                    "round {round}: alice was answered 200 and is not recorded: {:?}",
                    p.approvals
                );
            }
            if b == 200 {
                assert!(
                    p.refusals.iter().any(|m| m == "bob")
                        && !p.approvals.iter().any(|m| m == "bob"),
                    "round {round}: bob's withdrawal was answered 200 and is not kept: {:?} / {:?}",
                    p.approvals,
                    p.refusals
                );
                assert_ne!(
                    p.state, "ready",
                    "round {round}: a withdrawn approval still counts"
                );
            }
            if a == 200 && b == 200 {
                both_ran += 1;
            }
        }
        eprintln!("rounds where both votes were applied: {both_ran}");
    }

    /// A request refused for naming two vaults is refused BEFORE admission, so a registration
    /// refused that way is not counted against its sender's allowance for new vaults: admission
    /// counts only what will reach the engine (#558).
    #[test]
    fn a_registration_refused_for_naming_two_vaults_costs_no_allowance() {
        let st = HelperState::new();
        let c = cfg();
        let locks = concurrency::VaultLocks::new();
        let limits = admission::Limits::new();
        for n in 0..20u32 {
            let body = format!(
                r#"{{"group_key":"{}","vault":"decoy","name":"v","threshold":2,"total":2}}"#,
                point_key(u64::from(n) + 1)
            );
            let r = serve(
                &st,
                &c,
                &locks,
                &limits,
                &CLIENT,
                T0,
                &Method::Post,
                "/api/vault",
                body.as_bytes(),
                None,
            );
            assert_eq!(r.status, 400, "{}", r.body);
        }
        assert_eq!(
            registering(&limits, &st, &CLIENT, &register_body(999, 2, 2)),
            None,
            "the allowance is untouched"
        );
    }

    // #575. An approval is a NAME, and the count trusted strings: `vote` removed duplicates by exact
    // string and `recompute` counted the list. While a vault still took unsigned writes, anyone
    // holding its id could create a proposal under another spelling of a member's name, or under a
    // name on no roster at all, and the proposer is recorded as approving. Once the vault required
    // signatures, that member's signed vote was recorded under the roster's spelling - a second
    // string - and a 2-of-2 proposal read as approved by both.
    #[test]
    fn an_approval_planted_while_the_vault_was_open_does_not_count_once_it_is_signed() {
        use konclave_seal::WriteAction;
        // A name on no seat is refused at creation now (#575), so the plants are
        // spellings of a member's name.
        for planted in ["alice ", "alice\u{00a0}"] {
            let st = HelperState::new();
            seed(&st, "planted");
            let mut two_of_two = st.get("planted").expect("seeded");
            two_of_two.total = 2;
            st.insert(two_of_two);
            let c = cfg();
            let dir = &c.vaults_dir;
            let _ = claim_members(dir, "planted", &["alice".into(), "bob".into()]);

            // 1. The vault is open: no device has registered a write key, so an unsigned proposal
            //    under any name is accepted, and its proposer is recorded as approving.
            let created = handle(
                &st,
                &c,
                &Method::Post,
                "/api/vault/proposals",
                format!(
                    r#"{{"vault":"planted","proposer":"{planted}","to":"{TESTNET_ORCHARD_UA}","amount_zat":1000}}"#
                )
                .as_bytes(),
            );
            assert_eq!(created.status, 200, "{planted:?}: {}", created.body);
            let id = serde_json::from_str::<serde_json::Value>(&created.body).expect("json")["id"]
                .as_str()
                .expect("an id")
                .to_string();

            // 2. A device registers its write key: from now on the vault requires signatures.
            let sk = alice_registers_seat_one(dir, "planted");

            // 3. Alice votes, signed, for her own seat.
            let env = signed_as_seat_one(&sk, "planted", WriteAction::Approve, &id, "n1");
            let voted = handle(
                &st,
                &c,
                &Method::Post,
                &format!("/api/vault/proposals/{id}/approve"),
                format!(r#"{{"vault":"planted","member":"alice",{env}}}"#).as_bytes(),
            );
            assert_eq!(voted.status, 200, "{planted:?}: {}", voted.body);
            // The state the vote answers with is the one the screen shows: counted the same way.
            let answered: serde_json::Value = serde_json::from_str(&voted.body).expect("json");
            assert_eq!(answered["state"], "pending", "{planted:?}: {}", voted.body);

            let p = load_proposal(dir, "planted", &id, now_unix()).expect("the proposal");
            assert_eq!(
                p.state, "pending",
                "{planted:?} and alice are one approval at most: {:?}",
                p.approvals
            );
            // Her own vote replaced the spelling of her name, entry for entry.
            assert_eq!(p.approvals, vec!["alice".to_string()], "{planted:?}");

            // The send gate reads the same count, so the planted approval cannot open a ceremony.
            let env = signed_as_seat_one(&sk, "planted", WriteAction::Send, &id, "n2");
            let send = handle(
                &st,
                &c,
                &Method::Post,
                &format!("/api/vault/proposals/{id}/send"),
                format!(
                    r#"{{"vault":"planted","relay_base":"https://relay.test","room":"r","dry_run":false,{env}}}"#
                )
                .as_bytes(),
            );
            assert_eq!(send.status, 409, "{planted:?}: {}", send.body);
        }
    }

    // #575, the case still open after #631: an approval recorded UNSIGNED while the vault was open,
    // under a member's EXACT roster spelling, went on counting as that member's once the vault
    // required signatures. Here "bob" is planted by anyone holding the id; alice then signs. On a
    // 2-of-2 that read as approved by both. Votes now record their seat and whether they were
    // proven, and an unsigned one stops counting once signatures are required.
    #[test]
    fn an_unsigned_approval_under_a_members_exact_name_stops_counting_once_the_vault_requires_signatures(
    ) {
        use konclave_seal::WriteAction;
        let st = HelperState::new();
        seed(&st, "exact");
        let mut two_of_two = st.get("exact").expect("seeded");
        two_of_two.total = 2;
        let c = cfg();
        let dir = &c.vaults_dir;
        // On disk, as a registration is in production: the count reads the vault's gate from it.
        orchestrator::helper::save_registration(dir, &two_of_two).expect("saved");
        st.insert(two_of_two);
        let _ = claim_members(dir, "exact", &["alice".into(), "bob".into()]);
        let created = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/proposals",
            format!(r#"{{"vault":"exact","proposer":"bob","to":"{TESTNET_ORCHARD_UA}","amount_zat":1000}}"#).as_bytes(),
        );
        assert_eq!(created.status, 200, "{}", created.body);
        let id = serde_json::from_str::<serde_json::Value>(&created.body).expect("json")["id"]
            .as_str()
            .expect("an id")
            .to_string();
        let sk = alice_registers_seat_one(dir, "exact");
        let env = signed_as_seat_one(&sk, "exact", WriteAction::Approve, &id, "n1");
        let voted = handle(
            &st,
            &c,
            &Method::Post,
            &format!("/api/vault/proposals/{id}/approve"),
            format!(r#"{{"vault":"exact","member":"alice",{env}}}"#).as_bytes(),
        );
        assert_eq!(voted.status, 200, "{}", voted.body);
        let answered: serde_json::Value = serde_json::from_str(&voted.body).expect("json");
        assert_eq!(answered["state"], "pending", "{}", voted.body);
        assert_eq!(answered["approvals_counted"], 1, "{}", voted.body);
        // Each seat's stance comes with the answer: bob's approval is shown, and does not count.
        let rows = answered["stances"].as_array().expect("stances");
        assert_eq!(rows[0]["seat"], 1);
        assert_eq!(rows[0]["counted"], true);
        assert_eq!(rows[1]["seat"], 2);
        assert_eq!(rows[1]["stance"], "approved");
        assert_eq!(rows[1]["counted"], false);
        let p = load_proposal(dir, "exact", &id, now_unix()).expect("the proposal");
        assert_eq!(p.state, "pending");
        // On disk the names stay whole, so an older binary reads the record as before.
        assert_eq!(p.approvals, vec!["bob".to_string(), "alice".to_string()]);
    }

    /// A device holding `seat`, registered, and the signed-write fields of a body signed as it.
    fn seat_device(
        dir: &std::path::Path,
        vault: &str,
        seat: u16,
        tag: &str,
    ) -> ed25519_dalek::SigningKey {
        let sk = ed25519_dalek::SigningKey::from_bytes(&konclave_seal::write_key_seed_from_share(
            format!("key package of seat {seat}").as_bytes(),
        ));
        let pubhex: String = sk
            .verifying_key()
            .as_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        orchestrator::helper::upsert_device(dir, vault, tag, Some((seat, &pubhex))).unwrap();
        sk
    }
    fn signed_as(
        sk: &ed25519_dalek::SigningKey,
        vault: &str,
        seat: u16,
        action: konclave_seal::WriteAction,
        target: &str,
        nonce: &str,
    ) -> String {
        use ed25519_dalek::Signer;
        let ts = now_ms();
        let msg = konclave_seal::write_message(vault, action, target, seat, ts, nonce);
        let sig: String = sk
            .sign(&msg)
            .to_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        format!(r#""seat":{seat},"ts":{ts},"nonce":"{nonce}","sig":"{sig}""#)
    }

    // #575 acceptance: two seats that share a name are two members. By name they counted as one: a
    // vote replaced its member's earlier entry, so the second "bob" replaced the first.
    #[test]
    fn two_seats_sharing_a_name_count_as_two() {
        use konclave_seal::WriteAction;
        let st = HelperState::new();
        seed(&st, "twins");
        let mut two_of_two = st.get("twins").expect("seeded");
        two_of_two.total = 2;
        let c = cfg();
        let dir = &c.vaults_dir;
        orchestrator::helper::save_registration(dir, &two_of_two).expect("saved");
        st.insert(two_of_two);
        let _ = claim_members(dir, "twins", &["bob".into(), "bob".into()]);
        let one = seat_device(dir, "twins", 1, "aa");
        let two = seat_device(dir, "twins", 2, "bb");
        let env = signed_as(&one, "twins", 1, WriteAction::Propose, "bob", "p1");
        let created = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault/proposals",
            format!(r#"{{"vault":"twins","proposer":"bob","to":"{TESTNET_ORCHARD_UA}","amount_zat":1000,{env}}}"#).as_bytes(),
        );
        assert_eq!(created.status, 200, "{}", created.body);
        let id = serde_json::from_str::<serde_json::Value>(&created.body).expect("json")["id"]
            .as_str()
            .expect("an id")
            .to_string();
        let env = signed_as(&two, "twins", 2, WriteAction::Approve, &id, "v2");
        let voted = handle(
            &st,
            &c,
            &Method::Post,
            &format!("/api/vault/proposals/{id}/approve"),
            format!(r#"{{"vault":"twins","member":"bob",{env}}}"#).as_bytes(),
        );
        assert_eq!(voted.status, 200, "{}", voted.body);
        let answered: serde_json::Value = serde_json::from_str(&voted.body).expect("json");
        assert_eq!(answered["approvals_counted"], 2, "{}", voted.body);
        assert_eq!(answered["state"], "ready", "{}", voted.body);
    }

    /// A payment or a payroll proposed under a name on no seat is refused (#575): an
    /// approval on no seat never counts, and a proposal under it would read as nobody's. Before, it
    /// was accepted and counted for nobody.
    #[test]
    fn a_new_proposal_is_counted_against_the_roster() {
        let st = HelperState::new();
        seed(&st, "oneoftwo");
        let mut quorum = st.get("oneoftwo").expect("seeded");
        (quorum.threshold, quorum.total) = (1, 2);
        st.insert(quorum);
        let c = cfg();
        let _ = claim_members(&c.vaults_dir, "oneoftwo", &["alice".into(), "bob".into()]);

        for (path, body) in [
            (
                "/api/vault/proposals",
                format!(
                    r#"{{"vault":"oneoftwo","proposer":"mallory","to":"{TESTNET_ORCHARD_UA}","amount_zat":1000}}"#
                ),
            ),
            (
                "/api/vault/payroll",
                format!(
                    r#"{{"vault":"oneoftwo","proposer":"mallory","lines":[{{"to":"{TESTNET_ORCHARD_UA}","amount_zat":1000}}]}}"#
                ),
            ),
        ] {
            let r = handle(&st, &c, &Method::Post, path, body.as_bytes());
            assert_eq!(r.status, 403, "{path}: {}", r.body);
        }
    }

    // #270. `relay_base` came from the request body and went to `curl` unchecked: the coordinator
    // would fetch any URL from its own network, and on a vault where not every seat had registered
    // a device key the signing request - who the vault pays and how much - went out in clear text
    // to whatever address the request named.

    /// A 2-of-3 proposal on `vault` that already has its quorum, so a send reaches every gate.
    fn a_ready_proposal(dir: &std::path::Path, vault: &str) {
        a_ready_proposal_with(dir, vault, vec![]);
    }

    /// A proposal that is READY under the count of #575 on a vault that requires signed actions: the
    /// approvals of seats 1 and 2 carry the proof the count reads. `a_ready_proposal` records names
    /// only, which stop counting once a write key is registered, so the proposal reloads as pending
    /// and a test of the send never reaches what it claims to test.
    fn a_ready_signed_proposal(dir: &std::path::Path, vault: &str) {
        let vote = |seat: u16, name: &str| orchestrator::write_auth::Vote {
            seat,
            name: name.into(),
            approve: true,
            proof: Some(orchestrator::write_auth::VoteProof {
                action: "approve".into(),
                target: "p1".into(),
                ts: 1,
                nonce: format!("n{seat}"),
                sig: "00".into(),
            }),
            carried: false,
        };
        a_ready_proposal_with(dir, vault, vec![vote(1, "alice"), vote(2, "bob")]);
    }

    fn a_ready_proposal_with(
        dir: &std::path::Path,
        vault: &str,
        votes: Vec<orchestrator::write_auth::Vote>,
    ) {
        let now = now_unix();
        let p = HelperProposal {
            id: "p1".into(),
            vault_id: vault.into(),
            kind: "payment".into(),
            to: TESTNET_ORCHARD_UA.into(),
            amount_zat: 1000,
            memo: None,
            title: None,
            lines: vec![],
            proposer: "alice".into(),
            state: "ready".into(),
            approvals: vec!["alice".into(), "bob".into()],
            refusals: vec![],
            votes,
            threshold: 2,
            total: 3,
            created_at_unix: now,
            expiry_unix: now + 86_400,
            txid: None,
        };
        orchestrator::helper::save_proposal(dir, &p).unwrap();
    }

    fn send_to(st: &HelperState, c: &HelperConfig, relay: &str, room: &str) -> Resp {
        let body =
            json!({ "vault": "relayv", "relay_base": relay, "room": room, "dry_run": false })
                .to_string();
        handle(
            st,
            c,
            &Method::Post,
            "/api/vault/proposals/p1/send",
            body.as_bytes(),
        )
    }

    #[test]
    fn a_send_is_published_only_to_the_configured_relay() {
        let st = HelperState::new();
        seed(&st, "relayv");
        let c = cfg();
        a_ready_proposal(&c.vaults_dir, "relayv");

        for relay in [
            "https://evil.example",
            "http://relay.test",
            "-K/etc/passwd",
            "--config=/etc/passwd",
            "https://relay.test@evil.example",
            "https://relay.test.evil.example",
            "https://relay.test:8443",
            "https://relay.test/../evil",
            "HTTPS://RELAY.TEST",
            " https://relay.test",
            "",
        ] {
            let r = send_to(&st, &c, relay, "ROOM2345");
            assert_eq!(r.status, 400, "{relay:?}: {}", r.body);
            assert!(
                r.body.contains("only talks to its own relay"),
                "{relay:?}: {}",
                r.body
            );
        }

        // The room is part of the URL the coordinator calls: the app sends a short code or 32 hex
        // characters, and nothing else may shape the path or the query.
        let long = "A".repeat(65);
        for room in [
            "",
            "a/b",
            "x?since=99",
            "..",
            "r%2F",
            "sala\u{e9}",
            long.as_str(),
        ] {
            let r = send_to(&st, &c, TEST_RELAY, room);
            assert_eq!(r.status, 400, "{room:?}: {}", r.body);
            assert!(r.body.contains("room"), "{room:?}: {}", r.body);
        }

        // The configured relay, as the app sends it, passes this gate and goes on to the engine,
        // which the test coordinator does not have.
        for relay in [TEST_RELAY, "https://relay.test/"] {
            let r = send_to(&st, &c, relay, "0123456789abcdef0123456789abcdef");
            assert_ne!(r.status, 400, "{relay:?}: {}", r.body);
            assert!(!r.body.contains("relay"), "{relay:?}: {}", r.body);
        }
    }

    /// No compiled-in default: a coordinator with no relay configured refuses every send rather
    /// than guessing one, which could be the other environment's.
    #[test]
    fn a_coordinator_with_no_relay_configured_refuses_every_send() {
        let st = HelperState::new();
        seed(&st, "relayv");
        let mut c = cfg();
        c.relays.clear();
        a_ready_proposal(&c.vaults_dir, "relayv");

        let r = send_to(&st, &c, TEST_RELAY, "ROOM2345");
        assert_eq!(r.status, 503, "{}", r.body);
        assert!(r.body.contains("no relay configured"), "{}", r.body);
    }

    /// Every one of `vault`'s 3 seats has a device key registered, so a send seals its request to
    /// them and nothing has to be signed for it to be allowed.
    fn every_seat_has_a_device(dir: &std::path::Path, vault: &str) {
        for _ in 0..3 {
            let dk = konclave_seal::DeviceKey::generate();
            let pubhex: String = dk
                .public_bytes()
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect();
            orchestrator::helper::upsert_device(dir, vault, &pubhex, None).unwrap();
        }
    }

    /// A send body, optionally carrying a signed-write envelope (`fields` is what
    /// `signed_as_seat_one` returns).
    #[cfg(unix)]
    fn send_as(st: &HelperState, c: &HelperConfig, fields: Option<&str>) -> Resp {
        let mut body = json!({ "vault": "relayv", "relay_base": TEST_RELAY,
            "room": "0123456789abcdef0123456789abcdef", "dry_run": false });
        if let Some(fields) = fields {
            let extra: serde_json::Value = serde_json::from_str(&format!("{{{fields}}}")).unwrap();
            for (k, v) in extra.as_object().unwrap() {
                body[k] = v.clone();
            }
        }
        handle(
            st,
            c,
            &Method::Post,
            "/api/vault/proposals/p1/send",
            body.to_string().as_bytes(),
        )
    }

    // A signing request is sealed to the vault's devices once every seat has registered one and is
    // published unsealed until then. An unsealed request is published only for a send a seat signed.

    #[cfg(unix)]
    #[test]
    fn an_unsigned_send_from_an_incompletely_registered_vault_is_refused_before_anything_is_built()
    {
        let st = HelperState::new();
        seed(&st, "relayv"); // open: no write key, no device key
        let mut c = cfg();
        let (fake, log) = fake_devtool(&c.vaults_dir, None);
        c.devtool = fake;
        a_ready_proposal(&c.vaults_dir, "relayv");

        let r = send_as(&st, &c, None);
        assert_eq!(r.status, 409, "{}", r.body);
        assert!(r.body.contains(UNSEALED_SEND_TEXT), "{}", r.body);
        let ran = std::fs::read_to_string(&log).unwrap_or_default();
        assert!(
            !ran.contains("pczt"),
            "nothing is built or published: {ran}"
        );
    }

    /// The other side of the rule, so it cannot be met by refusing everything: a member who signs
    /// still sends from a vault whose other seats have not registered a device key yet.
    #[cfg(unix)]
    #[test]
    fn a_signed_send_from_an_incompletely_registered_vault_goes_on() {
        use konclave_seal::WriteAction;
        let st = HelperState::new();
        seed(&st, "relayv");
        let mut c = cfg();
        let (fake, _log) = fake_devtool(&c.vaults_dir, None);
        c.devtool = fake;
        a_ready_signed_proposal(&c.vaults_dir, "relayv");
        let sk = alice_registers_seat_one(&c.vaults_dir, "relayv"); // 1 of 3 seats

        let before =
            load_proposal(&c.vaults_dir, "relayv", "p1", now_unix()).expect("the proposal");
        assert_eq!(
            before.state, "ready",
            "precondition: the send must reach the seal rule"
        );
        let fields = signed_as_seat_one(&sk, "relayv", WriteAction::Send, "p1", "r1-signed");
        let r = send_as(&st, &c, Some(&fields));
        assert!(!r.body.contains("not ready"), "{}", r.body);
        assert!(!r.body.contains(UNSEALED_SEND_TEXT), "{}", r.body);
        assert_ne!(r.status, 401, "{}", r.body);
        // Past the refusal of a practice run too, or this test says nothing about the seal.
        assert_ne!(r.status, 400, "{}", r.body);
        assert!(!r.body.contains(NO_DRY_RUN_TEXT), "{}", r.body);
    }

    /// Protocol 3 has no unsealed way out, signed or not: an absent member cannot turn sealing off.
    #[cfg(unix)]
    #[test]
    fn a_protocol_3_send_short_of_keys_is_refused_through_the_route() {
        use konclave_seal::WriteAction;
        let st = HelperState::new();
        seed(&st, "relayv");
        let reg = VaultRegistration {
            cp: Some(3),
            ..st.get("relayv").unwrap()
        };
        let mut c = cfg();
        // On disk, as in production: the vote count reads the vault's protocol from it (#575).
        orchestrator::helper::save_registration(&c.vaults_dir, &reg).expect("saved");
        st.insert(reg);
        let (fake, log) = fake_devtool(&c.vaults_dir, None);
        c.devtool = fake;
        a_ready_proposal(&c.vaults_dir, "relayv");
        let sk = alice_registers_seat_one(&c.vaults_dir, "relayv"); // 1 key, below t
        let pinned = json!({ "v": 1, "state": "pinned", "read_key_sha256": "ab".repeat(32) });
        std::fs::write(
            c.vaults_dir.join("relayv").join("read-key.json"),
            pinned.to_string(),
        )
        .unwrap();

        let fields = signed_as_seat_one(&sk, "relayv", WriteAction::Send, "p1", "r1-cp3");
        let r = send_as(&st, &c, Some(&fields));
        assert_eq!(r.status, 409, "{}", r.body);
        assert!(r.body.contains(UNSEALED_SEND_TEXT), "{}", r.body);
        let ran = std::fs::read_to_string(&log).unwrap_or_default();
        assert!(
            !ran.contains("pczt"),
            "nothing is built or published: {ran}"
        );
    }

    /// A body that LOOKS signed proves nothing on a vault with no write key: the send is still
    /// unsigned, and is refused as one.
    #[cfg(unix)]
    #[test]
    fn a_signature_that_proves_nothing_does_not_count_as_signed() {
        let st = HelperState::new();
        seed(&st, "relayv");
        let mut c = cfg();
        let (fake, log) = fake_devtool(&c.vaults_dir, None);
        c.devtool = fake;
        a_ready_proposal(&c.vaults_dir, "relayv");

        let r = send_as(&st, &c, Some(r#""seat":1,"ts":1,"nonce":"zz","sig":"00""#));
        assert_eq!(r.status, 409, "{}", r.body);
        assert!(r.body.contains(UNSEALED_SEND_TEXT), "{}", r.body);
        assert!(!std::fs::read_to_string(&log)
            .unwrap_or_default()
            .contains("pczt"));
    }

    /// How long a send waits for the devices is the operator's to set.
    #[test]
    fn the_operator_sets_how_long_a_send_waits() {
        // The VALUES, not the constants they are compared with: comparing against the ceiling stays
        // green with the ceiling set to `u32::MAX` or to an hour.
        assert_eq!(
            send_polls_from(None),
            (300, None),
            "unset is the old default"
        );
        for (raw, polls) in [("300", 300), ("120", 120), (" 130 ", 130), ("600", 600)] {
            assert_eq!(send_polls_from(Some(raw)), (polls, None), "{raw:?}");
        }
        // Above the ceiling is the ceiling, however large the number, so one setting cannot undo the
        // number the changelog states.
        for raw in [
            "601",
            "4000000000",
            "4294967296",
            "99999999999",
            "99999999999999999999999999",
        ] {
            assert_eq!(
                send_polls_from(Some(raw)),
                (600, Some("above the ceiling, so the ceiling is used")),
                "{raw:?}"
            );
        }
        // Below the floor and zero are the default, whatever the operator meant by them.
        for raw in ["0", "1", "3", "60", "119"] {
            assert_eq!(
                send_polls_from(Some(raw)),
                (300, Some("below the floor, so the default is used")),
                "{raw:?}"
            );
        }
        // Anything that is not a whole number is the default, and says so in its own words.
        for raw in [
            "", " ", "abc", "-5", "+300", "1.5", "300 s", "1e3", "0x78", "\u{FFFD}",
        ] {
            assert_eq!(
                send_polls_from(Some(raw)),
                (300, Some("not a whole number, so the default is used")),
                "{raw:?}"
            );
        }
    }

    /// The environment reaches the wait: what the variable says is what the configuration holds, and
    /// the note comes with it when the value was not taken as given.
    #[test]
    fn the_environment_reaches_the_send_wait() {
        let with = |value: Option<&str>| {
            let value = value.map(str::to_string);
            config_with(&move |k| {
                (k == "KONCLAVE_SEND_MAX_POLLS")
                    .then(|| value.clone())
                    .flatten()
            })
            .unwrap()
        };
        assert_eq!(with(Some("240")).0.send_max_polls, 240);
        assert_eq!(with(Some("240")).1, None);
        assert_eq!(with(None).0.send_max_polls, 300);
        let (config, note) = with(Some("3"));
        assert_eq!(config.send_max_polls, 300);
        assert!(note.is_some(), "a value that was not taken says so");
        assert_eq!(with(Some("9999")).0.send_max_polls, 600);
    }

    /// `KONCLAVE_LIGHTWALLETD` is one server or a list, read once; the default and one value are one
    /// server and start no probe.
    #[test]
    fn the_environment_reaches_the_light_server_list() {
        let with = |value: Option<&str>| {
            let value = value.map(str::to_string);
            config_with(&move |k| {
                (k == "KONCLAVE_LIGHTWALLETD")
                    .then(|| value.clone())
                    .flatten()
            })
            .unwrap()
            .0
            .servers
        };
        assert_eq!(with(None).list(), ["zec.rocks:443"]);
        assert!(!with(None).is_list());
        assert_eq!(with(Some("a:443")).current(), "a:443");
        let list = with(Some("zec.rocks:443, eu.zec.rocks:443,zec.rocks:443"));
        assert_eq!(list.list(), ["zec.rocks:443", "eu.zec.rocks:443"]);
        assert!(list.is_list());
        assert_eq!(list.current(), "zec.rocks:443");
    }

    /// A light-client server that is not `host:port` stops the coordinator at boot, naming the entry.
    #[test]
    fn a_malformed_light_server_refuses_to_boot() {
        for bad in [
            "https://zec.rocks:443",
            "zec.rocks",
            "a:443,b c:443",
            "",
            "zec.rocks:443/x",
        ] {
            let v = bad.to_string();
            let r = config_with(&move |k| (k == "KONCLAVE_LIGHTWALLETD").then(|| v.clone()));
            let e = r.err().unwrap_or_else(|| panic!("{bad:?} booted"));
            assert!(
                e.contains("light-client server") || e.contains("KONCLAVE_LIGHTWALLETD"),
                "{e}"
            );
        }
    }

    /// The operator's fee switch, from the environment: absent and exactly 5000 are ON, exactly
    /// `per-vault` is OFF, and any other value refuses to boot (fail closed), with a message that names
    /// the variable.
    #[test]
    fn the_fee_switch_is_on_unless_per_vault_and_anything_else_refuses_to_boot() {
        use orchestrator::fee::FeeSwitch;
        let with = |value: Option<&str>| {
            let value = value.map(str::to_string);
            config_with(&move |k| {
                (k == "KONCLAVE_FEE_MARGINAL_MAX")
                    .then(|| value.clone())
                    .flatten()
            })
        };
        assert_eq!(with(None).unwrap().0.fee_switch, FeeSwitch::On);
        assert_eq!(with(Some("5000")).unwrap().0.fee_switch, FeeSwitch::On);
        assert_eq!(
            with(Some("per-vault")).unwrap().0.fee_switch,
            FeeSwitch::Off
        );
        for bad in ["", "1000", "garbage", "5000 ", "\u{FFFD}", "Per-Vault"] {
            let why = with(Some(bad))
                .err()
                .unwrap_or_else(|| panic!("{bad:?} booted"));
            assert!(why.contains("KONCLAVE_FEE_MARGINAL_MAX"), "{why}");
        }
    }

    /// The boot refusal and the boot line are wired into the binary's own startup, not only defined.
    #[test]
    fn startup_logs_the_switch_and_exits_when_it_cannot_be_read() {
        let src = include_str!("main.rs");
        let start = src.find("fn config_from_env()").unwrap();
        let body = &src[start..start + 1800];
        assert!(body.contains("process::exit(2)"));
        assert!(body.contains("fee_switch.boot_line()"));
        assert!(body.contains("FEE_SWITCH_VAR"));
    }

    /// A request cannot choose how long its send waits: the value the send is built with comes from
    /// the coordinator's configuration, and the request type has no field for it.
    #[test]
    fn a_request_cannot_choose_how_long_a_send_waits() {
        // The needles are built in two pieces, so that this test's own text is not what satisfies or
        // trips them.
        let src = include_str!("main.rs");
        let from_config = concat!("max_polls: cfg.send_", "max_polls,");
        assert!(
            src.contains(from_config),
            "the send must wait as long as the operator's setting says"
        );
        for from_request in [concat!("req.max", "_polls"), concat!("psend_max", "_polls")] {
            assert!(
                !src.contains(from_request),
                "the request must not name its own wait: {from_request}"
            );
        }
    }

    /// And the sealed case needs no signature, as before: nothing is published unsealed.
    #[cfg(unix)]
    #[test]
    fn an_unsigned_send_on_a_fully_registered_vault_is_not_held_back() {
        let st = HelperState::new();
        seed(&st, "relayv");
        let mut c = cfg();
        let (fake, _log) = fake_devtool(&c.vaults_dir, None);
        c.devtool = fake;
        a_ready_proposal(&c.vaults_dir, "relayv");
        every_seat_has_a_device(&c.vaults_dir, "relayv");

        let r = send_as(&st, &c, None);
        assert!(!r.body.contains(UNSEALED_SEND_TEXT), "{}", r.body);
        assert_ne!(r.status, 400, "{}", r.body);
        assert!(!r.body.contains(NO_DRY_RUN_TEXT), "{}", r.body);
    }

    /// #288/#508: once a seat has registered a write key, a send with NO signature is refused by the
    /// write gate, before the engine runs and without touching the proposal. A vault id alone must
    /// not fire the broadcast of an approved payment.
    #[cfg(unix)]
    #[test]
    fn an_unsigned_send_on_a_vault_with_a_write_key_is_refused_before_the_engine() {
        let st = HelperState::new();
        seed(&st, "relayv");
        let mut c = cfg();
        let (fake, log) = fake_devtool(&c.vaults_dir, None);
        c.devtool = fake;
        a_ready_signed_proposal(&c.vaults_dir, "relayv");
        // Every seat has a usable device key and seat 1's carries Alice's write key, so the request
        // would go out sealed: the write gate is the only thing between a vault id and the engine.
        // With one device registered, the unsealed-send refusal would stop it anyway and this test
        // would not show the gate is there.
        let sk = ed25519_dalek::SigningKey::from_bytes(&konclave_seal::write_key_seed_from_share(
            b"alice's key package",
        ));
        let write_pub: String = sk
            .verifying_key()
            .as_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        for seat in 1..=3u16 {
            let dk = konclave_seal::DeviceKey::generate();
            let dev: String = dk
                .public_bytes()
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect();
            let write = (seat == 1).then_some((1u16, write_pub.as_str()));
            orchestrator::helper::upsert_device(&c.vaults_dir, "relayv", &dev, write).unwrap();
        }

        let before =
            load_proposal(&c.vaults_dir, "relayv", "p1", now_unix()).expect("the proposal");
        assert_eq!(
            before.state, "ready",
            "precondition: the gate must be the only defence"
        );
        let r = send_as(&st, &c, None);
        assert_eq!(r.status, 401, "{}", r.body);
        assert!(
            r.body.contains("this vault requires a signed send"),
            "{}",
            r.body
        );
        let ran = std::fs::read_to_string(&log).unwrap_or_default();
        assert!(ran.is_empty(), "the engine was not touched: {ran}");
        let p = load_proposal(&c.vaults_dir, "relayv", "p1", now_unix()).expect("the proposal");
        assert_eq!(p.state, "ready", "the proposal is left as it was");
        assert_eq!(p.txid, None);
    }

    /// A key file that is there and is not a key refuses, as an unreadable device registry does. Read
    /// as "no key" it would open the vault's reads, its device registration and the replacement of
    /// the key itself to anyone holding only the id. Every route that reads the key is asked, with
    /// the right token, no token and an empty one.
    #[cfg(unix)]
    #[test]
    fn a_read_key_that_cannot_be_read_refuses_instead_of_opening() {
        let v = "6".repeat(64);
        let mine = "ab".repeat(32);
        type Break = fn(&std::path::Path);
        let states: [(&str, Break); 8] = [
            ("empty", |p| std::fs::write(p, b"").unwrap()),
            ("garbage", |p| std::fs::write(p, b"{ half").unwrap()),
            ("null", |p| std::fs::write(p, b"null").unwrap()),
            ("blank", |p| std::fs::write(p, b"\"\"").unwrap()),
            ("not text", |p| {
                std::fs::write(p, [0xffu8, 0xfe, 0x00]).unwrap()
            }),
            ("a directory", |p| {
                std::fs::remove_file(p).unwrap();
                std::fs::create_dir(p).unwrap();
            }),
            // A symlink that points at itself: opening it fails with an error that is not "not found".
            ("a symlink loop", |p| {
                std::fs::remove_file(p).unwrap();
                std::os::unix::fs::symlink(p, p).unwrap();
            }),
            // No permission to read it (skipped below for a user that ignores file modes).
            ("mode 000", |p| {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o000)).unwrap();
            }),
        ];
        for (tag, brk) in states {
            let st = HelperState::new();
            seed(&st, &v);
            let c = cfg();
            set_read_key(&c.vaults_dir, &v, &mine).unwrap();
            let path = c.vaults_dir.join(&v).join("read-key.json");
            let routes = [
                "/api/vault/members",
                "/api/vault/ufvk",
                "/api/vault/proposals",
                "/api/vault/ledger",
                "/api/vault/ceremonies",
                "/api/vault/transactions",
            ];
            let ask = |route: &str, token: Option<&str>| {
                handle_with_token(
                    &st,
                    &c,
                    &Method::Get,
                    &format!("{route}?vault={v}"),
                    b"",
                    token,
                )
            };
            // Intact: the id alone is refused on every one of them.
            for route in routes {
                assert_eq!(ask(route, None).status, 401, "{tag}: intact, {route}");
            }
            assert_eq!(
                ask("/api/vault/members", Some(&mine)).status,
                200,
                "{tag}: intact"
            );
            assert_eq!(
                ask("/api/vault/ufvk", Some(&mine)).status,
                200,
                "{tag}: intact"
            );

            brk(&path);
            if tag == "mode 000" && std::fs::read(&path).is_ok() {
                eprintln!("a user that ignores file modes: skipped");
                continue;
            }
            for route in routes {
                for token in [None, Some(mine.as_str()), Some("")] {
                    let r = ask(route, token);
                    assert_eq!(r.status, 401, "{tag}: {route} with {token:?}: {}", r.body);
                }
            }
            let replace = json!({ "group_key": v, "read_key": "cd".repeat(32) }).to_string();
            let r = handle(
                &st,
                &c,
                &Method::Post,
                "/api/vault/readkey",
                replace.as_bytes(),
            );
            assert_eq!(r.status, 503, "{tag}: {}", r.body);
            let roster = json!({ "vault": v, "names": ["alice", "bob"] }).to_string();
            let r = handle(
                &st,
                &c,
                &Method::Post,
                "/api/vault/members",
                roster.as_bytes(),
            );
            assert_eq!(r.status, 401, "{tag}: roster: {}", r.body);
            let device = json!({ "group_key": v, "device_pub": "ab".repeat(32) }).to_string();
            let r = handle(
                &st,
                &c,
                &Method::Post,
                "/api/vault/devicekey",
                device.as_bytes(),
            );
            assert_eq!(r.status, 503, "{tag}: devicekey: {}", r.body);
            assert!(
                matches!(
                    orchestrator::helper::read_key_state(&c.vaults_dir, &legacy_reg(&v)),
                    orchestrator::helper::ReadKey::Unreadable
                ),
                "{tag}: still unreadable, nothing replaced it"
            );
        }
    }

    /// The boot log names the vaults whose key file is there and is not a key, by prefix, and only
    /// those: a vault with no file, and one with a good key, are not on it.
    #[test]
    fn the_boot_lists_the_vaults_whose_read_key_cannot_be_read() {
        let c = cfg();
        for (name, content) in [
            ("aaaaaaaa1111", Some(&b"{ half"[..])),
            ("bbbbbbbb2222", Some(&b"\"cd\""[..])),
            ("cccccccc3333", None),
        ] {
            let dir = c.vaults_dir.join(name);
            std::fs::create_dir_all(&dir).unwrap();
            if let Some(bytes) = content {
                std::fs::write(dir.join("read-key.json"), bytes).unwrap();
            }
        }
        assert_eq!(
            unreadable_read_keys(&c.vaults_dir),
            vec!["aaaaaaaa".to_string()]
        );
    }

    /// The 8-character prefix of a vault id is cut by `short_id` alone: this counts the slice, in the
    /// three files that log. (It does not see a log line that prints a whole id without slicing.) The
    /// needle is built in two pieces so this test's own text does not satisfy it.
    #[test]
    fn the_vault_prefix_has_one_implementation() {
        let cut = concat!(".get(", "..8)");
        assert_eq!(
            include_str!("main.rs").matches(cut).count(),
            0,
            "helper-server"
        );
        assert_eq!(
            include_str!("../../orchestrator/src/send_record.rs")
                .matches(cut)
                .count(),
            0,
            "send_record"
        );
        assert_eq!(
            include_str!("../../orchestrator/src/helper.rs")
                .matches(cut)
                .count(),
            1,
            "helper.rs: only `short_id` itself"
        );
    }

    // ---- S3: a send holds its vault for the whole ceremony; a read must not wait behind it --------
    //
    // On 2026-10-12 a send held the vault's lock for 228 s and 48 reads of that vault queued behind it,
    // each on a worker of the pool. The reads below must answer while a send holds the vault.

    /// Runs one GET through `serve` while "a send" holds `vault`: its write lock, its wallet lock and
    /// its marker. Returns the answer, or `None` if it had not answered after `within`.
    fn get_while_a_send_holds(
        st: &HelperState,
        c: &HelperConfig,
        vault: &str,
        path: &str,
        token: Option<&str>,
        within: Duration,
    ) -> Option<(u16, String)> {
        let locks = concurrency::VaultLocks::new();
        let limits = admission::Limits::new();
        let write = locks.for_vault(vault);
        let wallet = locks.wallet_for_vault(vault);
        let write_guard = write.lock().expect("the send holds the write lock");
        let wallet_guard = wallet.lock().expect("the send holds the wallet lock");
        let _mark = locks.mark_sending(vault, "p1");
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::scope(|scope| {
            let worker = scope.spawn(|| {
                let r = serve(
                    st,
                    c,
                    &locks,
                    &limits,
                    &CLIENT,
                    T0,
                    &Method::Get,
                    path,
                    b"",
                    token,
                );
                let _ = tx.send((r.status, r.body));
            });
            let got = rx.recv_timeout(within).ok();
            drop(write_guard);
            drop(wallet_guard);
            worker.join().expect("worker");
            got
        })
    }

    #[test]
    fn a_read_of_a_vault_does_not_wait_for_the_send_that_holds_it() {
        let st = HelperState::new();
        seed(&st, "heldv");
        let c = cfg();
        for route in [
            "/api/vault?vault=heldv",
            "/api/vault/members?vault=heldv",
            "/api/vault/ceremonies?vault=heldv",
            "/api/vault/proposals?vault=heldv",
            "/api/vault/ledger?vault=heldv",
            "/api/vault/ledger.csv?vault=heldv",
        ] {
            let got = get_while_a_send_holds(&st, &c, "heldv", route, None, Duration::from_secs(2));
            let (status, body) = got.unwrap_or_else(|| panic!("{route} waited for the send"));
            assert_eq!(status, 200, "{route}: {body}");
        }
    }

    #[test]
    fn the_viewing_key_read_does_not_wait_for_the_send_either() {
        let st = HelperState::new();
        seed(&st, "heldk");
        let c = cfg();
        let tok = "ab".repeat(32);
        set_read_key(&c.vaults_dir, "heldk", &tok).unwrap();
        let got = get_while_a_send_holds(
            &st,
            &c,
            "heldk",
            "/api/vault/ufvk?vault=heldk",
            Some(&tok),
            Duration::from_secs(2),
        );
        let (status, body) = got.expect("the viewing key read waited for the send");
        assert_eq!(status, 200, "{body}");
    }

    #[test]
    fn a_wallet_read_answers_busy_at_once_while_a_send_holds_the_wallet() {
        let st = HelperState::new();
        seed(&st, "heldw");
        let c = cfg();
        for route in [
            "/api/vault/balance?vault=heldw",
            "/api/vault/transactions?vault=heldw",
        ] {
            let got = get_while_a_send_holds(&st, &c, "heldw", route, None, Duration::from_secs(2));
            let (status, body) = got.unwrap_or_else(|| panic!("{route} waited for the send"));
            assert_eq!(status, 503, "{route}: {body}");
            assert!(body.contains("\"busy\":\"wallet\""), "{route}: {body}");
        }
    }

    /// Busy is an answer for a member, not for whoever holds only the id: the read gate comes first.
    #[test]
    fn a_wallet_read_without_the_read_key_is_refused_before_it_is_called_busy() {
        let st = HelperState::new();
        seed(&st, "heldg");
        let c = cfg();
        set_read_key(&c.vaults_dir, "heldg", &"ab".repeat(32)).unwrap();
        let got = get_while_a_send_holds(
            &st,
            &c,
            "heldg",
            "/api/vault/balance?vault=heldg",
            None,
            Duration::from_secs(2),
        );
        let (status, body) = got.expect("answered");
        assert_eq!(status, 401, "{body}");
        assert!(!body.contains("busy"), "{body}");
    }

    #[test]
    fn the_proposals_say_that_a_send_is_in_progress() {
        let st = HelperState::new();
        seed(&st, "heldm");
        let c = cfg();
        let (status, body) = get_while_a_send_holds(
            &st,
            &c,
            "heldm",
            "/api/vault/proposals?vault=heldm",
            None,
            Duration::from_secs(2),
        )
        .expect("answered");
        assert_eq!(status, 200, "{body}");
        let j: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(j["sending"]["proposal"], "p1", "{body}");
        assert!(j["sending"]["since_secs"].is_u64(), "{body}");

        // And nothing is claimed when no send is in progress.
        let r = handle(
            &st,
            &c,
            &Method::Get,
            "/api/vault/proposals?vault=heldm",
            b"",
        );
        let j: serde_json::Value = serde_json::from_str(&r.body).unwrap();
        assert!(j.get("sending").is_none(), "{}", r.body);
    }

    /// Which requests take which lock. Reads are free of the write lock; everything else, and every
    /// route this table has never heard of, keeps taking it.
    #[test]
    fn the_lock_class_of_each_route() {
        use LockClass::{Read, Write};
        for path in [
            "/api/health",
            "/api/health?vault=v",
            "/api/vault",
            "/api/vault?vault=v",
            "/api/vault/members",
            "/api/vault/ceremonies",
            "/api/vault/ufvk",
            "/api/vault/proposals",
            "/api/vault/ledger",
            "/api/vault/ledger.csv",
            "/api/vault/balance",
            "/api/vault/transactions",
        ] {
            assert_eq!(lock_class(&Method::Get, path), Read, "GET {path}");
        }
        for (method, path, wallet) in [
            (Method::Post, "/api/vault", false),
            (Method::Post, "/api/vault/members", false),
            (Method::Post, "/api/vault/members/rename", false),
            (Method::Post, "/api/vault/devicekey", false),
            (Method::Post, "/api/vault/readkey", false),
            (Method::Post, "/api/vault/proposals", true),
            (Method::Post, "/api/vault/payroll", true),
            (Method::Post, "/api/vault/proposals/p1/send", true),
            (Method::Post, "/api/vault/proposals/p1/approve", false),
            (Method::Post, "/api/vault/proposals/p1/refuse", false),
        ] {
            assert_eq!(
                lock_class(&method, path),
                Write { wallet },
                "{method:?} {path}"
            );
        }
        for (method, path) in [
            (Method::Get, "/api/vault/something-new"),
            (Method::Head, "/api/vault/proposals"),
            (Method::Put, "/api/vault/proposals"),
            (Method::Post, "/api/vault/something-new"),
            (Method::Post, "/api/vault/proposals/p1/nothing"),
            (Method::Post, "/api/vault/proposals/p1"),
            (Method::Post, "/api/health"),
            (Method::Post, "/api/vault/send"),
        ] {
            assert_eq!(
                lock_class(&method, path),
                LockClass::Unrouted,
                "{method:?} {path}"
            );
        }
    }

    /// The lock table now decides what is routed, so it is a second place the routes are named. Every
    /// arm of the router must be in it (read from the source, so a new arm cannot be missed), and every
    /// write it lists must be one the router answers.
    #[test]
    fn every_routed_path_is_in_the_lock_table() {
        let src = include_str!("main.rs");
        let start = src.find("\nfn handle_request(").expect("handle_request");
        let end = start + src[start..].find("\n}\n").expect("end of handle_request");
        let router = &src[start..end];
        let mut arms = 0;
        for (method, tag) in [
            (Method::Get, "(Method::Get, \""),
            (Method::Post, "(Method::Post, \""),
        ] {
            for piece in router.split(tag).skip(1) {
                let path = &piece[..piece.find('"').unwrap()];
                arms += 1;
                assert_ne!(
                    lock_class(&method, path),
                    LockClass::Unrouted,
                    "{method:?} {path} is routed but the lock table answers it 404"
                );
            }
        }
        assert!(arms >= 16, "the router scan found only {arms} arms");
        assert_ne!(
            lock_class(&Method::Get, "/api/vault/ufvk"),
            LockClass::Unrouted
        );

        let st = HelperState::new();
        seed(&st, "routedw");
        let c = cfg();
        let locks = concurrency::VaultLocks::new();
        for route in WRITE_ROUTES.iter().copied().chain([
            "/api/vault/proposals/p1/approve",
            "/api/vault/proposals/p1/refuse",
        ]) {
            let r = handle_request(
                &st,
                &c,
                &locks,
                &Method::Post,
                route,
                br#"{"vault":"routedw"}"#,
                None,
            );
            assert!(
                !(r.status == 404 && r.body.contains("\"not found\"")),
                "{route} is a listed write and the router does not route it: {} {}",
                r.status,
                r.body
            );
        }
    }

    /// The health probe takes no lock, even when it is made to name a vault that is busy: it is
    /// what the platform asks to decide whether to restart the service, and a restart during a send
    /// is a send lost.
    #[test]
    fn health_never_waits_even_when_it_names_a_busy_vault() {
        let st = HelperState::new();
        seed(&st, "healthv");
        let c = cfg();
        let locks = concurrency::VaultLocks::new();
        let limits = admission::Limits::new();
        let write = locks.for_vault("healthv");
        let wallet = locks.wallet_for_vault("healthv");
        let w = write.lock().unwrap();
        let l = wallet.lock().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let got = std::thread::scope(|scope| {
            scope.spawn(|| {
                let r = serve(
                    &st,
                    &c,
                    &locks,
                    &limits,
                    &CLIENT,
                    T0,
                    &Method::Get,
                    "/api/health?vault=healthv",
                    b"",
                    None,
                );
                let _ = tx.send(r.status);
            });
            let got = rx.recv_timeout(Duration::from_secs(2)).ok();
            drop(l);
            drop(w);
            got
        });
        assert_eq!(got, Some(200), "health waited behind a vault's lock");
    }

    /// Serve one request on another thread while the test holds `vault`'s write lock, and give back
    /// its answer if it comes within `within`. The lock is released after the wait either way, so a
    /// request that would have waited for it still ends and the scope joins.
    fn serve_while_vault_is_held(
        vault: &str,
        method: Method,
        path: &str,
        body: &str,
        within: Duration,
    ) -> Option<(u16, String)> {
        let locks = concurrency::VaultLocks::new();
        serve_while_held_in(&locks, vault, method, path, body, within)
    }

    /// As `serve_while_vault_is_held`, with `locks` the caller has already marked (a send going on,
    /// waiting places taken).
    fn serve_while_held_in(
        locks: &concurrency::VaultLocks,
        vault: &str,
        method: Method,
        path: &str,
        body: &str,
        within: Duration,
    ) -> Option<(u16, String)> {
        let st = HelperState::new();
        seed(&st, vault);
        let c = cfg();
        let limits = admission::Limits::new();
        let write = locks.for_vault(vault);
        let held = write.lock().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::scope(|scope| {
            scope.spawn(|| {
                let r = serve(
                    &st,
                    &c,
                    locks,
                    &limits,
                    &CLIENT,
                    T0,
                    &method,
                    path,
                    body.as_bytes(),
                    None,
                );
                let _ = tx.send((r.status, r.body));
            });
            let got = rx.recv_timeout(within).ok();
            drop(held);
            got
        })
    }

    /// A path no handler answers is a 404 before any lock: it must not wait behind a vault's send
    /// because its body names that vault.
    #[test]
    fn an_unrouted_request_naming_a_busy_vault_is_answered_at_once() {
        for (method, path, body) in [
            (Method::Post, "/api/vault/nowhere", r#"{"vault":"busyv"}"#),
            (Method::Get, "/api/vault/nowhere?vault=busyv", ""),
            (Method::Head, "/api/vault/proposals?vault=busyv", ""),
            (
                Method::Post,
                "/api/vault/proposals/p1/nothing",
                r#"{"vault":"busyv"}"#,
            ),
        ] {
            let got = serve_while_vault_is_held(
                "busyv",
                method.clone(),
                path,
                body,
                Duration::from_secs(1),
            );
            assert_eq!(
                got.as_ref().map(|g| g.0),
                Some(404),
                "{method:?} {path} waited for the vault's lock: {got:?}"
            );
        }
    }

    /// A write to a vault whose lock is held waits a moment, then answers the busy contract the
    /// screens retry on (`busy: vault`), instead of holding a worker for as long as the lock is held.
    #[test]
    fn a_write_to_a_held_vault_gives_up_with_the_busy_answer() {
        for path in [
            "/api/vault/proposals/p1/approve",
            "/api/vault/proposals/p1/send",
            "/api/vault/members/rename",
        ] {
            let started = std::time::Instant::now();
            let got = serve_while_vault_is_held(
                "busyw",
                Method::Post,
                path,
                r#"{"vault":"busyw","member":"m"}"#,
                Duration::from_secs(6),
            );
            let Some((status, body)) = got else {
                panic!("POST {path} was still waiting for the vault's lock after 6 s");
            };
            assert_eq!(status, 503, "POST {path}: {body}");
            let v: serde_json::Value = serde_json::from_str(&body).unwrap();
            assert_eq!(v["busy"], "vault", "POST {path}: {body}");
            assert!(
                started.elapsed() >= Duration::from_millis(1_500),
                "POST {path} gave up without waiting a moment"
            );
        }
    }

    /// A write to a vault that is sending a payment does not wait for it: the send holds the lock for
    /// as long as the quorum takes, and a worker parked behind it is one fewer for every vault.
    #[test]
    fn a_write_to_a_vault_that_is_sending_answers_busy_at_once() {
        let locks = concurrency::VaultLocks::new();
        let _sending = locks.mark_sending("sendw", "p0");
        let started = std::time::Instant::now();
        let got = serve_while_held_in(
            &locks,
            "sendw",
            Method::Post,
            "/api/vault/proposals/p1/approve",
            r#"{"vault":"sendw","member":"m"}"#,
            Duration::from_secs(6),
        );
        let (status, body) = got.expect("the write was still waiting after 6 s");
        assert_eq!(status, 503, "{body}");
        assert!(
            started.elapsed() < Duration::from_millis(1_000),
            "the write waited {:?} for a vault that is sending",
            started.elapsed()
        );
    }

    /// The writes waiting for one vault are few: once its waiting places are taken, the next is
    /// answered at once, so requests naming one vault cannot park every worker.
    #[test]
    fn a_write_finds_no_waiting_place_and_answers_busy_at_once() {
        let locks = concurrency::VaultLocks::new();
        let _a = locks.wait_slot("fullw").expect("a first place");
        let _b = locks.wait_slot("fullw").expect("a second place");
        let started = std::time::Instant::now();
        let got = serve_while_held_in(
            &locks,
            "fullw",
            Method::Post,
            "/api/vault/proposals/p1/approve",
            r#"{"vault":"fullw","member":"m"}"#,
            Duration::from_secs(6),
        );
        let (status, body) = got.expect("the write was still waiting after 6 s");
        assert_eq!(status, 503, "{body}");
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["busy"], "vault", "{body}");
        assert!(
            started.elapsed() < Duration::from_millis(1_000),
            "the write waited {:?} with no place to wait in",
            started.elapsed()
        );
    }

    /// The lock table is DERIVED from the gate's list, but the router is a third place a read is
    /// named. Every route the table calls a free read must be one the router actually answers (not
    /// the 404 of an unrouted path): a route renamed in the router and not in the lists would fall
    /// out of the gate and out of the lock table together, silently.
    #[test]
    fn every_free_read_is_a_route_the_router_answers() {
        let st = HelperState::new();
        seed(&st, "routed");
        let c = cfg();
        let locks = concurrency::VaultLocks::new();
        for route in GATED_READS.iter().chain(OPEN_READS) {
            assert_eq!(
                lock_class(&Method::Get, route),
                LockClass::Read,
                "{route} is listed as a read but the lock table does not say so"
            );
            let r = handle_request(
                &st,
                &c,
                &locks,
                &Method::Get,
                &format!("{route}?vault=routed"),
                b"",
                None,
            );
            assert!(
                !(r.status == 404 && r.body.contains("\"not found\"")),
                "{route} is in the read lists and the router does not route it: {} {}",
                r.status,
                r.body
            );
        }
        // And the other way: a GET the router does not answer is not a free read; it is a 404 before
        // any lock.
        assert_eq!(
            lock_class(&Method::Get, "/api/vault/nothing-routes-here"),
            LockClass::Unrouted
        );
    }

    /// A read no longer holds the vault, so its settle must not run behind a write that does: it
    /// skips (touching neither the wallet nor the record) and the next read, with the vault free,
    /// settles. A skipped settle must not stamp the window, or the next read would skip too.
    #[cfg(unix)]
    #[test]
    fn a_read_settles_only_when_no_write_holds_the_vault() {
        let st = HelperState::new();
        seed(&st, "relayv");
        let mut c = cfg();
        let txid = "11".repeat(32);
        let (fake, log) = fake_devtool(&c.vaults_dir, Some(&txid));
        c.devtool = fake;
        a_ready_proposal(&c.vaults_dir, "relayv");
        held_send(&c.vaults_dir, &txid);
        let locks = concurrency::VaultLocks::new();
        let limits = admission::Limits::new();
        let ask = || {
            serve(
                &st,
                &c,
                &locks,
                &limits,
                &CLIENT,
                T0,
                &Method::Get,
                "/api/vault/proposals?vault=relayv",
                b"",
                None,
            )
        };

        let write = locks.for_vault("relayv");
        let mut held = Some(write.lock().expect("a write holds the vault"));
        // On another thread, with a deadline: a read that waited for the write must FAIL this test,
        // not hang it.
        let (tx, rx) = std::sync::mpsc::channel();
        let answered = std::thread::scope(|scope| {
            let worker = scope.spawn(|| {
                let _ = tx.send(ask().status);
            });
            let got = rx.recv_timeout(Duration::from_secs(2)).ok();
            held.take(); // release, so a blocked worker can finish
            worker.join().expect("worker");
            got
        });
        assert_eq!(
            answered,
            Some(200),
            "the read waited for the write that holds the vault"
        );
        let during = std::fs::read_to_string(&log).unwrap_or_default();
        assert!(
            !during.contains("list-tx"),
            "settled behind a write: {during}"
        );
        let still = load_proposal(&c.vaults_dir, "relayv", "p1", now_unix()).unwrap();
        assert_eq!(still.state, "ready");
        assert!(held.is_none());

        let r = ask();
        assert_eq!(r.status, 200, "{}", r.body);
        let after = std::fs::read_to_string(&log).unwrap_or_default();
        assert!(after.contains("list-tx"), "the free vault settles: {after}");
        let settled = load_proposal(&c.vaults_dir, "relayv", "p1", now_unix()).unwrap();
        assert_eq!(settled.state, "sent");
    }

    /// The requests that run the engine on the wallet (a proposal, a payroll, a send) hold the
    /// wallet lock for the whole request, so a read of the balance finds it busy and a second engine
    /// process never opens the wallet beside theirs. Observed as behaviour: with the wallet lock
    /// held by someone else, a proposal waits for it; without, it answers at once.
    #[test]
    fn a_request_that_runs_the_engine_waits_for_the_wallet_lock() {
        let st = HelperState::new();
        seed(&st, "walletv");
        let c = cfg();
        let locks = concurrency::VaultLocks::new();
        let limits = admission::Limits::new();
        let body = br#"{"vault":"walletv"}"#;
        let wallet = locks.wallet_for_vault("walletv");
        let held = wallet.lock().expect("a read holds the wallet");
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::scope(|scope| {
            let worker = scope.spawn(|| {
                let r = serve(
                    &st,
                    &c,
                    &locks,
                    &limits,
                    &CLIENT,
                    T0,
                    &Method::Post,
                    "/api/vault/proposals",
                    body,
                    None,
                );
                let _ = tx.send(r.status);
            });
            // The request takes the vault's write lock and then waits for the wallet: wait until
            // the write lock is seen held, and only then say it has not answered.
            let write = locks.for_vault("walletv");
            let start = std::time::Instant::now();
            while concurrency::try_acquire(&write).is_some() {
                assert!(
                    start.elapsed() < Duration::from_secs(2),
                    "the request never took the vault's write lock"
                );
                std::thread::sleep(Duration::from_millis(5));
            }
            assert!(
                rx.try_recv().is_err(),
                "a proposal ran the engine's path while another holds the wallet"
            );
            drop(held);
            assert!(
                rx.recv_timeout(Duration::from_secs(5)).is_ok(),
                "and answers once the wallet is free"
            );
            worker.join().expect("worker");
        });
    }

    // ---- S3, after the audit ------------------------------------------------------------------

    /// A name nobody registered is not remembered: the lock maps used to grow with every vault name
    /// a caller made up, and a POST holds the name (up to the body's size) in two of them.
    #[test]
    fn a_name_nobody_registered_is_not_given_a_lock() {
        let st = HelperState::new();
        let c = cfg();
        let locks = concurrency::VaultLocks::new();
        let limits = admission::Limits::new();
        for i in 0..40 {
            let name = format!("{i}{}", "x".repeat(64 * 1024));
            let body = json!({ "vault": name }).to_string();
            for path in [
                "/api/vault/proposals",
                "/api/vault/payroll",
                "/api/vault/proposals/p1/send",
            ] {
                let r = serve(
                    &st,
                    &c,
                    &locks,
                    &limits,
                    &CLIENT,
                    T0,
                    &Method::Post,
                    path,
                    body.as_bytes(),
                    None,
                );
                assert!(r.status < 500, "{path}: {} {}", r.status, r.body);
            }
        }
        assert_eq!(locks.len(), 0, "write locks for names nobody registered");
        assert_eq!(
            locks.wallet_len(),
            0,
            "wallet locks for names nobody registered"
        );

        // The registration route is the one place a name that is not a vault yet gets a lock, and
        // only when the registration WILL reach the engine (the parser admission asks). A made-up
        // name, a well-formed key with a quorum that cannot be, and a body that is not JSON do not.
        for i in 0..40 {
            let hexish = format!("{i:0>63x}{}", "z".repeat(64 * 1024));
            let bodies = [
                json!({ "group_key": hexish }).to_string(),
                json!({ "group_key": point_key(i + 1), "threshold": 3, "total": 2 }).to_string(),
                json!({ "group_key": point_key(i + 1), "threshold": 1, "total": 0 }).to_string(),
                "not json".to_string(),
            ];
            for body in &bodies {
                let r = serve(
                    &st,
                    &c,
                    &locks,
                    &limits,
                    &client_at(9),
                    T0,
                    &Method::Post,
                    "/api/vault",
                    body.as_bytes(),
                    None,
                );
                assert!(r.status < 500, "{} {}", r.status, r.body);
            }
        }
        assert_eq!(
            locks.len(),
            0,
            "write locks for registrations that cannot register"
        );
        // A registration that can: it is serialised on the key it creates, and only on that.
        let r = serve(
            &st,
            &c,
            &locks,
            &limits,
            &client_at(10),
            T0,
            &Method::Post,
            "/api/vault",
            &register_body(7, 2, 3),
            None,
        );
        let _ = r;
        assert_eq!(
            locks.len(),
            1,
            "the one registration that reaches the engine"
        );
    }

    /// A reader waits a moment for another reader, because a sync takes seconds and two members
    /// polling the balance must both get a number. It does not wait behind a send.
    #[cfg(unix)]
    #[test]
    fn two_balance_reads_of_one_vault_both_get_a_number() {
        let st = HelperState::new();
        seed(&st, "slowv");
        let mut c = cfg();
        let script = c.vaults_dir.join("slow-devtool");
        let trail = c.vaults_dir.join("slow-devtool.trail");
        orchestrator::test_exec::write_script(
            &script,
            &format!(
                "#!/bin/sh\nif [ \"$4\" = balance ]; then echo start >> \"{trail}\"; sleep 0.6; echo end >> \"{trail}\"; echo '{{\"chain_tip_height\":3400100,\"orchard_spendable\":7,\"sapling_spendable\":0,\"total\":7,\"transparent_spendable\":0}}'; fi\n",
                trail = trail.display()
            ),
        );
        c.devtool = script;
        let locks = concurrency::VaultLocks::new();
        let limits = admission::Limits::new();
        let ask = || {
            serve(
                &st,
                &c,
                &locks,
                &limits,
                &CLIENT,
                T0,
                &Method::Get,
                "/api/vault/balance?vault=slowv",
                b"",
                None,
            )
            .status
        };
        let statuses: Vec<u16> = std::thread::scope(|scope| {
            let a = scope.spawn(ask);
            let b = scope.spawn(|| {
                std::thread::sleep(Duration::from_millis(150));
                ask()
            });
            vec![a.join().unwrap(), b.join().unwrap()]
        });
        assert_eq!(
            statuses,
            vec![200, 200],
            "the second reader was turned away"
        );
        // One engine process at a time on the wallet: the second reader ran after the first, not
        // beside it (a lock given back before the read would have both inside at once).
        let trail = std::fs::read_to_string(&trail).unwrap_or_default();
        assert_eq!(
            trail.lines().collect::<Vec<_>>(),
            ["start", "end", "start", "end"],
            "two engine processes on one wallet at once: {trail}"
        );
        // And the lock was given back: a third read is not turned away.
        assert_eq!(ask(), 200);
    }

    /// Busy only says "a payment" when one is in progress; for another reader or a short write it
    /// says it is busy for a moment. (The wait slots are taken so the answer is immediate.)
    #[test]
    fn the_busy_answer_names_a_payment_only_when_there_is_one() {
        let st = HelperState::new();
        seed(&st, "busyv");
        let c = cfg();
        let locks = concurrency::VaultLocks::new();
        let limits = admission::Limits::new();
        let wallet = locks.wallet_for_vault("busyv");
        let _held = wallet.lock().unwrap();
        let _a = locks.wait_slot("busyv").expect("a slot");
        let _b = locks.wait_slot("busyv").expect("a slot");
        assert!(
            locks.wait_slot("busyv").is_none(),
            "the third is turned away"
        );
        let ask = || {
            serve(
                &st,
                &c,
                &locks,
                &limits,
                &CLIENT,
                T0,
                &Method::Get,
                "/api/vault/balance?vault=busyv",
                b"",
                None,
            )
        };
        let asked = std::time::Instant::now();
        let r = ask();
        assert!(
            asked.elapsed() < Duration::from_millis(1500),
            "a reader without a slot waited {:?}",
            asked.elapsed()
        );
        assert_eq!(r.status, 503, "{}", r.body);
        assert!(!r.body.contains("payment"), "{}", r.body);
        let _mark = locks.mark_sending("busyv", "p1");
        let r = ask();
        assert_eq!(r.status, 503, "{}", r.body);
        assert!(r.body.contains("payment in progress"), "{}", r.body);
    }

    /// A reader that finds the wallet held by something other than a send waits a few seconds and
    /// then gives up: it must not hold a worker for as long as a send could. The bound itself is
    /// pinned here too, so a lengthened wait cannot pass for "a few seconds".
    #[test]
    fn a_reader_of_a_busy_wallet_gives_up_within_seconds() {
        let st = HelperState::new();
        seed(&st, "waitv");
        let c = cfg();
        let locks = concurrency::VaultLocks::new();
        let limits = admission::Limits::new();
        let wallet = locks.wallet_for_vault("waitv");
        let held = wallet.lock().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let (status, took) = std::thread::scope(|scope| {
            let worker = scope.spawn(|| {
                let started = std::time::Instant::now();
                let r = serve(
                    &st,
                    &c,
                    &locks,
                    &limits,
                    &CLIENT,
                    T0,
                    &Method::Get,
                    "/api/vault/balance?vault=waitv",
                    b"",
                    None,
                );
                let _ = tx.send((r.status, started.elapsed()));
            });
            // Literals, not `WALLET_WAIT`: a bound computed from the constant under test cannot
            // fail for a constant that grew.
            let got = rx.recv_timeout(Duration::from_secs(14)).ok();
            drop(held);
            worker.join().expect("worker");
            got
        })
        .expect("the reader gave up inside the bound");
        assert_eq!(status, 503);
        assert!(
            took >= Duration::from_secs(9),
            "it did not wait for the other holder: {took:?}"
        );
        assert!(
            took < Duration::from_secs(13),
            "a wallet read held a worker for {took:?}"
        );
    }

    /// The flow the slots exist for: with the wallet held by something that is not a send, twenty
    /// readers ask for the balance. Two may wait; every other one is turned away at once, so a flood
    /// cannot park the worker pool.
    #[cfg(unix)]
    #[test]
    fn a_flood_of_wallet_reads_parks_at_most_two_workers() {
        let st = HelperState::new();
        seed(&st, "floodv");
        let c = cfg();
        let locks = concurrency::VaultLocks::new();
        let limits = admission::Limits::new();
        let wallet = locks.wallet_for_vault("floodv");
        let held = wallet.lock().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let (answered_early, answered_late) = std::thread::scope(|scope| {
            let (st, c, locks, limits) = (&st, &c, &locks, &limits);
            for _ in 0..20 {
                let tx = tx.clone();
                scope.spawn(move || {
                    let r = serve(
                        st,
                        c,
                        locks,
                        limits,
                        &CLIENT,
                        T0,
                        &Method::Get,
                        "/api/vault/balance?vault=floodv",
                        b"",
                        None,
                    );
                    let _ = tx.send(r.status);
                });
            }
            drop(tx);
            std::thread::sleep(Duration::from_millis(700));
            let mut early = Vec::new();
            while let Ok(status) = rx.try_recv() {
                early.push(status);
            }
            drop(held);
            let late = rx.iter().count();
            (early, late)
        });
        assert_eq!(
            answered_early.len(),
            18,
            "all but two were turned away at once: {answered_early:?}"
        );
        assert!(
            answered_early.iter().all(|s| *s == 503),
            "{answered_early:?}"
        );
        assert_eq!(
            answered_late, 2,
            "the two that waited answered when it was free"
        );
    }

    /// A reader already waiting stops the moment a send starts: it would be minutes, not seconds.
    #[cfg(unix)]
    #[test]
    fn a_waiting_reader_gives_up_when_a_send_starts() {
        let st = HelperState::new();
        seed(&st, "turnv");
        let c = cfg();
        let locks = concurrency::VaultLocks::new();
        let limits = admission::Limits::new();
        let wallet = locks.wallet_for_vault("turnv");
        let held = wallet.lock().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let answer = std::thread::scope(|scope| {
            scope.spawn(|| {
                let r = serve(
                    &st,
                    &c,
                    &locks,
                    &limits,
                    &CLIENT,
                    T0,
                    &Method::Get,
                    "/api/vault/balance?vault=turnv",
                    b"",
                    None,
                );
                let _ = tx.send((r.status, r.body));
            });
            std::thread::sleep(Duration::from_millis(300));
            let _mark = locks.mark_sending("turnv", "p1");
            let got = rx.recv_timeout(Duration::from_secs(3)).ok();
            drop(held);
            got
        })
        .expect("the waiting reader kept waiting after a send started");
        assert_eq!(answer.0, 503, "{}", answer.1);
        assert!(answer.1.contains("payment in progress"), "{}", answer.1);
    }

    /// The half of the settle that tries the WALLET lock: with only the wallet held (a sync, a
    /// proposal's funding check), a read must not run the engine's `list-tx` beside it.
    #[cfg(unix)]
    #[test]
    fn a_read_does_not_settle_while_the_wallet_is_held() {
        let st = HelperState::new();
        seed(&st, "relayv");
        let mut c = cfg();
        let txid = "11".repeat(32);
        let (fake, log) = fake_devtool(&c.vaults_dir, Some(&txid));
        c.devtool = fake;
        a_ready_proposal(&c.vaults_dir, "relayv");
        held_send(&c.vaults_dir, &txid);
        let locks = concurrency::VaultLocks::new();
        let limits = admission::Limits::new();
        let wallet = locks.wallet_for_vault("relayv");
        let held = wallet.lock().unwrap();
        let ask = || {
            serve(
                &st,
                &c,
                &locks,
                &limits,
                &CLIENT,
                T0,
                &Method::Get,
                "/api/vault/proposals?vault=relayv",
                b"",
                None,
            )
        };
        // On another thread, with a deadline: a settle that WAITS for the wallet (holding the
        // vault's write lock meanwhile) must fail this test, not hang it.
        let (tx, rx) = std::sync::mpsc::channel();
        let r = std::thread::scope(|scope| {
            let worker = scope.spawn(|| {
                let _ = tx.send(ask());
            });
            let got = rx.recv_timeout(Duration::from_secs(2)).ok();
            drop(held);
            worker.join().expect("worker");
            got
        })
        .expect("a read waited for the wallet's holder");
        assert_eq!(r.status, 200, "{}", r.body);
        let during = std::fs::read_to_string(&log).unwrap_or_default();
        assert!(
            !during.contains("list-tx"),
            "ran the engine beside the wallet's holder: {during}"
        );
        let r = ask();
        assert_eq!(r.status, 200, "{}", r.body);
        assert!(std::fs::read_to_string(&log)
            .unwrap_or_default()
            .contains("list-tx"));
    }

    /// A devtool that reports `balance` after `pause` seconds: the funding gate is in it for that long.
    #[cfg(unix)]
    fn devtool_that_pauses(dir: &std::path::Path, balance: u64, pause: &str) -> PathBuf {
        let script = dir.join("pausing-devtool");
        orchestrator::test_exec::write_script(
            &script,
            &format!(
                "#!/bin/sh\nif [ \"$4\" = balance ]; then sleep {pause}; echo '{{\"chain_tip_height\":3400100,\"orchard_spendable\":{balance},\"sapling_spendable\":0,\"total\":{balance},\"transparent_spendable\":0}}'; fi\n"
            ),
        );
        script
    }

    /// A `konclave-signer` that takes `pause` seconds to build and then fails: a send that has passed
    /// every gate is in it for that long (the build is the signer's, for a payment as for a payroll).
    #[cfg(unix)]
    fn signer_that_pauses(dir: &std::path::Path, pause: &str) -> PathBuf {
        let script = dir.join("pausing-signer");
        orchestrator::test_exec::write_script(
            &script,
            &format!("#!/bin/sh\nif [ \"$1\" = build-payroll ]; then sleep {pause}; exit 1; fi\n"),
        );
        script
    }

    /// Reads poll the proposals while a send runs through `serve`; returns the proposal ids they saw
    /// in `sending`, over `for_how_long`.
    #[cfg(unix)]
    fn watch_sending(
        st: &HelperState,
        c: &HelperConfig,
        locks: &concurrency::VaultLocks,
        limits: &admission::Limits,
        vault: &str,
        for_how_long: Duration,
    ) -> Vec<String> {
        let start = std::time::Instant::now();
        let mut seen = Vec::new();
        while start.elapsed() < for_how_long {
            let r = serve(
                st,
                c,
                locks,
                limits,
                &CLIENT,
                T0,
                &Method::Get,
                &format!("/api/vault/proposals?vault={vault}"),
                b"",
                None,
            );
            let j: serde_json::Value = serde_json::from_str(&r.body).unwrap_or_default();
            if let Some(p) = j["sending"]["proposal"].as_str() {
                seen.push(p.to_string());
            }
            std::thread::sleep(Duration::from_millis(40));
        }
        seen
    }

    #[cfg(unix)]
    fn a_send_through_serve(
        st: &HelperState,
        c: &HelperConfig,
        locks: &concurrency::VaultLocks,
        limits: &admission::Limits,
    ) -> u16 {
        let body = json!({ "vault": "relayv", "relay_base": TEST_RELAY,
            "room": "0123456789abcdef0123456789abcdef", "dry_run": false })
        .to_string();
        serve(
            st,
            c,
            locks,
            limits,
            &CLIENT,
            T0,
            &Method::Post,
            "/api/vault/proposals/p1/send",
            body.as_bytes(),
            None,
        )
        .status
    }

    /// The send, as the real handler runs it, shows up as `sending` while it is in the engine and
    /// is gone when it ends.
    #[cfg(unix)]
    #[test]
    fn a_send_is_shown_as_sending_only_while_it_runs() {
        // A funded vault: the send passes every gate, then waits in the signer's build and fails.
        let st = HelperState::new();
        seed(&st, "relayv");
        let mut c = cfg();
        c.devtool = devtool_that_pauses(&c.vaults_dir, 5_000_000, "1.2");
        c.konclave_signer = signer_that_pauses(&c.vaults_dir, "1.2");
        a_ready_proposal(&c.vaults_dir, "relayv");
        every_seat_has_a_device(&c.vaults_dir, "relayv");
        let locks = concurrency::VaultLocks::new();
        let limits = admission::Limits::new();
        let seen = std::thread::scope(|scope| {
            let send = scope.spawn(|| a_send_through_serve(&st, &c, &locks, &limits));
            let seen = watch_sending(&st, &c, &locks, &limits, "relayv", Duration::from_secs(6));
            send.join().unwrap();
            seen
        });
        assert!(
            seen.iter().any(|p| p == "p1"),
            "never shown as sending: {seen:?}"
        );
        assert!(seen.iter().all(|p| p == "p1"));
        let after = watch_sending(
            &st,
            &c,
            &locks,
            &limits,
            "relayv",
            Duration::from_millis(100),
        );
        assert!(
            after.is_empty(),
            "still shown after the send ended: {after:?}"
        );
    }

    /// A send refused at a gate never shows up as sending, however long the gate takes.
    #[cfg(unix)]
    #[test]
    fn a_send_refused_at_a_gate_is_never_shown_as_sending() {
        // Unfunded: the funding gate refuses it after a slow balance read.
        let st = HelperState::new();
        seed(&st, "relayv");
        let mut c = cfg();
        c.devtool = devtool_that_pauses(&c.vaults_dir, 0, "0.8");
        a_ready_proposal(&c.vaults_dir, "relayv");
        every_seat_has_a_device(&c.vaults_dir, "relayv");
        let locks = concurrency::VaultLocks::new();
        let limits = admission::Limits::new();
        let (status, seen) = std::thread::scope(|scope| {
            let send = scope.spawn(|| a_send_through_serve(&st, &c, &locks, &limits));
            let seen = watch_sending(&st, &c, &locks, &limits, "relayv", Duration::from_secs(4));
            (send.join().unwrap(), seen)
        });
        assert_eq!(status, 422, "the funding gate refuses it");
        assert!(
            seen.is_empty(),
            "a refused send was shown as sending: {seen:?}"
        );
    }

    /// A send on one vault is not shown on another vault, and does not make another vault's wallet
    /// busy. (The mark is per vault; the write lock a send holds is per vault too, which the lock
    /// tests cover.)
    #[test]
    fn a_send_on_one_vault_is_not_shown_or_felt_on_another() {
        let st = HelperState::new();
        seed(&st, "vaulta");
        seed(&st, "vaultb");
        let c = cfg();
        let locks = concurrency::VaultLocks::new();
        let limits = admission::Limits::new();
        let a_write = locks.for_vault("vaulta");
        let a_wallet = locks.wallet_for_vault("vaulta");
        let _w = a_write.lock().unwrap();
        let _l = a_wallet.lock().unwrap();
        let _m = locks.mark_sending("vaulta", "pa");
        let ask = |path: &str| {
            serve(
                &st,
                &c,
                &locks,
                &limits,
                &CLIENT,
                T0,
                &Method::Get,
                path,
                b"",
                None,
            )
        };
        let r = ask("/api/vault/proposals?vault=vaultb");
        assert_eq!(r.status, 200, "{}", r.body);
        assert!(
            !r.body.contains("sending"),
            "A's send shown on B: {}",
            r.body
        );
        let r = ask("/api/vault/proposals?vault=vaulta");
        assert!(r.body.contains("\"proposal\":\"pa\""), "{}", r.body);
        let r = ask("/api/vault/balance?vault=vaulta");
        assert_eq!(r.status, 503, "{}", r.body);
    }

    /// Whoever holds only a protected vault's id, or a wrong key, is told nothing about a send by
    /// the read routes: the gate answers first, with neither the proposal's name nor "busy". (What a
    /// keyless WRITE learns from how long it waits is a Known limit, not covered here.)
    #[test]
    fn the_read_routes_tell_an_outsider_nothing_about_a_send_on_a_protected_vault() {
        let st = HelperState::new();
        seed(&st, "protv");
        let c = cfg();
        let key = "ab".repeat(32);
        set_read_key(&c.vaults_dir, "protv", &key).unwrap();
        let locks = concurrency::VaultLocks::new();
        let limits = admission::Limits::new();
        let write = locks.for_vault("protv");
        let wallet = locks.wallet_for_vault("protv");
        let _w = write.lock().unwrap();
        let _l = wallet.lock().unwrap();
        let _m = locks.mark_sending("protv", "secret-proposal-id");
        let ask = |path: &str, token: Option<&str>| {
            serve(
                &st,
                &c,
                &locks,
                &limits,
                &CLIENT,
                T0,
                &Method::Get,
                path,
                b"",
                token,
            )
        };
        for path in [
            "/api/vault/proposals?vault=protv",
            "/api/vault/balance?vault=protv",
            "/api/vault/transactions?vault=protv",
            "/api/vault/ledger?vault=protv",
        ] {
            for token in [None, Some("cd".repeat(32))] {
                let r = ask(path, token.as_deref());
                assert_eq!(r.status, 401, "{path}: {}", r.body);
                assert!(
                    !r.body.contains("secret-proposal-id") && !r.body.contains("busy"),
                    "{path}: {}",
                    r.body
                );
            }
        }
        let r = ask("/api/vault/proposals?vault=protv", Some(&key));
        assert_eq!(r.status, 200, "{}", r.body);
        assert!(r.body.contains("secret-proposal-id"), "{}", r.body);
    }

    /// The goal of S3 against a REAL write that runs the engine (a proposal's funding check): many
    /// reads of the vault answer while it runs, the engine is opened once, and a second write still
    /// queues behind the first, for at most `VAULT_WAIT`.
    #[cfg(unix)]
    #[test]
    fn reads_answer_while_a_real_write_runs_the_engine() {
        let st = HelperState::new();
        seed(&st, "stress1");
        let mut c = cfg();
        let log = c.vaults_dir.join("stress-calls.log");
        let script = c.vaults_dir.join("stress-devtool");
        orchestrator::test_exec::write_script(
            &script,
            &format!(
                "#!/bin/sh\necho \"$4\" >> \"{log}\"\nif [ \"$4\" = sync ]; then sleep 2; fi\nif [ \"$4\" = balance ]; then echo '{{\"chain_tip_height\":3400100,\"orchard_spendable\":100000000,\"sapling_spendable\":0,\"total\":100000000,\"transparent_spendable\":0}}'; fi\n",
                log = log.display()
            ),
        );
        c.devtool = script;
        let _ = orchestrator::helper::claim_members(
            &c.vaults_dir,
            "stress1",
            &["alice".into(), "bob".into()],
        );
        an_open_two_of_two_proposal(&c.vaults_dir, "stress1");
        let locks = concurrency::VaultLocks::new();
        let limits = admission::Limits::new();
        let call = |method: Method, path: &str, body: &str| {
            let started = std::time::Instant::now();
            let r = serve(
                &st,
                &c,
                &locks,
                &limits,
                &CLIENT,
                T0,
                &method,
                path,
                body.as_bytes(),
                None,
            );
            (r, started.elapsed())
        };
        let create = format!(
            r#"{{"vault":"stress1","proposer":"alice","to":"{TESTNET_ORCHARD_UA}","amount_zat":1000}}"#
        );
        let vote = r#"{"vault":"stress1","member":"bob"}"#;
        std::thread::scope(|scope| {
            let write = scope.spawn(|| call(Method::Post, "/api/vault/proposals", &create));
            let start = std::time::Instant::now();
            while !std::fs::read_to_string(&log)
                .unwrap_or_default()
                .lines()
                .any(|l| l == "sync")
            {
                assert!(
                    start.elapsed() < Duration::from_secs(5),
                    "the write never reached the engine"
                );
                std::thread::sleep(Duration::from_millis(10));
            }
            // A request that runs the engine holds the vault's wallet for as long as it runs it.
            assert!(
                concurrency::try_acquire(&locks.wallet_for_vault("stress1")).is_none(),
                "the write ran the engine without the wallet lock"
            );
            let second_write =
                scope.spawn(|| call(Method::Post, "/api/vault/proposals/p1/approve", vote));
            let mut readers = Vec::new();
            for path in [
                "/api/vault/proposals?vault=stress1",
                "/api/vault/members?vault=stress1",
                "/api/vault/ledger?vault=stress1",
            ] {
                for _ in 0..20 {
                    readers.push(scope.spawn(move || call(Method::Get, path, "")));
                }
            }
            for reader in readers {
                let (r, took) = reader.join().unwrap();
                assert_eq!(r.status, 200, "{}", r.body);
                assert!(took < Duration::from_millis(1500), "a read waited {took:?}");
            }
            let (created, _) = write.join().unwrap();
            assert_eq!(created.status, 200, "{}", created.body);
            let (voted, waited) = second_write.join().unwrap();
            // It queues, and when the first write holds the vault past `VAULT_WAIT` it answers the
            // busy contract instead of waiting on (the screens send it again).
            assert!(
                voted.status == 200
                    || voted.status == 409
                    || (voted.status == 503 && voted.body.contains(r#""busy":"vault""#)),
                "{} {}",
                voted.status,
                voted.body
            );
            assert!(
                waited >= Duration::from_millis(1000),
                "the second write did not queue: {waited:?}"
            );
        });
        let syncs = std::fs::read_to_string(&log)
            .unwrap_or_default()
            .lines()
            .filter(|l| *l == "sync")
            .count();
        assert_eq!(syncs, 1, "one engine process opened the wallet");
    }

    // ---- #637 on top of S3: a read of chain state syncs under the wallet lock, or answers busy -----
    //
    // The sync window and the migration live in `orchestrator::helper::bring_current`; the wallet lock
    // lives in `with_the_wallet`. These tests prove the two compose: a read that finds the wallet held
    // starts no engine process of its own, and a read that finds it free syncs once per window.

    /// A `zcash-devtool` that counts. Every call appends its subcommand (`$4`) to `<dir>/calls.log`;
    /// every call also tries to take `<dir>/in-engine` (a directory) and writes `overlap` to
    /// `<dir>/overlap.log` if it finds it taken, which is two engine processes at once; `sync` sleeps
    /// `sync_secs`.
    #[cfg(unix)]
    fn counting_devtool(dir: &std::path::Path, sync_secs: u32) -> PathBuf {
        let fake = dir.join("counting-devtool");
        orchestrator::test_exec::write_script(
            &fake,
            &format!(
                "#!/bin/sh\necho \"$4\" >> \"{d}/calls.log\"\nif ! mkdir \"{d}/in-engine\" 2>/dev/null; then echo overlap >> \"{d}/overlap.log\"; fi\nif [ \"$4\" = sync ]; then sleep {sync_secs}; fi\nif [ \"$4\" = list-tx ] && [ -e \"{d}/list-tx-fails\" ]; then echo 'database is locked' >&2; rmdir \"{d}/in-engine\" 2>/dev/null; exit 1; fi\nif [ \"$4\" = balance ]; then echo '{{\"chain_tip_height\":3400100,\"orchard_spendable\":100000000,\"sapling_spendable\":0,\"total\":100000000,\"transparent_spendable\":0}}'; fi\nif [ \"$4\" = list-tx ]; then echo '[]'; fi\nrmdir \"{d}/in-engine\" 2>/dev/null\nexit 0\n",
                d = dir.display()
            ),
        );
        fake
    }

    /// The subcommands the counting devtool ran, in order.
    #[cfg(unix)]
    fn engine_calls(dir: &std::path::Path) -> Vec<String> {
        std::fs::read_to_string(dir.join("calls.log"))
            .unwrap_or_default()
            .lines()
            .map(str::to_string)
            .collect()
    }

    /// A `konclave-signer` stand-in whose `build-payroll` writes an empty PCZT to its `--out`. The
    /// build opens the same wallet database the devtool does, so it joins the devtool's detector: it
    /// logs `build-payroll` in `calls.log` and takes the `in-engine` slot, writing `overlap.log` if it
    /// finds it taken (two engine processes on one wallet). It holds the slot for a moment so that a
    /// build running beside a sync is caught.
    #[cfg(unix)]
    fn counting_signer(dir: &std::path::Path) -> PathBuf {
        let fake = dir.join("counting-signer");
        orchestrator::test_exec::write_script(
            &fake,
            &format!(
                "#!/bin/sh\nout=; prev=; for a in \"$@\"; do [ \"$prev\" = --out ] && out=\"$a\"; prev=\"$a\"; done\nif [ \"$1\" = build-payroll ]; then\necho build-payroll >> \"{d}/calls.log\"\nif ! mkdir \"{d}/in-engine\" 2>/dev/null; then echo overlap >> \"{d}/overlap.log\"; fi\nsleep 0.5\n: > \"$out\"\nrmdir \"{d}/in-engine\" 2>/dev/null\nfi\nexit 0\n",
                d = dir.display()
            ),
        );
        fake
    }

    /// The instant the counting tests' sync window reads.
    #[cfg(unix)]
    const SYNC_WINDOW_NOW: u64 = 1_800_000_000;

    #[cfg(unix)]
    fn counting_cfg(name: &str, sync_secs: u32) -> (HelperConfig, PathBuf) {
        let dir = std::env::temp_dir().join(format!("konclave-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let mut c = cfg();
        c.devtool = counting_devtool(&dir, sync_secs);
        // A payment is built by the signer (B3a): this one writes an empty PCZT to its `--out` and is
        // watched by the same overlap detector as the devtool, so the build is still under guard.
        c.konclave_signer = counting_signer(&dir);
        // The sync window reads this and not the machine's wall clock, which on some machines steps
        // back between two reads and makes a stamp look like it is from the future (#957).
        c.clock = || SYNC_WINDOW_NOW;
        c.vaults_dir = dir.join("vaults");
        std::fs::create_dir_all(&c.vaults_dir).unwrap();
        (c, dir)
    }

    /// While a send is marked and holds the wallet, EVERY read route answers without starting an
    /// engine process: the balance and the history are busy at once, and nothing else of the vault
    /// reads the wallet. This is what keeps a stuck sync pinning one worker per vault and not one per
    /// request: a read that finds the lock held starts no second sync, it answers.
    #[cfg(unix)]
    #[test]
    fn a_held_wallet_starts_no_engine_process_for_any_read() {
        let st = HelperState::new();
        seed(&st, "nosync1");
        let (c, dir) = counting_cfg("nosync", 0);
        let mut routes: Vec<String> = GATED_READS
            .iter()
            .chain(OPEN_READS.iter())
            .filter(|r| **r != "/api/health")
            .map(|r| format!("{r}?vault=nosync1"))
            .collect();
        routes.sort();
        routes.dedup();
        assert!(
            routes.iter().any(|r| r.starts_with("/api/vault/balance"))
                && routes
                    .iter()
                    .any(|r| r.starts_with("/api/vault/transactions")),
            "{routes:?}"
        );
        for route in &routes {
            let got =
                get_while_a_send_holds(&st, &c, "nosync1", route, None, Duration::from_secs(3));
            let (status, body) = got.unwrap_or_else(|| panic!("{route} waited for the send"));
            if route.starts_with("/api/vault/balance")
                || route.starts_with("/api/vault/transactions")
            {
                assert_eq!(status, 503, "{route}: {body}");
                assert!(body.contains("\"busy\":\"wallet\""), "{route}: {body}");
            }
        }
        assert_eq!(
            engine_calls(&dir),
            Vec::<String>::new(),
            "a read started the engine while a send held the wallet"
        );
        assert!(!dir.join("overlap.log").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The same with the wallet held by something that is NOT a send (a funding check, a read that is
    /// syncing): the balance and the history each wait their bounded few seconds, answer busy, and
    /// start no engine process of their own. The guard is dropped BEFORE the readers are joined, so a
    /// regression to a blocking lock fails this test instead of hanging the suite.
    #[cfg(unix)]
    #[test]
    fn a_reader_that_waits_for_a_held_wallet_starts_no_engine_process() {
        let st = HelperState::new();
        seed(&st, "nosync2");
        let (c, dir) = counting_cfg("nosync-wait", 0);
        let locks = concurrency::VaultLocks::new();
        let limits = admission::Limits::new();
        let held = locks.wallet_for_vault("nosync2");
        let guard = held.lock().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let answers = std::thread::scope(|scope| {
            for route in [
                "/api/vault/balance?vault=nosync2",
                "/api/vault/transactions?vault=nosync2",
            ] {
                let tx = tx.clone();
                let (st, c, locks, limits) = (&st, &c, &locks, &limits);
                scope.spawn(move || {
                    let started = std::time::Instant::now();
                    let r = serve(
                        st,
                        c,
                        locks,
                        limits,
                        &CLIENT,
                        T0,
                        &Method::Get,
                        route,
                        b"",
                        None,
                    );
                    let _ = tx.send((route, r.status, r.body, started.elapsed()));
                });
            }
            drop(tx);
            // Literals, not `WALLET_WAIT`: a bound computed from the constant under test cannot fail
            // for a constant that grew.
            let mut got = Vec::new();
            for _ in 0..2 {
                got.push(rx.recv_timeout(Duration::from_secs(14)).ok());
            }
            drop(guard);
            got
        });
        for answer in answers {
            let (route, status, body, took) = answer.expect("a reader gave up inside the bound");
            assert_eq!(status, 503, "{route}: {body}");
            assert!(body.contains("\"busy\":\"wallet\""), "{route}: {body}");
            assert!(took >= Duration::from_secs(9), "{route}: {took:?}");
        }
        assert_eq!(engine_calls(&dir), Vec::<String>::new());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A history that cannot be LISTED is a 502, not an empty 200: only a failed sync is absorbed.
    #[cfg(unix)]
    #[test]
    fn a_history_that_cannot_be_listed_is_a_502_and_not_an_empty_list() {
        let st = HelperState::new();
        seed(&st, "listfail");
        let (c, dir) = counting_cfg("listfail", 0);
        std::fs::write(dir.join("list-tx-fails"), "").unwrap();
        let locks = concurrency::VaultLocks::new();
        let limits = admission::Limits::new();
        let r = serve(
            &st,
            &c,
            &locks,
            &limits,
            &CLIENT,
            T0,
            &Method::Get,
            "/api/vault/transactions?vault=listfail",
            b"",
            None,
        );
        assert_eq!(r.status, 502, "{}", r.body);
        assert!(!r.body.contains("\"transactions\":[]"), "{}", r.body);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A free wallet and a stale window: the FIRST history read syncs (once) and reads, the second
    /// inside the window reads without a sync. This is #637: before, the history never synced, and a
    /// deposit appeared only after a balance read had.
    #[cfg(unix)]
    #[test]
    fn a_history_read_on_a_free_wallet_syncs_once_per_window() {
        let st = HelperState::new();
        seed(&st, "window1");
        let (c, dir) = counting_cfg("window", 0);
        let locks = concurrency::VaultLocks::new();
        let limits = admission::Limits::new();
        let read = |path: &str| {
            serve(
                &st,
                &c,
                &locks,
                &limits,
                &CLIENT,
                T0,
                &Method::Get,
                path,
                b"",
                None,
            )
        };
        let first = read("/api/vault/transactions?vault=window1");
        assert_eq!(first.status, 200, "{}", first.body);
        assert_eq!(engine_calls(&dir), vec!["upgrade", "sync", "list-tx"]);
        let second = read("/api/vault/transactions?vault=window1");
        assert_eq!(second.status, 200, "{}", second.body);
        let balance = read("/api/vault/balance?vault=window1");
        assert_eq!(balance.status, 200, "{}", balance.body);
        assert_eq!(
            engine_calls(&dir),
            vec!["upgrade", "sync", "list-tx", "upgrade", "list-tx", "upgrade", "balance"],
            "one sync for the three reads, shared by the history and the balance"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A history read and a write that runs the engine (a proposal's funding check) at the same time,
    /// in BOTH orders: the engine is never opened twice on the wallet, there is one sync for the
    /// window, and whoever came second waited for it and did not sync again.
    #[cfg(unix)]
    #[test]
    fn a_history_sync_and_a_funding_check_never_overlap_and_sync_once() {
        for history_first in [true, false] {
            let vault = if history_first {
                "overlap1"
            } else {
                "overlap2"
            };
            let st = HelperState::new();
            seed(&st, vault);
            let (c, dir) = counting_cfg(vault, 2);
            let _ = orchestrator::helper::claim_members(
                &c.vaults_dir,
                vault,
                &["alice".into(), "bob".into()],
            );
            let locks = concurrency::VaultLocks::new();
            let limits = admission::Limits::new();
            let call = |method: Method, path: String, body: String| {
                serve(
                    &st,
                    &c,
                    &locks,
                    &limits,
                    &CLIENT,
                    T0,
                    &method,
                    &path,
                    body.as_bytes(),
                    None,
                )
            };
            let history = format!("/api/vault/transactions?vault={vault}");
            let create = format!(
                r#"{{"vault":"{vault}","proposer":"alice","to":"{TESTNET_ORCHARD_UA}","amount_zat":1000}}"#
            );
            let wait_for_sync = || {
                let start = std::time::Instant::now();
                while !engine_calls(&dir).iter().any(|l| l == "sync") {
                    assert!(
                        start.elapsed() < Duration::from_secs(5),
                        "nothing reached the engine"
                    );
                    std::thread::sleep(Duration::from_millis(10));
                }
            };
            let (hist, created) = std::thread::scope(|scope| {
                if history_first {
                    let h = scope.spawn(|| call(Method::Get, history.clone(), String::new()));
                    wait_for_sync();
                    let w = scope.spawn(|| {
                        call(
                            Method::Post,
                            "/api/vault/proposals".to_string(),
                            create.clone(),
                        )
                    });
                    (h.join().unwrap(), w.join().unwrap())
                } else {
                    let w = scope.spawn(|| {
                        call(
                            Method::Post,
                            "/api/vault/proposals".to_string(),
                            create.clone(),
                        )
                    });
                    wait_for_sync();
                    let h = scope.spawn(|| call(Method::Get, history.clone(), String::new()));
                    (h.join().unwrap(), w.join().unwrap())
                }
            });
            assert_eq!(
                hist.status, 200,
                "history_first={history_first}: {}",
                hist.body
            );
            assert_eq!(
                created.status, 200,
                "history_first={history_first}: {}",
                created.body
            );
            let syncs = engine_calls(&dir).iter().filter(|l| *l == "sync").count();
            assert_eq!(
                syncs,
                1,
                "history_first={history_first}: {:?}",
                engine_calls(&dir)
            );
            // The build ran too, so the overlap check above watched it and not only the sync.
            assert!(
                engine_calls(&dir).iter().any(|l| l == "build-payroll"),
                "history_first={history_first}: the funding check built: {:?}",
                engine_calls(&dir)
            );
            assert!(
                !dir.join("overlap.log").exists(),
                "history_first={history_first}: two engine processes on one wallet"
            );
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    // ---- REG-CREATION-MIN, coordinator side -----------------------------------------------------

    /// Runs `f` with the creation minimum set for THIS thread, and restores it after. A thread that
    /// `f` spawns starts at `0` again: set the minimum inside the closure that thread runs.
    fn with_creation_min<T>(min: u32, f: impl FnOnce() -> T) -> T {
        struct Restore(Option<u32>);
        impl Drop for Restore {
            fn drop(&mut self) {
                TEST_CREATION_MIN.with(|c| c.set(self.0));
            }
        }
        let _restore = Restore(TEST_CREATION_MIN.with(|c| c.replace(Some(min))));
        f()
    }

    /// Runs `f` with creation closed for THIS thread, and restores it after. Tests start open,
    /// because most of them register new vaults.
    fn with_creation_closed<T>(f: impl FnOnce() -> T) -> T {
        struct Restore(bool);
        impl Drop for Restore {
            fn drop(&mut self) {
                TEST_CREATION_CLOSED.with(|c| c.set(self.0));
            }
        }
        let _restore = Restore(TEST_CREATION_CLOSED.with(|c| c.replace(true)));
        assert!(creation_closed());
        f()
    }

    /// The build ships with creation closed. Reopening it is a deliberate change, made here too.
    #[test]
    fn the_shipped_coordinator_does_not_create_vaults() {
        assert!(std::hint::black_box(CREATION_CLOSED));
    }

    /// An app from 0.13.0 on compares this number with its own (4 at most in any release) BEFORE it
    /// makes a key, so the announcement stops it earlier than the refusal can. What a registration
    /// must declare stays at the minimum: raising that would refuse the vaults that exist.
    #[test]
    fn health_announces_a_protocol_no_released_app_speaks_while_creation_is_closed() {
        let st = HelperState::new();
        let read = || {
            let r = handle(&st, &cfg(), &Method::Get, "/api/health", b"");
            serde_json::from_str::<serde_json::Value>(&r.body).unwrap()["client"].clone()
        };
        with_creation_min(MIN_CREATION, || {
            assert_eq!(read(), json!({ "creation": 4, "creation_closed": false }));
            with_creation_closed(|| {
                assert_eq!(read(), json!({ "creation": 5, "creation_closed": true }));
            });
        });
    }

    /// An app that spoke the announced number would start a creation this coordinator refuses.
    #[test]
    fn no_app_speaks_the_number_that_announces_the_closing() {
        let src = include_str!("../../ui/src/creation-protocol.ts");
        let spoken: u32 = src
            .split_once("export const CREATION_PROTOCOL = ")
            .and_then(|(_, rest)| rest.split(|c: char| !c.is_ascii_digit()).next())
            .and_then(|n| n.parse().ok())
            .expect("the app's creation protocol");
        assert!(spoken < CREATION_CLOSED_ANNOUNCES);
        assert!(std::hint::black_box(MIN_CREATION) < CREATION_CLOSED_ANNOUNCES);
    }

    fn body_with_cp(n: u32, cp: Option<&str>) -> Vec<u8> {
        let cp = cp.map_or(String::new(), |c| format!(r#","cp":{c}"#));
        format!(
            r#"{{"group_key":"{}","name":"v","threshold":2,"total":3{cp}}}"#,
            point_key(n.into())
        )
        .into_bytes()
    }

    /// The constant ships at `4`: this is the one test that changes when the number does. Everything
    /// else here sets its own minimum (tests start at `0`), so the suite says the same thing at any
    /// number.
    #[test]
    fn the_shipped_minimum_is_protocol_4() {
        assert_eq!(
            MIN_CREATION, 4,
            "lowering it lets an older app create a vault again: a deliberate, separate change"
        );
    }

    /// At the shipped minimum, the earlier creations are refused with the typed answer an older app
    /// words as "update the app", and protocol 4 goes on to ask for its proofs.
    #[test]
    fn at_the_shipped_minimum_an_older_creation_is_told_to_update() {
        with_creation_min(MIN_CREATION, || {
            for cp in [None, Some("0"), Some("1"), Some("2"), Some("3")] {
                let refused = match parse_registration(&body_with_cp(1, cp)) {
                    Err(r) => r,
                    Ok(_) => panic!("cp {cp:?} must be refused"),
                };
                assert_eq!(refused.status, 403, "{}", refused.body);
                let j: serde_json::Value = serde_json::from_str(&refused.body).unwrap();
                assert_eq!(j["update_required"], true, "{}", refused.body);
                assert_eq!(j["min_creation"], 4);
            }
            let more = match parse_registration(&body_with_cp(3, Some("4"))) {
                Err(r) => r,
                Ok(_) => panic!("protocol 4 with no bundle"),
            };
            assert_eq!(more.status, 401, "{}", more.body);
        });
    }

    /// With no minimum, what is declared is recorded as declared and nothing is refused.
    #[test]
    fn with_no_minimum_a_registration_is_recorded_as_declared() {
        let none = parse_registration(&body_with_cp(1, None))
            .ok()
            .expect("accepted");
        assert_eq!(none.cp, None);
        let some = parse_registration(&body_with_cp(2, Some("2")))
            .ok()
            .expect("accepted");
        assert_eq!(some.cp, Some(2));
        let low = parse_registration(&body_with_cp(3, Some("1")))
            .ok()
            .expect("accepted");
        assert_eq!(low.cp, Some(1), "recorded as declared, not corrected");
    }

    /// A registration that does not declare the minimum is refused with a typed answer.
    #[test]
    fn a_registration_below_the_minimum_is_refused() {
        with_creation_min(2, || {
            for cp in [None, Some("0"), Some("1")] {
                let refused = match parse_registration(&body_with_cp(1, cp)) {
                    Err(r) => r,
                    Ok(_) => panic!("cp {cp:?} must be refused"),
                };
                assert_eq!(refused.status, 403);
                let j: serde_json::Value = serde_json::from_str(&refused.body).unwrap();
                assert_eq!(j["update_required"], true, "{}", refused.body);
                assert_eq!(j["min_creation"], 2);
                assert_eq!(j["error"], CREATION_UPDATE_TEXT);
            }
            let ok = parse_registration(&body_with_cp(2, Some("2")))
                .ok()
                .expect("accepted");
            assert_eq!(ok.cp, Some(2));
            // Above the minimum it passes this gate, and protocol 3 then asks for its proofs.
            let more = match parse_registration(&body_with_cp(3, Some("3"))) {
                Err(r) => r,
                Ok(_) => panic!("protocol 3 with no bundle"),
            };
            assert_eq!(more.status, 401, "{}", more.body);
        });
    }

    /// A known key is refused like an unknown one: the gate runs before the idempotent branch, so the
    /// answer does not depend on who registered the key first.
    #[test]
    fn a_known_key_without_cp_is_refused_below_the_minimum() {
        let st = HelperState::new();
        let id = point_key(7);
        seed(&st, &id);
        let body = body_with_cp(7, None);
        let no_minimum = handle(&st, &cfg(), &Method::Post, "/api/vault", &body);
        assert_eq!(no_minimum.status, 200, "{}", no_minimum.body);
        with_creation_min(2, || {
            let refused = handle(&st, &cfg(), &Method::Post, "/api/vault", &body);
            assert_eq!(refused.status, 403, "{}", refused.body);
            assert!(!refused.body.contains("address"), "{}", refused.body);
            let with_cp = handle(
                &st,
                &cfg(),
                &Method::Post,
                "/api/vault",
                &body_with_cp(7, Some("2")),
            );
            assert_eq!(with_cp.status, 200, "{}", with_cp.body);
        });
    }

    /// A registration the gate refuses never reaches the engine, so it is not counted against its
    /// sender: the gate and admission read the same function.
    #[test]
    fn a_registration_refused_for_cp_is_not_counted() {
        let (l, st) = (admission::Limits::new(), HelperState::new());
        with_creation_min(2, || {
            for n in 0..(admission::NEW_VAULTS_MAX as u32 * 3) {
                assert_eq!(
                    registering(&l, &st, &CLIENT, &body_with_cp(n, None)),
                    None,
                    "a refusal costs no allowance"
                );
            }
            for n in 0..admission::NEW_VAULTS_MAX as u32 {
                assert_eq!(
                    registering(&l, &st, &CLIENT, &body_with_cp(500 + n, Some("2"))),
                    None,
                    "the whole allowance is still there"
                );
            }
            assert_eq!(
                registering(&l, &st, &CLIENT, &body_with_cp(999, Some("2"))),
                Some(admission::Refused::TooManyNewVaults)
            );
        });
    }

    /// A cp that is not an integer that fits counts as "declared nothing": at `0` it is accepted and
    /// recorded as none, and at `2` it is the same refusal as a missing one. Never a 400 for its shape.
    #[test]
    fn a_cp_that_is_not_an_integer_declares_nothing() {
        let shapes = [
            "\"2\"",
            "2.0",
            "1e0",
            "-1",
            "-0",
            "4294967296",
            "[2]",
            "true",
            "{}",
            "null",
        ];
        for (i, shape) in shapes.iter().enumerate() {
            let body = body_with_cp(i as u32 + 1, Some(shape));
            let a = parse_registration(&body).ok().expect("accepted at 0");
            assert_eq!(a.cp, None, "{shape}");
            with_creation_min(2, || {
                let refused = match parse_registration(&body) {
                    Err(r) => r,
                    Ok(_) => panic!("{shape} declares nothing, so it must be refused at 2"),
                };
                assert_eq!(refused.status, 403, "{shape}: {}", refused.body);
            });
        }
        // The largest integer is read as declared, so it is held to protocol 3's rule.
        let max = match parse_registration(&body_with_cp(99, Some("4294967295"))) {
            Err(r) => r,
            Ok(_) => panic!("protocol 3 with no bundle"),
        };
        assert_eq!(max.status, 401, "{}", max.body);
    }

    /// A refused registration is answered by `serve` before admission and before any lock: for a key
    /// nobody registered AND for a known one, and a known vault's send does not hold it up.
    #[test]
    fn a_refused_registration_takes_no_lock_and_does_not_queue() {
        let st = HelperState::new();
        let known = point_key(0x77);
        seed(&st, &known);
        let c = cfg();
        let locks = concurrency::VaultLocks::new();
        let limits = admission::Limits::new();
        let ask = |n: u32, cp: Option<&str>| {
            serve(
                &st,
                &c,
                &locks,
                &limits,
                &CLIENT,
                T0,
                &Method::Post,
                "/api/vault",
                &body_with_cp(n, cp),
                None,
            )
        };
        with_creation_min(2, || {
            for n in 0..50 {
                let r = ask(1000 + n, None);
                assert_eq!(r.status, 403, "{}", r.body);
            }
            let r = ask(0x77, None);
            assert_eq!(r.status, 403, "a known key is refused too: {}", r.body);
        });
        assert!(locks.is_empty(), "a refused registration was given a lock");
        assert_eq!(locks.wallet_len(), 0);

        // The vault is busy (someone holds its lock, as a send does): the refusal still answers.
        let held = locks.for_vault(&known);
        let guard = held.lock().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let answer = std::thread::scope(|scope| {
            scope.spawn(|| {
                // the minimum is per thread: set it in the thread that asks
                let r = with_creation_min(2, || ask(0x77, None));
                let _ = tx.send(r.status);
            });
            let got = rx.recv_timeout(Duration::from_millis(1500)).ok();
            drop(guard);
            got
        });
        assert_eq!(answer, Some(403), "the refusal waited for the vault's lock");
    }

    #[test]
    fn health_publishes_the_creation_minimum() {
        let st = HelperState::new();
        let read = |st: &HelperState| {
            let r = handle(st, &cfg(), &Method::Get, "/api/health", b"");
            serde_json::from_str::<serde_json::Value>(&r.body).unwrap()
        };
        assert_eq!(read(&st)["client"]["creation"], 0);
        with_creation_min(2, || assert_eq!(read(&st)["client"]["creation"], 2));
    }

    #[test]
    fn the_registration_log_line_says_neither_the_key_nor_the_name() {
        assert_eq!(
            registration_log_line(None, false),
            "registration: cp=none known=false"
        );
        assert_eq!(
            registration_log_line(Some(2), true),
            "registration: cp=2 known=true"
        );
    }

    /// The wiring, through the handler: what the client declares is what the vault's record says,
    /// in memory and on disk, and the request that created it is the only one that decides.
    #[cfg(unix)]
    #[test]
    fn the_handler_records_the_declared_cp() {
        let st = HelperState::new();
        let mut c = cfg();
        let write_exe = |name: &str, body: &str| {
            let p = c.vaults_dir.join(name);
            orchestrator::test_exec::write_script(&p, body);
            p
        };
        c.zcash_sign = write_exe(
            "fake-sign",
            "#!/bin/sh\necho 'Orchard-only unified address: \"u1fakeaddress\"'\necho 'Unified Full Viewing Key: \"uviewfake\"'\n",
        );
        c.devtool = write_exe(
            "fake-devtool",
            "#!/bin/sh\ncase \"$4\" in\n  init-fvk) mkdir -p \"$3\"; printf 'network = \"main\"\\nbirthday = 3400000\\n' > \"$3/keys.toml\" ;;\n  list-addresses) echo 'Account AccountUuid(11111111-1111-1111-1111-111111111111)' ;;\nesac\n",
        );
        let id = point_key(0x5151);
        let r = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault",
            &body_with_cp(0x5151, Some("2")),
        );
        assert_eq!(r.status, 200, "{}", r.body);
        assert_eq!(st.get(&id).expect("registered").cp, Some(2));
        let stored = orchestrator::helper::load_registration(&c.vaults_dir, &id).expect("on disk");
        assert_eq!(stored.cp, Some(2));
        assert!(stored.created_at_unix.is_some());
        // A second device registers the same key with no cp: the record is not rewritten.
        let again = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault",
            &body_with_cp(0x5151, None),
        );
        assert_eq!(again.status, 200, "{}", again.body);
        assert_eq!(st.get(&id).unwrap().cp, Some(2));
        // ...or that declares a different one, which is refused and rewrites nothing either.
        let other = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault",
            &body_with_cp(0x5151, Some("7")),
        );
        assert_eq!(other.status, 401, "{}", other.body);
        assert_eq!(st.get(&id).unwrap().cp, Some(2));
        let on_disk = orchestrator::helper::load_registration(&c.vaults_dir, &id).unwrap();
        assert_eq!(on_disk.cp, Some(2));
    }

    /// At the door: a registration whose record cannot be written answers 503 with a code,
    /// serves NOTHING (the state has no vault), and the same id registers again, with a new address,
    /// once the volume is healthy. The writer is the real one, made to fail by a directory sitting
    /// where `registration.json` goes.
    #[cfg(unix)]
    #[test]
    fn a_registration_that_cannot_be_recorded_answers_503_and_serves_nothing() {
        let (st, mut c) = (HelperState::new(), cfg());
        let dir = std::env::temp_dir().join(format!("konclave-n1-door-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        c.vaults_dir = dir.join("vaults");
        let write_exe = |name: &str, body: &str| {
            let p = dir.join(name);
            orchestrator::test_exec::write_script(&p, body);
            p
        };
        c.zcash_sign = write_exe(
            "fake-sign",
            &format!(
                "#!/bin/sh\nn=$(cat '{c}' 2>/dev/null || echo 0)\nn=$((n+1))\necho $n > '{c}'\necho \"Orchard-only unified address: \\\"u1fake$n\\\"\"\necho \"Unified Full Viewing Key: \\\"uviewfake$n\\\"\"\n",
                c = dir.join("identities").display()
            ),
        );
        c.devtool = write_exe(
            "fake-devtool",
            "#!/bin/sh\ncase \"$4\" in\n  init-fvk) mkdir -p \"$3\"; if [ -e \"$3/keys.toml\" ]; then echo 'File exists' >&2; exit 1; fi; printf 'network = \"main\"\\nbirthday = 3400000\\n' > \"$3/keys.toml\"; if [ -e \"$(dirname \"$0\")/block-registration\" ]; then mkdir -p \"$(dirname \"$3\")/registration.json\"; fi ;;\n  list-addresses) echo 'Account AccountUuid(11111111-1111-1111-1111-111111111111)' ;;\nesac\n",
        );
        let id = point_key(0x6161);
        let blocker = c.vaults_dir.join(&id).join("registration.json");
        std::fs::write(dir.join("block-registration"), "").unwrap();

        let r = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault",
            &body_with_cp(0x6161, Some("2")),
        );
        assert_eq!(r.status, 503, "{}", r.body);
        let j: serde_json::Value = serde_json::from_str(&r.body).unwrap();
        assert_eq!(j["code"], "registration_not_persisted");
        assert!(st.get(&id).is_none(), "nothing is served for it");
        // The text carries neither the id nor the operating-system's message.
        assert!(!r.body.contains(&id), "{}", r.body);
        let text = j["error"].as_str().unwrap().to_lowercase();
        for word in SCREEN_KEYWORDS.iter().copied() {
            assert!(!text.contains(word), "{word:?} in {text:?}");
        }

        std::fs::remove_file(dir.join("block-registration")).unwrap();
        std::fs::remove_dir(&blocker).unwrap();
        let again = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault",
            &body_with_cp(0x6161, Some("2")),
        );
        assert_eq!(again.status, 200, "{}", again.body);
        assert_eq!(st.get(&id).expect("now served").address, "u1fake2");
        assert!(orchestrator::helper::load_registration(&c.vaults_dir, &id).is_some());

        // Three leftovers from earlier attempts: the next one is refused with the other code.
        let id2 = point_key(0x6262);
        for n in 1..=3 {
            std::fs::create_dir_all(
                c.vaults_dir
                    .join(&id2)
                    .join(format!("wallet.unpersisted-{n}")),
            )
            .unwrap();
        }
        let refused = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault",
            &body_with_cp(0x6262, Some("2")),
        );
        assert_eq!(refused.status, 503, "{}", refused.body);
        let j: serde_json::Value = serde_json::from_str(&refused.body).unwrap();
        assert_eq!(j["code"], "registration_cleanup_failed");
        assert!(st.get(&id2).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The whole boot listing, from a directory: a vault without a birthday, a wallet with no
    /// registration and an unreadable registration, each by prefix and in this order.
    #[test]
    fn the_boot_lists_every_registration_that_needs_an_operator_by_prefix() {
        let dir = std::env::temp_dir().join(format!("konclave-boot-attn-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let key = |p: &str| format!("{:0<64}", p);
        let (orphan, broken, nobday) = (key("bbbbbbbb"), key("cccccccc"), key("aaaaaaaa"));
        std::fs::create_dir_all(dir.join(&orphan).join("wallet")).unwrap();
        std::fs::create_dir_all(dir.join(&broken)).unwrap();
        std::fs::write(
            dir.join(&broken).join("registration.json"),
            "{\"vault_id\":\"cc",
        )
        .unwrap();
        let reg = VaultRegistration {
            vault_id: nobday.clone(),
            address: String::new(),
            ufvk: String::new(),
            wallet_dir: String::new(),
            account: String::new(),
            threshold: 2,
            total: 3,
            change_receiver: String::new(),
            birthday: None,
            cp: None,
            created_at_unix: None,
        };
        let lines = boot_attention_lines(&dir, &[reg]);
        assert_eq!(lines.len(), 3, "{lines:#?}");
        assert!(
            lines[0].contains("1 without a recorded birthday (aaaaaaaa)"),
            "{lines:#?}"
        );
        assert!(
            lines[1].contains("hold a wallet and no registration (bbbbbbbb)"),
            "{lines:#?}"
        );
        assert!(
            lines[2].contains("hold a registration that cannot be read (cccccccc)"),
            "{lines:#?}"
        );
        assert!(
            lines
                .iter()
                .all(|l| !l.contains(&orphan) && !l.contains(&broken)),
            "{lines:#?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An engine failure at the door is what it always was: a 502 with the engine's reason and no
    /// `code`, and nothing served. Only a record that could not be kept is a 503.
    #[cfg(unix)]
    #[test]
    fn an_engine_failure_at_the_door_is_a_502_without_a_code() {
        let (st, mut c) = (HelperState::new(), cfg());
        let dir = std::env::temp_dir().join(format!("konclave-door502-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        c.vaults_dir = dir.join("vaults");
        let write_exe = |name: &str, body: &str| {
            let p = dir.join(name);
            orchestrator::test_exec::write_script(&p, body);
            p
        };
        c.zcash_sign = write_exe(
            "fake-sign",
            "#!/bin/sh\necho \"Orchard-only unified address: \\\"u1fake\\\"\"\necho \"Unified Full Viewing Key: \\\"uviewfake\\\"\"\n",
        );
        c.devtool = write_exe(
            "fake-devtool",
            "#!/bin/sh\ncase \"$4\" in\n  init-fvk) echo 'engine says no' >&2; exit 1 ;;\nesac\n",
        );
        let id = point_key(0x7171);
        let r = handle(
            &st,
            &c,
            &Method::Post,
            "/api/vault",
            &body_with_cp(0x7171, Some("2")),
        );
        assert_eq!(r.status, 502, "{}", r.body);
        let j: serde_json::Value = serde_json::from_str(&r.body).unwrap();
        assert!(j.get("code").is_none(), "{j}");
        assert!(st.get(&id).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Two devices finish the same ceremony and both register the vault at once (the app does this
    /// on every member's device). Through `serve`, as in production, the second waits for the first
    /// and is answered from what it registered: one engine run, one address, the wallet where the
    /// registration says, nothing set aside. The set-aside of a failed attempt relies on this
    /// serialisation, so it is pinned here and not only reasoned.
    #[cfg(unix)]
    #[test]
    fn two_devices_registering_one_vault_at_once_are_serialised_and_move_nothing() {
        for round in 0..6u32 {
            let (st, mut c) = (HelperState::new(), cfg());
            let dir = std::env::temp_dir().join(format!(
                "konclave-two-devices-{}-{round}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            c.vaults_dir = dir.join("vaults");
            let write_exe = |name: &str, body: &str| {
                let p = dir.join(name);
                orchestrator::test_exec::write_script(&p, body);
                p
            };
            // A new identity on every call, counted; an `init-fvk` that waits (the real one talks to
            // the network first) and then creates `keys.toml` atomically, refusing an existing one.
            c.zcash_sign = write_exe(
                "fake-sign",
                &format!(
                    "#!/bin/sh\necho x >> \"{d}/sign-calls\"\necho \"Orchard-only unified address: \\\"u1fake$$\\\"\"\necho \"Unified Full Viewing Key: \\\"uviewfake$$\\\"\"\n",
                    d = dir.display()
                ),
            );
            c.devtool = write_exe(
                "fake-devtool",
                "#!/bin/sh\ncase \"$4\" in\n  init-fvk) sleep 0.3; mkdir -p \"$3\" || exit 1; set -C; if ! printf 'network = \"main\"\\nbirthday = 3400000\\n' > \"$3/keys.toml\" 2>/dev/null; then echo 'File exists' >&2; exit 1; fi ;;\n  list-addresses) [ -e \"$3/keys.toml\" ] || { echo 'no wallet' >&2; exit 1; }; echo 'Account AccountUuid(11111111-1111-1111-1111-111111111111)' ;;\nesac\n",
            );
            let n = 0x7b00 + round;
            let id = point_key(n.into());
            let locks = concurrency::VaultLocks::new();
            let limits = admission::Limits::new();
            let barrier = std::sync::Barrier::new(2);
            let answers: Vec<Resp> = std::thread::scope(|scope| {
                let hs: Vec<_> = (0..2)
                    .map(|_| {
                        scope.spawn(|| {
                            barrier.wait();
                            serve(
                                &st,
                                &c,
                                &locks,
                                &limits,
                                &CLIENT,
                                T0,
                                &Method::Post,
                                "/api/vault",
                                &body_with_cp(n, Some("2")),
                                None,
                            )
                        })
                    })
                    .collect();
                hs.into_iter().map(|h| h.join().unwrap()).collect()
            });
            for a in &answers {
                assert_eq!(a.status, 200, "round {round}: {}", a.body);
            }
            assert_eq!(
                answers[0].body, answers[1].body,
                "round {round}: two devices were given two answers"
            );
            let signs = std::fs::read_to_string(dir.join("sign-calls"))
                .unwrap_or_default()
                .lines()
                .count();
            assert_eq!(
                signs, 1,
                "round {round}: the second was answered from the first"
            );
            let stored =
                orchestrator::helper::load_registration(&c.vaults_dir, &id).expect("registered");
            assert!(
                std::path::Path::new(&stored.wallet_dir)
                    .join("keys.toml")
                    .exists(),
                "round {round}: the registered wallet is where the registration says"
            );
            let leftovers = std::fs::read_dir(c.vaults_dir.join(&id))
                .map(|rd| {
                    rd.flatten()
                        .filter(|e| {
                            e.file_name()
                                .to_string_lossy()
                                .starts_with("wallet.unpersisted-")
                        })
                        .count()
                })
                .unwrap_or(0);
            assert_eq!(leftovers, 0, "round {round}: nothing was set aside");
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    /// The boot lines for the registrations that need an operator name them by prefix only, say which
    /// kind each is, and print nothing when there is nothing.
    #[test]
    fn the_attention_lines_list_wallets_without_a_registration_and_unreadable_ones_by_prefix() {
        assert!(attention_lines(&[], &[]).is_empty());
        let lines = attention_lines(
            &["bbbbbbbb".to_string(), "dddddddd".to_string()],
            &["cccccccc".to_string()],
        );
        assert_eq!(lines.len(), 2, "{lines:?}");
        assert!(lines[0].contains(
            "2 vault directories hold a wallet and no registration (bbbbbbbb, dddddddd)"
        ));
        assert!(lines[1]
            .contains("1 vault directories hold a registration that cannot be read (cccccccc)"));
    }

    /// The boot line names the vaults with no recorded birthday by prefix, and is silent when there
    /// are none.
    #[test]
    fn the_boot_line_lists_vaults_without_a_birthday_by_prefix() {
        let reg = |id: &str, birthday: Option<u64>| VaultRegistration {
            vault_id: id.into(),
            address: String::new(),
            ufvk: String::new(),
            wallet_dir: String::new(),
            account: String::new(),
            threshold: 2,
            total: 3,
            change_receiver: String::new(),
            birthday,
            cp: None,
            created_at_unix: None,
        };
        let full_a = format!("{:0<64}", "aaaaaaaa11");
        let full_b = format!("{:0<64}", "bbbbbbbb22");
        let full_c = format!("{:0<64}", "cccccccc33");
        assert_eq!(
            without_birthday_line(&[reg(&full_a, Some(3_400_000))]),
            None
        );
        let line = without_birthday_line(&[
            reg(&full_c, None),
            reg(&full_a, Some(3_400_000)),
            reg(&full_b, None),
        ])
        .expect("two lack one");
        assert!(line.contains("2 without a recorded birthday"), "{line}");
        assert!(line.contains("bbbbbbbb, cccccccc"), "{line}");
        assert!(
            !line.contains(&full_b) && !line.contains("aaaaaaaa"),
            "{line}"
        );
    }

    /// The production half of this file, for scans: what is above the test module.
    fn production_source() -> &'static str {
        include_str!("main.rs")
            .split("\n#[cfg(test)]\nmod tests")
            .next()
            .expect("the file has a production half")
    }

    /// Every production caller of `register_vault` or `register_vault_if`, in the helper server and in the orchestrator:
    /// the registration handler and the protocol-3 pin, which passes its own `cp`. Another one (a re-registration, a migration) that
    /// passes `None` would record "no protocol" for a vault silently. Read from the source tree at
    /// test time, so a file added later is covered too; comment lines and the test modules do not
    /// count, and neither does the definition.
    #[test]
    fn register_vault_has_one_production_caller() {
        fn production_calls(path: &std::path::Path) -> usize {
            let text = std::fs::read_to_string(path).expect("source file");
            // Without its top-level test modules, each from `#[cfg(test)]` + `mod x {` to the closing
            // brace in column 0. Production code goes on after some of them.
            let mut production = Vec::new();
            let mut lines = text.lines().peekable();
            while let Some(line) = lines.next() {
                if line == "#[cfg(test)]" && lines.peek().is_some_and(|n| n.starts_with("mod ")) {
                    for l in lines.by_ref() {
                        if l == "}" {
                            break;
                        }
                    }
                } else {
                    production.push(line);
                }
            }
            production
                .into_iter()
                .filter(|l| !l.trim_start().starts_with("//"))
                .filter(|l| !l.contains("fn register_vault") && !l.contains("fn register_and_pin"))
                .map(|l| {
                    [
                        "register_vault(",
                        "register_vault_if(",
                        "register_and_pin(",
                        "register_and_pin_if(",
                    ]
                    .iter()
                    .map(|call| l.matches(call).count())
                    .sum::<usize>()
                })
                .sum()
        }
        let manifest = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let mut found = Vec::new();
        for dir in [manifest.join("src"), manifest.join("../orchestrator/src")] {
            for entry in std::fs::read_dir(&dir).expect("source dir").flatten() {
                let path = entry.path();
                if path.extension().is_some_and(|e| e == "rs") {
                    let n = production_calls(&path);
                    if n > 0 {
                        found.push((path.file_name().unwrap().to_string_lossy().into_owned(), n));
                    }
                }
            }
        }
        found.sort();
        assert_eq!(
            found,
            // helper.rs: `register_vault_if`. main.rs: the registration handler, through that and
            // `register_and_pin_if`. seat_registry.rs: `register_and_pin_if`, which asks
            // `creation_refused` itself, and `register_and_pin`, which only tests call.
            vec![
                ("helper.rs".to_string(), 1),
                ("main.rs".to_string(), 2),
                ("seat_registry.rs".to_string(), 2)
            ],
            "{found:?}"
        );
    }

    /// The registration handler logs through `log_registration(req.cp, state.contains(..))`, once,
    /// and prints nothing else itself: the line cannot carry the key or the name, and a second
    /// `eprintln!` beside it, or a changed argument, fails here.
    #[test]
    fn the_handler_logs_one_registration_line_without_key_or_name() {
        let src = production_source();
        let from = src
            .find("(Method::Post, \"/api/vault\") => {")
            .expect("the registration arm");
        let to = src[from..]
            .find("(Method::Post, \"/api/vault/devicekey\")")
            .expect("the arm after it")
            + from;
        let arm = &src[from..to];
        assert_eq!(
            arm.matches("log_registration(req.cp, state.contains(&req.group_key))")
                .count(),
            1,
            "the call, exactly"
        );
        assert_eq!(arm.matches("log_registration(").count(), 1);
        assert_eq!(
            arm.matches("eprintln!").count(),
            0,
            "the arm prints nothing itself"
        );
        assert_eq!(
            src.matches("registration_log_line(").count(),
            2,
            "the definition and one use"
        );
    }

    /// The boot line counts the right halves.
    #[test]
    fn the_boot_counts_split_by_a_recorded_creation_protocol() {
        let mut with = VaultRegistration {
            vault_id: "a".into(),
            address: String::new(),
            ufvk: String::new(),
            wallet_dir: String::new(),
            account: String::new(),
            threshold: 2,
            total: 3,
            change_receiver: String::new(),
            birthday: None,
            cp: Some(2),
            created_at_unix: None,
        };
        let without = VaultRegistration {
            cp: None,
            vault_id: "b".into(),
            ..with.clone()
        };
        with.cp = Some(0);
        assert_eq!(creation_counts(&[]), (0, 0));
        assert_eq!(
            creation_counts(&[with.clone(), without.clone(), without]),
            (1, 2)
        );
    }

    /// A body `serve` answers itself before the lock says what the handler would have said.
    #[test]
    fn a_registration_refused_by_serve_says_what_the_handler_says() {
        let st = HelperState::new();
        let c = cfg();
        let locks = concurrency::VaultLocks::new();
        let limits = admission::Limits::new();
        // JSON objects: a body `request_vault` cannot read by name is refused before this and says
        // so in its own words, as it always did.
        let bodies: Vec<Vec<u8>> = vec![
            br#"{"group_key":"short"}"#.to_vec(),
            register_body(1, 3, 2),
            register_body(2, 0, 3),
            format!(r#"{{"group_key":"{}","name":7}}"#, point_key(4)).into_bytes(),
        ];
        for body in &bodies {
            let direct = handle(&st, &c, &Method::Post, "/api/vault", body);
            let served = serve(
                &st,
                &c,
                &locks,
                &limits,
                &CLIENT,
                T0,
                &Method::Post,
                "/api/vault",
                body,
                None,
            );
            assert_eq!(
                (direct.status, &direct.body),
                (served.status, &served.body),
                "{:?}",
                String::from_utf8_lossy(body)
            );
        }
    }

    /// Protocol 3 through the routes: a real dealer's package, real certificates, and a fake engine
    /// that answers with a viewing key on this vault's group key.
    #[cfg(unix)]
    mod protocol_3 {
        use super::*;
        use konclave_seal::share_sig::{read_key_hash, sign_seat, PkpCanonical, SeatStatement};
        use rand::rngs::OsRng;
        use reddsa::frost::redpallas as frost;

        pub(super) struct Vault {
            pub pkp: PkpCanonical,
            pub id: [u8; 32],
            pub shares: Vec<[u8; 32]>,
        }

        pub(super) fn hex(b: &[u8]) -> String {
            b.iter().map(|x| format!("{x:02x}")).collect()
        }

        pub(super) fn vault(t: u16, n: u16) -> Vault {
            let (secrets, public) = frost::keys::generate_with_dealer(
                n,
                t,
                frost::keys::IdentifierList::Default,
                OsRng,
            )
            .unwrap();
            let id: [u8; 32] = public
                .verifying_key()
                .serialize()
                .unwrap()
                .try_into()
                .unwrap();
            let (mut verifying, mut shares) = (Vec::new(), Vec::new());
            for seat in 1..=n {
                let who = frost::Identifier::try_from(seat).unwrap();
                let vs = public.verifying_shares().get(&who).unwrap();
                verifying.push(<[u8; 32]>::try_from(vs.serialize().unwrap()).unwrap());
                let share = secrets.get(&who).unwrap().signing_share().serialize();
                shares.push(<[u8; 32]>::try_from(share).unwrap());
            }
            Vault {
                pkp: PkpCanonical {
                    group_key: id,
                    t,
                    shares: verifying,
                },
                id,
                shares,
            }
        }

        pub(super) fn comms(seat: u16) -> [u8; 32] {
            konclave_seal::device_key_from_share(&seat.to_be_bytes()).public_bytes()
        }
        pub(super) fn write(seat: u16) -> [u8; 32] {
            ed25519_dalek::SigningKey::from_bytes(&[seat as u8 + 1; 32])
                .verifying_key()
                .to_bytes()
        }
        pub(super) const READ_KEY: [u8; 32] = [0x42; 32];

        pub(super) fn proof(v: &Vault, seat: u16, read_key: &[u8; 32]) -> serde_json::Value {
            proof_at(v, seat, read_key, 3)
        }
        fn proof_at(v: &Vault, seat: u16, read_key: &[u8; 32], cp: u32) -> serde_json::Value {
            let st = SeatStatement {
                vault_id: v.id,
                cp,
                t: v.pkp.t,
                n: v.pkp.shares.len() as u16,
                seat,
                pkp_digest: v.pkp.digest(),
                read_key_hash: read_key_hash(read_key),
                comms_pub: comms(seat),
                write_pub: write(seat),
            };
            let sig = sign_seat(&v.shares[seat as usize - 1], &st).unwrap();
            json!({
                "seat": seat,
                "comms_pub": hex(&st.comms_pub),
                "write_pub": hex(&st.write_pub),
                "read_key_hash": hex(&st.read_key_hash),
                "sig": hex(&sig),
            })
        }

        pub(super) fn body(v: &Vault, proofs: &[serde_json::Value]) -> Vec<u8> {
            body_at(v, proofs, 3)
        }
        fn body_at(v: &Vault, proofs: &[serde_json::Value], cp: u32) -> Vec<u8> {
            json!({
                "group_key": hex(&v.id),
                "name": "v",
                "threshold": v.pkp.t,
                "total": v.pkp.shares.len(),
                "cp": cp,
                "pkp": hex(&v.pkp.encode()),
                "proofs": proofs,
            })
            .to_string()
            .into_bytes()
        }

        /// A coordinator whose engine answers for this vault with a key on its group key.
        pub(super) fn coordinator(name: &str, v: &Vault) -> HelperConfig {
            use zcash_address::unified::{Encoding, Fvk, Revision, Ufvk, Uitem};
            use zcash_protocol::consensus::NetworkType::Main;
            let dir =
                std::env::temp_dir().join(format!("konclave-p3-{}-{name}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let mut sk = [7u8; 32];
            let fvk = loop {
                let spending: Option<orchard::keys::SpendingKey> =
                    orchard::keys::SpendingKey::from_bytes(sk).into();
                if let Some(spending) = spending {
                    let mut bytes = orchard::keys::FullViewingKey::from(&spending).to_bytes();
                    bytes[..32].copy_from_slice(&v.id);
                    if orchard::keys::FullViewingKey::from_bytes(&bytes).is_some() {
                        break bytes;
                    }
                }
                sk[0] = sk[0].wrapping_add(1);
            };
            let ufvk = Ufvk::try_from_items(Revision::R0, vec![Uitem::Data(Fvk::Orchard(fvk))])
                .unwrap()
                .encode(&Main);
            let r = konclave_seal::receivers::vault_receivers(&ufvk, Main, &v.id).unwrap();
            let exe = |file: &str, text: String| {
                let p = dir.join(file);
                orchestrator::test_exec::write_script(&p, &text);
                p
            };
            let mut c = cfg();
            c.zcash_sign = exe(
                "sign",
                format!(
                    "#!/bin/sh\necho 'Orchard-only unified address: \"{}\"'\necho 'Unified Full Viewing Key: \"{ufvk}\"'\n",
                    r.external_ua
                ),
            );
            c.devtool = exe(
                "devtool",
                "#!/bin/sh\ncase \"$4\" in\n  init-fvk) mkdir -p \"$3\"; printf 'network = \"main\"\\nbirthday = 3400000\\n' > \"$3/keys.toml\" ;;\n  list-addresses) echo 'Account AccountUuid(11111111-1111-1111-1111-111111111111)' ;;\nesac\n".to_string(),
            );
            c.network = "main".into();
            c.vaults_dir = dir.join("vaults");
            c
        }

        pub(super) fn post(st: &HelperState, c: &HelperConfig, b: &[u8]) -> Resp {
            handle(st, c, &Method::Post, "/api/vault", b)
        }
        pub(super) fn code(r: &Resp) -> String {
            serde_json::from_str::<serde_json::Value>(&r.body)
                .ok()
                .and_then(|v| v["code"].as_str().map(str::to_string))
                .unwrap_or_default()
        }

        #[test]
        fn t_proofs_register_and_pin_through_the_route() {
            let v = vault(2, 3);
            let (st, c) = (HelperState::new(), coordinator("ok", &v));
            let r = post(
                &st,
                &c,
                &body(&v, &[proof(&v, 1, &READ_KEY), proof(&v, 2, &READ_KEY)]),
            );
            assert_eq!(r.status, 200, "{}", r.body);
            let reg = st.get(&hex(&v.id)).expect("served");
            assert_eq!(reg.cp, Some(3));
            assert!(read_authorized(&c.vaults_dir, &reg, Some(&hex(&READ_KEY))));
            assert!(!read_authorized(&c.vaults_dir, &reg, None));
        }

        #[test]
        fn a_protocol_3_registration_without_a_bundle_creates_nothing() {
            let v = vault(2, 3);
            let (st, c) = (HelperState::new(), coordinator("no-bundle", &v));
            let b = json!({"group_key": hex(&v.id), "threshold": 2, "total": 3, "cp": 3});
            let r = post(&st, &c, b.to_string().as_bytes());
            assert_eq!(r.status, 401, "{}", r.body);
            assert_eq!(code(&r), "pin_needs_t_proofs");
            assert!(!c.vaults_dir.join(hex(&v.id)).exists());
            assert!(!st.contains(&hex(&v.id)));
        }

        #[test]
        fn an_observer_cannot_register_a_vault_id_it_learned_from_the_room() {
            let v = vault(2, 3);
            let (st, c) = (HelperState::new(), coordinator("observer", &v));
            let r = post(&st, &c, &body(&v, &[proof(&v, 1, &READ_KEY)]));
            assert_eq!(r.status, 401, "{}", r.body);
            assert_eq!(code(&r), "pin_needs_t_proofs");
            assert!(!c.vaults_dir.join(hex(&v.id)).exists());
        }

        #[test]
        fn a_bundle_of_the_wrong_shape_is_refused_before_the_count() {
            let v = vault(2, 3);
            let (st, c) = (HelperState::new(), coordinator("shape", &v));
            let good = [proof(&v, 1, &READ_KEY), proof(&v, 2, &READ_KEY)];
            let mut other_quorum: serde_json::Value =
                serde_json::from_slice(&body(&v, &good)).unwrap();
            other_quorum["threshold"] = json!(3);
            let mut bad_hex: serde_json::Value = serde_json::from_slice(&body(&v, &good)).unwrap();
            bad_hex["pkp"] = json!("zz");
            let mut short_sig: serde_json::Value =
                serde_json::from_slice(&body(&v, &good)).unwrap();
            short_sig["proofs"][0]["sig"] = json!("abcd");
            let mut many: serde_json::Value = serde_json::from_slice(&body(&v, &good)).unwrap();
            many["proofs"] = json!(vec![good[0].clone(); 17]);
            for bad in [other_quorum, bad_hex, short_sig, many] {
                let r = post(&st, &c, bad.to_string().as_bytes());
                assert_eq!(r.status, 400, "{}", r.body);
                assert_eq!(code(&r), "bundle_invalid", "{}", r.body);
            }
            assert!(!c.vaults_dir.join(hex(&v.id)).exists());
        }

        /// At the shipped minimum, a key no vault can have is answered as such, before the creation
        /// gate reads the bundle: not as a package that is not well formed, which is what the
        /// count said before #590. No vault folder is created.
        #[test]
        fn at_the_shipped_minimum_a_key_no_vault_can_have_is_named_before_the_bundle() {
            with_creation_min(MIN_CREATION, || {
                let v = vault(2, 3);
                let (st, c) = (HelperState::new(), coordinator("odd-key", &v));
                let good = [proof(&v, 1, &READ_KEY), proof(&v, 2, &READ_KEY)];
                let mut odd = v.id;
                odd[31] |= 0x80;
                let mut b: serde_json::Value = serde_json::from_slice(&body(&v, &good)).unwrap();
                b["cp"] = json!(MIN_CREATION);
                b["group_key"] = json!(hex(&odd));
                let r = post(&st, &c, b.to_string().as_bytes());
                assert_eq!(r.status, 400, "{}", r.body);
                assert_ne!(code(&r), "bundle_invalid", "{}", r.body);
                assert!(r.body.contains("not a valid vault key"), "{}", r.body);
                assert!(!c.vaults_dir.join(hex(&odd)).exists());
                assert!(!st.contains(&hex(&odd)));
            });
        }

        #[test]
        fn the_same_bundle_again_is_200_and_writes_nothing() {
            let v = vault(2, 3);
            let (st, c) = (HelperState::new(), coordinator("again", &v));
            let b = body(&v, &[proof(&v, 1, &READ_KEY), proof(&v, 2, &READ_KEY)]);
            assert_eq!(post(&st, &c, &b).status, 200);
            let dir = c.vaults_dir.join(hex(&v.id));
            let files = ["read-key.json", "creation-pin.json", "device-keys.json"];
            let before: Vec<_> = files
                .iter()
                .map(|f| std::fs::read(dir.join(f)).unwrap())
                .collect();
            // Another member's bundle: the same package and key, other proofs.
            let other = body(&v, &[proof(&v, 3, &READ_KEY), proof(&v, 1, &READ_KEY)]);
            let r = post(&st, &c, &other);
            assert_eq!(r.status, 200, "{}", r.body);
            let after: Vec<_> = files
                .iter()
                .map(|f| std::fs::read(dir.join(f)).unwrap())
                .collect();
            assert_eq!(before, after);
        }

        #[test]
        fn a_pinned_vault_refuses_another_key_or_too_few_proofs_as_a_conflict() {
            let v = vault(2, 3);
            let (st, c) = (HelperState::new(), coordinator("differs", &v));
            let b = body(&v, &[proof(&v, 1, &READ_KEY), proof(&v, 2, &READ_KEY)]);
            assert_eq!(post(&st, &c, &b).status, 200);
            let other_key = [9u8; 32];
            let other = body(&v, &[proof(&v, 1, &other_key), proof(&v, 2, &other_key)]);
            for bad in [other, body(&v, &[proof(&v, 1, &READ_KEY)])] {
                let r = post(&st, &c, &bad);
                assert_eq!(r.status, 409, "{}", r.body);
                assert_eq!(code(&r), "pin_package_differs");
            }
        }

        #[test]
        fn a_known_legacy_key_with_a_bundle_is_409_not_the_stored_vault() {
            let v = vault(2, 3);
            let (st, c) = (HelperState::new(), coordinator("legacy", &v));
            let legacy = json!({"group_key": hex(&v.id), "threshold": 2, "total": 3, "cp": 2});
            assert_eq!(post(&st, &c, legacy.to_string().as_bytes()).status, 200);
            let r = post(
                &st,
                &c,
                &body(&v, &[proof(&v, 1, &READ_KEY), proof(&v, 2, &READ_KEY)]),
            );
            assert_eq!(r.status, 409, "{}", r.body);
            assert_eq!(code(&r), "pin_package_differs");
        }

        #[test]
        fn two_hashes_each_with_t_seats_is_a_split() {
            let v = vault(2, 4);
            let other_key = [9u8; 32];
            let (st, c) = (HelperState::new(), coordinator("split", &v));
            let b = body(
                &v,
                &[
                    proof(&v, 1, &READ_KEY),
                    proof(&v, 2, &READ_KEY),
                    proof(&v, 3, &other_key),
                    proof(&v, 4, &other_key),
                ],
            );
            let r = post(&st, &c, &b);
            assert_eq!(r.status, 409, "{}", r.body);
            assert_eq!(code(&r), "pin_read_key_split");
        }

        #[test]
        fn an_address_the_key_does_not_derive_answers_address_mismatch_and_leaves_nothing() {
            let v = vault(2, 3);
            let (st, c) = (HelperState::new(), coordinator("mismatch", &v));
            let sign = c.zcash_sign.clone();
            let text = std::fs::read_to_string(&sign).unwrap();
            std::fs::write(&sign, swap_address(&text)).unwrap();
            let r = post(
                &st,
                &c,
                &body(&v, &[proof(&v, 1, &READ_KEY), proof(&v, 2, &READ_KEY)]),
            );
            assert_eq!(r.status, 502, "{}", r.body);
            assert_eq!(code(&r), "address_mismatch", "{}", r.body);
            assert!(!c.vaults_dir.join(hex(&v.id)).join("wallet").exists());
        }

        fn pinned(name: &str) -> (Vault, HelperState, HelperConfig, String) {
            let v = vault(2, 3);
            let (st, c) = (HelperState::new(), coordinator(name, &v));
            let r = post(
                &st,
                &c,
                &body(&v, &[proof(&v, 1, &READ_KEY), proof(&v, 2, &READ_KEY)]),
            );
            assert_eq!(r.status, 200, "{}", r.body);
            let id = hex(&v.id);
            (v, st, c, id)
        }
        /// A protocol-3 vault a failure left closed: registered, no pin.
        fn closed(name: &str) -> (Vault, HelperState, HelperConfig, String) {
            let v = vault(2, 3);
            let (st, c) = (HelperState::new(), coordinator(name, &v));
            let id = hex(&v.id);
            let reg = orchestrator::helper::register_vault(&c, &id, "v", 2, 3, Some(3)).unwrap();
            st.insert(reg);
            (v, st, c, id)
        }
        fn token() -> String {
            hex(&READ_KEY)
        }
        fn with(
            st: &HelperState,
            c: &HelperConfig,
            m: &Method,
            path: &str,
            b: &[u8],
            t: Option<&str>,
        ) -> Resp {
            handle_with_token(st, c, m, path, b, t)
        }
        fn readkey(
            st: &HelperState,
            c: &HelperConfig,
            id: &str,
            key: &str,
            t: Option<&str>,
        ) -> Resp {
            let b = json!({"group_key": id, "read_key": key}).to_string();
            with(st, c, &Method::Post, "/api/vault/readkey", b.as_bytes(), t)
        }
        fn devicekey(
            st: &HelperState,
            c: &HelperConfig,
            b: serde_json::Value,
            t: Option<&str>,
        ) -> Resp {
            with(
                st,
                c,
                &Method::Post,
                "/api/vault/devicekey",
                b.to_string().as_bytes(),
                t,
            )
        }
        fn device_body(
            v: &Vault,
            seat: u16,
            proof: Option<serde_json::Value>,
        ) -> serde_json::Value {
            let mut b = json!({
                "group_key": hex(&v.id),
                "device_pub": hex(&comms(seat)),
                "seat": seat,
                "write_pub": hex(&write(seat)),
            });
            if let Some(p) = proof {
                b["proof"] = p;
            }
            b
        }

        #[test]
        fn readkey_answers_by_the_vaults_state() {
            let (_v, st, c, id) = pinned("rk-pinned");
            assert_eq!(readkey(&st, &c, &id, &token(), None).status, 200);
            let other = readkey(&st, &c, &id, &"cd".repeat(32), Some(&token()));
            assert_eq!(other.status, 409, "{}", other.body);
            assert_eq!(code(&other), "read_key_pinned");
            let reg = st.get(&id).unwrap();
            assert!(
                read_authorized(&c.vaults_dir, &reg, Some(&token())),
                "and nothing changed"
            );

            let (_v, st, c, id) = closed("rk-closed");
            let r = readkey(&st, &c, &id, &token(), None);
            assert_eq!(r.status, 401, "{}", r.body);
            assert_eq!(code(&r), "vault_closed");
        }

        #[test]
        fn a_first_read_key_on_an_older_vault_is_refused_to_anyone() {
            let v = vault(2, 3);
            let (st, c) = (HelperState::new(), coordinator("rk-first", &v));
            let legacy = json!({"group_key": hex(&v.id), "threshold": 2, "total": 3, "cp": 2});
            assert_eq!(post(&st, &c, legacy.to_string().as_bytes()).status, 200);
            let r = readkey(&st, &c, &hex(&v.id), &token(), None);
            assert_eq!(r.status, 401, "{}", r.body);
            assert_eq!(code(&r), "read_key_needs_proof");
            assert!(!c.vaults_dir.join(hex(&v.id)).join("read-key.json").exists());
        }

        #[test]
        fn a_key_file_that_cannot_be_read_answers_so_at_readkey_and_devicekey() {
            let (v, st, c, id) = pinned("rk-bad");
            std::fs::write(c.vaults_dir.join(&id).join("read-key.json"), "{").unwrap();
            assert_eq!(readkey(&st, &c, &id, &token(), None).status, 503);
            assert_eq!(
                devicekey(&st, &c, device_body(&v, 1, None), Some(&token())).status,
                503
            );
        }

        #[test]
        fn devicekey_on_a_pinned_vault_takes_a_seat_only_with_its_own_proof() {
            let (v, st, c, _id) = pinned("dk");
            let without = devicekey(&st, &c, device_body(&v, 3, None), Some(&token()));
            assert_eq!(without.status, 401, "{}", without.body);
            assert_eq!(code(&without), "seat_needs_proof");
            let added = devicekey(
                &st,
                &c,
                device_body(&v, 3, Some(proof(&v, 3, &READ_KEY))),
                None,
            );
            assert_eq!(added.status, 200, "{}", added.body);
            assert!(added.body.contains("\"added\":true"), "{}", added.body);
            let again = devicekey(&st, &c, device_body(&v, 1, None), Some(&token()));
            assert_eq!(again.status, 200, "{}", again.body);
            assert!(again.body.contains("\"added\":false"), "{}", again.body);

            let mut other = device_body(&v, 1, None);
            other["device_pub"] = json!(hex(&comms(9)));
            let bound = devicekey(&st, &c, other, Some(&token()));
            assert_eq!(bound.status, 409, "{}", bound.body);
            assert_eq!(code(&bound), "seat_bound");

            let mut only = device_body(&v, 3, None);
            only.as_object_mut().unwrap().remove("seat");
            only.as_object_mut().unwrap().remove("write_pub");
            let comms_only = devicekey(&st, &c, only, Some(&token()));
            assert_eq!(comms_only.status, 401, "{}", comms_only.body);
            assert_eq!(code(&comms_only), "seat_needs_proof");
        }

        #[test]
        fn a_malformed_proof_is_refused_as_a_request() {
            let (v, st, c, _id) = pinned("dk-shape");
            let mut p = proof(&v, 3, &READ_KEY);
            p["sig"] = json!("abcd");
            let r = devicekey(&st, &c, device_body(&v, 3, Some(p)), None);
            assert_eq!(r.status, 400, "{}", r.body);
        }

        #[test]
        fn a_closed_vault_refuses_reads_the_ufvk_devices_and_the_roster() {
            let (v, st, c, id) = closed("closed-all");
            let t = Some(token());
            let t = t.as_deref();
            let ufvk = with(
                &st,
                &c,
                &Method::Get,
                &format!("/api/vault/ufvk?vault={id}"),
                b"",
                t,
            );
            assert_eq!(ufvk.status, 401, "{}", ufvk.body);
            assert_eq!(code(&ufvk), "vault_closed");
            let read = with(
                &st,
                &c,
                &Method::Get,
                &format!("/api/vault/members?vault={id}"),
                b"",
                t,
            );
            assert_eq!(read.status, 401, "{}", read.body);
            let dk = devicekey(
                &st,
                &c,
                device_body(&v, 1, Some(proof(&v, 1, &READ_KEY))),
                t,
            );
            assert_eq!(dk.status, 401, "{}", dk.body);
            assert_eq!(code(&dk), "vault_closed");
            let names = json!({"vault": id, "names": ["a", "b", "c"]}).to_string();
            let roster = with(
                &st,
                &c,
                &Method::Post,
                "/api/vault/members",
                names.as_bytes(),
                t,
            );
            assert_eq!(roster.status, 401, "{}", roster.body);
        }

        /// H-I3: no records is no gate on an older vault, and is not on a protocol-3 one.
        #[test]
        fn every_write_on_a_closed_vault_is_refused() {
            let (_v, st, c, id) = closed("closed-writes");
            a_ready_proposal(&c.vaults_dir, &id);
            let proposal = json!({"vault": id, "to": "u1x", "amount_zat": 1000, "proposer": "a"});
            let writes: [(&str, serde_json::Value); 6] = [
                ("/api/vault/proposals", proposal),
                (
                    "/api/vault/proposals/p1/send",
                    json!({"vault": id, "relay_base": TEST_RELAY, "room": "0123456789abcdef0123456789abcdef", "dry_run": false}),
                ),
                (
                    "/api/vault/payroll",
                    json!({"vault": id, "proposer": "a", "lines": [{"to": "u1x", "amount_zat": 1000, "label": "x", "memo": ""}]}),
                ),
                (
                    "/api/vault/proposals/p1/approve",
                    json!({"vault": id, "member": "a"}),
                ),
                (
                    "/api/vault/proposals/p1/refuse",
                    json!({"vault": id, "member": "a"}),
                ),
                (
                    "/api/vault/members/rename",
                    json!({"vault": id, "old": "a", "new": "b"}),
                ),
            ];
            for (path, b) in writes {
                let r = with(
                    &st,
                    &c,
                    &Method::Post,
                    path,
                    b.to_string().as_bytes(),
                    Some(&token()),
                );
                assert_eq!(r.status, 401, "{path}: {}", r.body);
                assert_eq!(code(&r), "vault_closed", "{path}: {}", r.body);
            }
            let proposals = c.vaults_dir.join(&id).join("proposals");
            let held: Vec<_> = std::fs::read_dir(&proposals).unwrap().flatten().collect();
            assert_eq!(held.len(), 1, "nothing new was written");
        }

        #[test]
        fn a_pinned_vault_that_lost_its_records_refuses_writes_instead_of_opening() {
            let (_v, st, c, id) = pinned("no-records");
            std::fs::remove_file(c.vaults_dir.join(&id).join("device-keys.json")).unwrap();
            let b = json!({"vault": id, "old": "a", "new": "b"}).to_string();
            let r = with(
                &st,
                &c,
                &Method::Post,
                "/api/vault/members/rename",
                b.as_bytes(),
                Some(&token()),
            );
            assert_eq!(r.status, 503, "{}", r.body);
        }

        #[test]
        fn the_ufvk_of_a_pinned_vault_needs_the_read_key_and_never_goes_out_in_the_clear() {
            let (_v, st, c, id) = pinned("ufvk");
            let path = format!("/api/vault/ufvk?vault={id}");
            let refused = with(&st, &c, &Method::Get, &path, b"", None);
            assert_eq!(refused.status, 401, "{}", refused.body);
            let sealed = with(&st, &c, &Method::Get, &path, b"", Some(&token()));
            assert_eq!(sealed.status, 200, "{}", sealed.body);
            assert!(sealed.body.contains("boxes"), "{}", sealed.body);
            assert!(!sealed.body.contains("uview"), "{}", sealed.body);
            // The kind the route wrote is the registry's produced version of the answer family.
            let j: serde_json::Value = serde_json::from_str(&sealed.body).unwrap();
            let kind = j["kind"].as_str().unwrap();
            assert_eq!(
                konclave_seal::formats::parse_kind(kind),
                konclave_seal::formats::Kind::Known {
                    family: konclave_seal::formats::Family::UfvkAnswer,
                    version: 1
                }
            );

            std::fs::remove_file(c.vaults_dir.join(&id).join("device-keys.json")).unwrap();
            let none = with(&st, &c, &Method::Get, &path, b"", Some(&token()));
            assert_eq!(none.status, 503, "{}", none.body);
            assert!(!none.body.contains("uview"), "{}", none.body);
        }

        #[test]
        fn get_vault_reports_state_and_digest_in_all_three_answers() {
            let (v, st, c, id) = pinned("state");
            let got = handle(
                &st,
                &c,
                &Method::Get,
                &format!("/api/vault?vault={id}"),
                b"",
            );
            let j: serde_json::Value = serde_json::from_str(&got.body).unwrap();
            assert_eq!(j["vault"]["state"], "pinned", "{}", got.body);
            assert_eq!(j["vault"]["pkp_digest"], hex(&v.pkp.digest()));
            let again = post(
                &st,
                &c,
                &body(&v, &[proof(&v, 1, &READ_KEY), proof(&v, 2, &READ_KEY)]),
            );
            let j: serde_json::Value = serde_json::from_str(&again.body).unwrap();
            assert_eq!(j["state"], "pinned", "{}", again.body);

            let (_v, st, c, id) = closed("state-closed");
            let got = handle(
                &st,
                &c,
                &Method::Get,
                &format!("/api/vault?vault={id}"),
                b"",
            );
            let j: serde_json::Value = serde_json::from_str(&got.body).unwrap();
            assert_eq!(j["vault"]["state"], "closed", "{}", got.body);

            let v = vault(2, 3);
            let (st, c) = (HelperState::new(), coordinator("state-legacy", &v));
            let legacy = json!({"group_key": hex(&v.id), "threshold": 2, "total": 3, "cp": 2});
            let r = post(&st, &c, legacy.to_string().as_bytes());
            let j: serde_json::Value = serde_json::from_str(&r.body).unwrap();
            assert_eq!(j["state"], "legacy", "{}", r.body);
        }

        /// The arms map and decide nothing: each door has one production caller, in the orchestrator.
        #[test]
        fn the_coordinator_reaches_the_read_key_and_devices_only_through_their_doors() {
            let source = production_source();
            for call in [
                ["register", "_device("].concat(),
                ["set_read", "_key("].concat(),
            ] {
                assert!(!source.contains(call.as_str()), "{call} in the coordinator");
            }
            for door in [
                ["offer_read", "_key("].concat(),
                ["offer", "_device("].concat(),
            ] {
                assert_eq!(source.matches(door.as_str()).count(), 1, "{door}");
            }
        }

        #[test]
        fn one_members_roster_cannot_freeze_the_others() {
            let (_v, st, c, id) = pinned("roster");
            let t = token();
            for names in [
                json!(["mallory"]),
                json!(["a", "b", "c", "d"]),
                json!(["a", "a", "b"]),
                json!(["a", " a ", "b"]),
                json!(["a", "", "b"]),
                json!(["a", "   ", "b"]),
            ] {
                let b = json!({"vault": id, "names": names}).to_string();
                let r = with(
                    &st,
                    &c,
                    &Method::Post,
                    "/api/vault/members",
                    b.as_bytes(),
                    Some(&t),
                );
                assert_eq!(r.status, 400, "{names}: {}", r.body);
                assert_eq!(code(&r), "roster_invalid");
                assert!(!c.vaults_dir.join(&id).join("members.json").exists());
            }
            let b = json!({"vault": id, "names": ["a", "b", "c"]}).to_string();
            let r = with(
                &st,
                &c,
                &Method::Post,
                "/api/vault/members",
                b.as_bytes(),
                Some(&t),
            );
            assert_eq!(r.status, 200, "{}", r.body);
        }

        #[test]
        fn a_bundle_that_does_not_count_spends_no_allowance() {
            let v = vault(2, 3);
            let (st, limits) = (HelperState::new(), admission::Limits::new());
            let one = body(&v, &[proof(&v, 1, &READ_KEY)]);
            let empty = body(&v, &[]);
            for _ in 0..40 {
                for b in [&one, &empty] {
                    assert!(new_vault_refusal(
                        &limits,
                        &st,
                        &CLIENT,
                        &Method::Post,
                        "/api/vault",
                        b,
                        0
                    )
                    .is_none());
                }
            }
            // Bundles that count do spend it: the allowance is five new vaults an hour.
            for n in 0..5 {
                let w = vault(2, 2);
                let b = body(&w, &[proof(&w, 1, &READ_KEY), proof(&w, 2, &READ_KEY)]);
                assert!(
                    new_vault_refusal(&limits, &st, &CLIENT, &Method::Post, "/api/vault", &b, 0)
                        .is_none(),
                    "{n}"
                );
            }
            let w = vault(2, 2);
            let b = body(&w, &[proof(&w, 1, &READ_KEY), proof(&w, 2, &READ_KEY)]);
            assert!(
                new_vault_refusal(&limits, &st, &CLIENT, &Method::Post, "/api/vault", &b, 0)
                    .is_some()
            );
        }

        /// A bundle that does not count, for a vault nobody registered, is answered before
        /// admission with the handler's own answer: no allowance, no lock, nothing written.
        #[test]
        fn a_bundle_that_does_not_count_is_answered_before_admission() {
            let v = vault(2, 3);
            let (st, limits, locks) = (
                HelperState::new(),
                admission::Limits::new(),
                concurrency::VaultLocks::new(),
            );
            let c = cfg();
            let mut bad = proof(&v, 2, &READ_KEY);
            bad["sig"] = json!("00".repeat(64));
            for (b, status, want) in [
                (
                    body(&v, &[proof(&v, 1, &READ_KEY)]),
                    401,
                    "pin_needs_t_proofs",
                ),
                (
                    body(&v, &[proof(&v, 1, &READ_KEY), bad]),
                    401,
                    "pin_needs_t_proofs",
                ),
            ] {
                let r = serve(
                    &st,
                    &c,
                    &locks,
                    &limits,
                    &CLIENT,
                    0,
                    &Method::Post,
                    "/api/vault",
                    &b,
                    None,
                );
                assert_eq!(r.status, status, "{}", r.body);
                assert_eq!(code(&r), want);
                assert!(!st.contains(&hex(&v.id)));
                assert!(!c.vaults_dir.join(hex(&v.id)).exists());
            }
        }

        /// Through `serve` itself, not a copy of its flow: bundles that do not count, from one
        /// address, more of them than its allowance of new vaults, leave that allowance whole and
        /// no lock behind. One of them is a counting bundle whose group key is spelled in capitals,
        /// which the handler refuses, so admission must refuse it too (one count function).
        #[test]
        fn bundles_that_do_not_count_spend_no_allowance_and_take_no_lock() {
            let (st, limits, locks, c) = (
                HelperState::new(),
                admission::Limits::new(),
                concurrency::VaultLocks::new(),
                cfg(),
            );
            let mut bodies = Vec::new();
            for _ in 0..admission::NEW_VAULTS_MAX + 1 {
                let v = vault(2, 3);
                bodies.push(body(&v, &[proof(&v, 1, &READ_KEY)]));
            }
            let v = vault(2, 3);
            let good = body(&v, &[proof(&v, 1, &READ_KEY), proof(&v, 2, &READ_KEY)]);
            let lower = hex(&v.id);
            let upper = String::from_utf8(good)
                .unwrap()
                .replace(&lower, &lower.to_uppercase());
            bodies.push(upper.into_bytes());
            for b in &bodies {
                let r = serve(
                    &st,
                    &c,
                    &locks,
                    &limits,
                    &CLIENT,
                    0,
                    &Method::Post,
                    "/api/vault",
                    b,
                    None,
                );
                assert!(r.status >= 400, "{}", r.body);
            }
            assert_eq!(locks.held(), 0, "a refused registration kept a lock");
            for n in 0..admission::NEW_VAULTS_MAX {
                assert_eq!(
                    limits.new_vault(&CLIENT, &format!("{n:064x}"), 0),
                    Ok(()),
                    "the allowance was spent by bundles that did not count"
                );
            }
        }

        /// A registration as production takes it: `serve`, with its locks and its allowance.
        struct Door {
            locks: concurrency::VaultLocks,
            limits: admission::Limits,
        }
        impl Door {
            fn new() -> Self {
                Door {
                    locks: concurrency::VaultLocks::new(),
                    limits: admission::Limits::new(),
                }
            }
            fn post(&self, st: &HelperState, c: &HelperConfig, path: &str, b: &[u8]) -> Resp {
                serve(
                    st,
                    c,
                    &self.locks,
                    &self.limits,
                    &CLIENT,
                    T0,
                    &Method::Post,
                    path,
                    b,
                    None,
                )
            }
        }
        fn two_proofs(v: &Vault) -> Vec<u8> {
            body(v, &[proof(v, 1, &READ_KEY), proof(v, 2, &READ_KEY)])
        }
        /// The shape is the message: every released app picks its own sentence from
        /// `update_required` and shows none of the coordinator's words.
        fn assert_creation_closed(r: &Resp) {
            assert_eq!(r.status, 403, "{}", r.body);
            let j: serde_json::Value = serde_json::from_str(&r.body).unwrap();
            assert_eq!(j["update_required"], true, "{}", r.body);
            assert_eq!(j["code"], "creation_closed", "{}", r.body);
            assert_eq!(j["min_creation"], 5, "{}", r.body);
        }

        #[test]
        fn a_closed_coordinator_creates_no_vault_and_leaves_no_trace() {
            let v = vault(2, 3);
            let (st, c) = (HelperState::new(), coordinator("cc-new", &v));
            let id = hex(&v.id);
            let door = Door::new();
            let bare = json!({"group_key": id, "threshold": 2, "total": 3, "cp": 2}).to_string();
            // A bundle that would not count: refused for the closing, so it was not counted.
            let short = body(&v, &[proof(&v, 1, &READ_KEY)]);
            with_creation_closed(|| {
                for _ in 0..admission::NEW_VAULTS_MAX * 3 {
                    for b in [&two_proofs(&v)[..], bare.as_bytes(), &short] {
                        assert_creation_closed(&door.post(&st, &c, "/api/vault", b));
                    }
                }
                // The handler refuses by itself too, for a caller that did not come through `serve`.
                assert_creation_closed(&post(&st, &c, &two_proofs(&v)));
                assert_creation_closed(&post(&st, &c, bare.as_bytes()));
            });
            assert!(!st.contains(&id));
            assert!(!c.vaults_dir.join(&id).exists(), "something was written");
            assert!(door.locks.is_empty(), "a refused creation was given a lock");
            // Open again, the same sender still has its allowance and the vault is created.
            let r = door.post(&st, &c, "/api/vault", &two_proofs(&v));
            assert_eq!(r.status, 200, "{}", r.body);
        }

        /// The risk of the whole change: a repeated registration of a vault that exists succeeds.
        #[test]
        fn a_closed_coordinator_still_takes_the_registration_of_a_vault_it_has() {
            let v = vault(2, 3);
            let (st, c) = (HelperState::new(), coordinator("cc-known", &v));
            let id = hex(&v.id);
            let door = Door::new();
            let first = door.post(&st, &c, "/api/vault", &two_proofs(&v));
            assert_eq!(first.status, 200, "{}", first.body);
            let other_seats = body(&v, &[proof(&v, 2, &READ_KEY), proof(&v, 3, &READ_KEY)]);
            with_creation_closed(|| {
                for b in [two_proofs(&v), other_seats] {
                    let again = door.post(&st, &c, "/api/vault", &b);
                    assert_eq!(again.status, 200, "{}", again.body);
                    assert_eq!(again.body, first.body);
                }
                // On disk and not in memory (a restart that skipped it): still not a creation.
                let restarted = HelperState::new();
                let again = door.post(&restarted, &c, "/api/vault", &two_proofs(&v));
                assert_eq!(again.status, 200, "{}", again.body);
                assert!(restarted.contains(&id));
            });
        }

        /// A vault of the earlier protocols, which registers with no bundle.
        #[test]
        fn a_closed_coordinator_still_answers_an_older_vault_that_registers_again() {
            let v = vault(2, 3);
            let (st, c) = (HelperState::new(), coordinator("cc-older", &v));
            let id = hex(&v.id);
            let door = Door::new();
            let b = json!({"group_key": id, "threshold": 2, "total": 3, "cp": 2}).to_string();
            let first = door.post(&st, &c, "/api/vault", b.as_bytes());
            assert_eq!(first.status, 200, "{}", first.body);
            with_creation_closed(|| {
                for st in [&st, &HelperState::new()] {
                    let again = door.post(st, &c, "/api/vault", b.as_bytes());
                    assert_eq!(again.status, 200, "{}", again.body);
                    assert_eq!(again.body, first.body);
                }
            });
        }

        #[test]
        fn a_closed_coordinator_still_finishes_a_vault_left_without_its_pin() {
            for in_memory in [true, false] {
                let (v, mut st, c, id) = closed(&format!("cc-unpinned-{in_memory}"));
                if !in_memory {
                    st = HelperState::new();
                }
                with_creation_closed(|| {
                    let r = Door::new().post(&st, &c, "/api/vault", &two_proofs(&v));
                    assert_eq!(r.status, 200, "{}", r.body);
                });
                let reg = st.get(&id).expect("served");
                assert!(read_authorized(&c.vaults_dir, &reg, Some(&token())));
            }
        }

        /// A vault retired (its directory moved) while the process still remembers it: a repeated
        /// registration would mint a second identity for the same key.
        #[test]
        fn a_closed_coordinator_does_not_create_again_a_vault_whose_folder_was_moved() {
            let v = vault(2, 3);
            let (st, c) = (HelperState::new(), coordinator("cc-moved", &v));
            let dir = c.vaults_dir.join(hex(&v.id));
            let door = Door::new();
            let r = door.post(&st, &c, "/api/vault", &two_proofs(&v));
            assert_eq!(r.status, 200, "{}", r.body);
            std::fs::rename(&dir, dir.with_extension("retired")).unwrap();
            with_creation_closed(|| {
                // Served from memory: a vault that exists, so the answer is the operator's.
                for r in [
                    door.post(&st, &c, "/api/vault", &two_proofs(&v)),
                    post(&st, &c, &two_proofs(&v)),
                ] {
                    assert_eq!(r.status, 503, "{}", r.body);
                    assert_eq!(code(&r), "vault_unreadable");
                }
                // After a restart nothing here tells it from a vault that never existed.
                let restarted = HelperState::new();
                assert_creation_closed(&door.post(&restarted, &c, "/api/vault", &two_proofs(&v)));
            });
            assert!(!dir.exists(), "a second vault was written");
        }

        /// A device this vault never saw writes its key through its own route, not this one.
        #[test]
        fn a_closed_coordinator_still_takes_a_device_it_never_saw() {
            // Seat 3 was in no bundle, so it brings its own certificate.
            let (v, st, c, _id) = pinned("cc-device");
            let b = device_body(&v, 3, Some(proof(&v, 3, &READ_KEY)));
            with_creation_closed(|| {
                let r = devicekey(&st, &c, b.clone(), Some(&token()));
                assert_eq!(r.status, 200, "{}", r.body);
                let again = devicekey(&st, &c, b, Some(&token()));
                assert_eq!(again.status, 200, "{}", again.body);
            });
        }

        /// Damage on disk keeps its own answer: "update the app" would send the member away from a
        /// vault that needs repair.
        #[test]
        fn a_closed_coordinator_does_not_call_a_damaged_vault_a_new_one() {
            let v = vault(2, 3);
            let id = hex(&v.id);
            for (name, damage) in [("cc-cut", "registration.json"), ("cc-orphan", "wallet/x")] {
                let c = coordinator(name, &v);
                let at = c.vaults_dir.join(&id).join(damage);
                std::fs::create_dir_all(at.parent().unwrap()).unwrap();
                std::fs::write(&at, "{cut").unwrap();
                let st = HelperState::new();
                let ask = || Door::new().post(&st, &c, "/api/vault", &two_proofs(&v));
                let shut = with_creation_closed(ask);
                assert_eq!(shut.status, 503, "{name}: {}", shut.body);
                let held = std::fs::read_dir(c.vaults_dir.join(&id)).unwrap().count();
                assert_eq!(held, 1, "{name}: something was written");
                let open = ask();
                assert_eq!(open.status, 503, "{name}: {}", open.body);
                assert_eq!(code(&shut), "vault_unreadable", "{name}");
                // A record that cannot be read is answered as it is with creation open. A wallet with
                // no record is not: open answers the operator's code, which no released app words.
                if damage == "registration.json" {
                    assert_eq!(shut.body, open.body, "{name}");
                } else {
                    assert_eq!(code(&open), "registration_cleanup_failed", "{name}");
                }
            }
        }

        // The coordinator as it ships: creation closed AND the minimum at `MIN_CREATION`. The tests
        // above run at a minimum of 0, where every body reaches the question the closing asks.

        fn as_shipped<T>(f: impl FnOnce() -> T) -> T {
            with_creation_min(MIN_CREATION, || with_creation_closed(f))
        }
        fn two_proofs_at(v: &Vault, cp: u32) -> Vec<u8> {
            let p = |seat| proof_at(v, seat, &READ_KEY, cp);
            body_at(v, &[p(1), p(2)], cp)
        }
        /// A registration of protocol `cp` as the app of that time sent it.
        fn registration_of(v: &Vault, cp: Option<u32>) -> Vec<u8> {
            match cp {
                Some(cp) if cp >= 3 => two_proofs_at(v, cp),
                _ => {
                    let mut b = json!({"group_key": hex(&v.id), "threshold": 2, "total": 3});
                    if let Some(cp) = cp {
                        b["cp"] = json!(cp);
                    }
                    b.to_string().into_bytes()
                }
            }
        }

        #[test]
        fn as_shipped_a_vault_it_has_registers_again() {
            let v = vault(2, 3);
            let (st, c) = (HelperState::new(), coordinator("cc-ship-known", &v));
            let door = Door::new();
            let first = door.post(&st, &c, "/api/vault", &two_proofs_at(&v, 4));
            assert_eq!(first.status, 200, "{}", first.body);
            let p = |seat| proof_at(&v, seat, &READ_KEY, 4);
            let other_seats = body_at(&v, &[p(2), p(3)], 4);
            as_shipped(|| {
                for st in [&st, &HelperState::new()] {
                    for b in [&two_proofs_at(&v, 4), &other_seats] {
                        let again = door.post(st, &c, "/api/vault", b);
                        assert_eq!(again.status, 200, "{}", again.body);
                        assert_eq!(again.body, first.body);
                    }
                }
            });
        }

        #[test]
        fn as_shipped_a_vault_left_without_its_pin_is_finished() {
            for in_memory in [true, false] {
                let v = vault(2, 3);
                let id = hex(&v.id);
                let c = coordinator(&format!("cc-ship-unpinned-{in_memory}"), &v);
                let reg =
                    orchestrator::helper::register_vault(&c, &id, "v", 2, 3, Some(4)).unwrap();
                let st = HelperState::new();
                if in_memory {
                    st.insert(reg);
                }
                as_shipped(|| {
                    let r = Door::new().post(&st, &c, "/api/vault", &two_proofs_at(&v, 4));
                    assert_eq!(r.status, 200, "{}", r.body);
                });
                let reg = st.get(&id).expect("served");
                assert!(read_authorized(&c.vaults_dir, &reg, Some(&token())));
            }
        }

        /// A vault of an earlier protocol that exists: closing creation changes nothing it is told.
        #[test]
        fn as_shipped_an_older_vault_gets_the_answer_it_had_before_the_closing() {
            for cp in [None, Some(1), Some(2), Some(3)] {
                let v = vault(2, 3);
                let (st, c) = (HelperState::new(), coordinator("cc-ship-older", &v));
                let b = registration_of(&v, cp);
                let door = Door::new();
                let first = door.post(&st, &c, "/api/vault", &b);
                assert_eq!(first.status, 200, "{cp:?}: {}", first.body);
                for st in [&st, &HelperState::new()] {
                    let ask = || door.post(st, &c, "/api/vault", &b);
                    let open = with_creation_min(MIN_CREATION, ask);
                    let shut = as_shipped(ask);
                    assert_eq!(open.body, creation_refusal_body(MIN_CREATION).to_string());
                    assert_eq!((shut.status, shut.body), (open.status, open.body), "{cp:?}");
                }
            }
        }

        /// "Update the app" is no way forward for a vault this coordinator does not hold, whatever
        /// protocol the registration declares and whatever else is wrong with it.
        #[test]
        fn as_shipped_a_vault_it_does_not_have_is_told_that_creation_is_closed() {
            let v = vault(2, 3);
            let (st, c) = (HelperState::new(), coordinator("cc-ship-new", &v));
            let id = hex(&v.id);
            let door = Door::new();
            let mut asked: Vec<Vec<u8>> = [None, Some(1), Some(2), Some(3), Some(4), Some(5)]
                .map(|cp| registration_of(&v, cp))
                .to_vec();
            for cp in [3, 4] {
                asked.push(
                    json!({"group_key": id, "threshold": 2, "total": 3, "cp": cp})
                        .to_string()
                        .into_bytes(),
                );
                asked.push(body_at(&v, &[proof_at(&v, 1, &READ_KEY, cp)], cp));
            }
            as_shipped(|| {
                for b in &asked {
                    assert_creation_closed(&door.post(&st, &c, "/api/vault", b));
                    assert_creation_closed(&post(&st, &c, b));
                }
            });
            assert!(!st.contains(&id));
            assert!(!c.vaults_dir.join(&id).exists(), "something was written");
            assert!(door.locks.is_empty(), "a refused creation was given a lock");
        }

        /// Records with no registration beside them are what is left of a vault, not a new one.
        #[test]
        fn as_shipped_records_without_a_registration_are_the_operators() {
            let v = vault(2, 3);
            let id = hex(&v.id);
            let ask = |c: &HelperConfig| {
                as_shipped(|| {
                    Door::new().post(&HelperState::new(), c, "/api/vault", &two_proofs_at(&v, 4))
                })
            };
            for (i, left) in [
                "creation-pin.json",
                "device-keys.json",
                "proposals/x",
                "wallet/keys.toml",
                "anything-else",
            ]
            .iter()
            .enumerate()
            {
                let c = coordinator(&format!("cc-ship-left-{i}"), &v);
                let at = c.vaults_dir.join(&id).join(left);
                std::fs::create_dir_all(at.parent().unwrap()).unwrap();
                std::fs::write(&at, "{}").unwrap();
                let r = ask(&c);
                assert_eq!(r.status, 503, "{left}: {}", r.body);
                assert_eq!(code(&r), "vault_unreadable", "{left}");
                let held = std::fs::read_dir(c.vaults_dir.join(&id)).unwrap().count();
                assert_eq!(held, 1, "{left}: something was written");
            }
            // The key file alone: closed is a first attempt that failed, any other form is a vault.
            for (name, form, status) in [
                ("closed", r#"{"v":1,"state":"closed"}"#.to_string(), 403),
                ("legacy", format!("\"{}\"", token()), 503),
                ("cut", "{cut".to_string(), 503),
            ] {
                let c = coordinator(&format!("cc-ship-key-{name}"), &v);
                let dir = c.vaults_dir.join(&id);
                std::fs::create_dir_all(dir.join("wallet.unpersisted-1")).unwrap();
                std::fs::write(dir.join("read-key.json"), form).unwrap();
                let r = ask(&c);
                assert_eq!(r.status, status, "{name}: {}", r.body);
            }
        }

        /// `serve` counts a registration once: one parse, one count. The handler's own count at
        /// the pin door is the second and last, and only for a bundle that counted.
        #[test]
        fn serve_counts_a_registration_once() {
            let src = include_str!("main.rs");
            let start = src.find("fn serve(").unwrap();
            let body = &src[start..start + src[start..].find("\nfn main()").unwrap()];
            assert_eq!(body.matches("count_new_registration(").count(), 1);
            assert_eq!(body.matches("read_registration(").count(), 1);
            assert!(!src.contains(&["registration_reaches", "_the_engine("].concat()));
        }

        /// The bound on counts running at once: the slots run out, and come back when released.
        #[test]
        fn counts_running_at_once_are_bounded() {
            let in_flight = std::sync::atomic::AtomicUsize::new(0);
            let a = take_count_slot(&in_flight, 2).expect("first");
            let _b = take_count_slot(&in_flight, 2).expect("second");
            assert!(
                take_count_slot(&in_flight, 2).is_none(),
                "the third waits for a slot"
            );
            drop(a);
            assert!(
                take_count_slot(&in_flight, 2).is_some(),
                "a released slot is free again"
            );
        }

        #[test]
        fn reads_and_the_roster_say_closed_and_unreadable_as_such() {
            let (_v, st, c, id) = closed("words-closed");
            let t = token();
            let names = json!({"vault": id, "names": ["a", "b", "c"]}).to_string();
            let read = with(
                &st,
                &c,
                &Method::Get,
                &format!("/api/vault/balance?vault={id}"),
                b"",
                Some(&t),
            );
            assert_eq!(
                (read.status, code(&read)),
                (401, "vault_closed".to_string()),
                "{}",
                read.body
            );
            let roster = with(
                &st,
                &c,
                &Method::Post,
                "/api/vault/members",
                names.as_bytes(),
                Some(&t),
            );
            assert_eq!(
                (roster.status, code(&roster)),
                (401, "vault_closed".to_string()),
                "{}",
                roster.body
            );

            let (_v, st, c, id) = pinned("words-bad");
            std::fs::write(c.vaults_dir.join(&id).join("read-key.json"), "{").unwrap();
            let names = json!({"vault": id, "names": ["a", "b", "c"]}).to_string();
            let read = with(
                &st,
                &c,
                &Method::Get,
                &format!("/api/vault/balance?vault={id}"),
                b"",
                Some(&t),
            );
            assert_eq!(read.status, 503, "{}", read.body);
            let ufvk = with(
                &st,
                &c,
                &Method::Get,
                &format!("/api/vault/ufvk?vault={id}"),
                b"",
                Some(&t),
            );
            assert_eq!(ufvk.status, 503, "{}", ufvk.body);
            let roster = with(
                &st,
                &c,
                &Method::Post,
                "/api/vault/members",
                names.as_bytes(),
                Some(&t),
            );
            assert_eq!(roster.status, 503, "{}", roster.body);
        }

        #[test]
        fn a_second_post_of_another_package_is_a_conflict() {
            let (v, st, c, id) = pinned("confirm");
            let pin = c.vaults_dir.join(&id).join("creation-pin.json");
            let mut record: serde_json::Value =
                serde_json::from_str(&std::fs::read_to_string(&pin).unwrap()).unwrap();
            record["pkp_digest"] = json!("00".repeat(32));
            std::fs::write(&pin, record.to_string()).unwrap();
            let again = post(
                &st,
                &c,
                &body(&v, &[proof(&v, 1, &READ_KEY), proof(&v, 2, &READ_KEY)]),
            );
            assert_eq!(again.status, 409, "{}", again.body);
        }

        #[test]
        fn the_digest_is_served_only_for_a_pinned_vault_and_only_as_worked_out() {
            let (v, st, c, id) = pinned("digest");
            let pin = c.vaults_dir.join(&id).join("creation-pin.json");
            let mut record: serde_json::Value =
                serde_json::from_str(&std::fs::read_to_string(&pin).unwrap()).unwrap();
            record["pkp_digest"] = json!("00".repeat(32));
            std::fs::write(&pin, record.to_string()).unwrap();
            let got = handle(
                &st,
                &c,
                &Method::Get,
                &format!("/api/vault?vault={id}"),
                b"",
            );
            let j: serde_json::Value = serde_json::from_str(&got.body).unwrap();
            assert_eq!(
                j["vault"]["pkp_digest"],
                hex(&v.pkp.digest()),
                "{}",
                got.body
            );

            let (_v, st, c, id) = closed("digest-closed");
            std::fs::write(
                c.vaults_dir.join(&id).join("creation-pin.json"),
                record.to_string(),
            )
            .unwrap();
            let got = handle(
                &st,
                &c,
                &Method::Get,
                &format!("/api/vault?vault={id}"),
                b"",
            );
            let j: serde_json::Value = serde_json::from_str(&got.body).unwrap();
            assert!(j["vault"]["pkp_digest"].is_null(), "{}", got.body);
        }

        #[test]
        fn an_unreadable_key_file_refuses_writes_as_damage_not_as_a_missing_signature() {
            let (_v, st, c, id) = pinned("gate-bad");
            std::fs::write(c.vaults_dir.join(&id).join("read-key.json"), "{").unwrap();
            let b = json!({"vault": id, "old": "a", "new": "b"}).to_string();
            let r = with(
                &st,
                &c,
                &Method::Post,
                "/api/vault/members/rename",
                b.as_bytes(),
                None,
            );
            assert_eq!(r.status, 503, "{}", r.body);
        }

        #[test]
        fn the_ufvk_is_sealed_only_to_seated_records() {
            let (_v, st, c, id) = pinned("ufvk-seats");
            let file = c.vaults_dir.join(&id).join("device-keys.json");
            let mut records: Vec<serde_json::Value> =
                serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
            let stranger = hex(&comms(9));
            records.push(json!({ "comms": stranger }));
            std::fs::write(&file, serde_json::to_string(&records).unwrap()).unwrap();
            let r = with(
                &st,
                &c,
                &Method::Get,
                &format!("/api/vault/ufvk?vault={id}"),
                b"",
                Some(&token()),
            );
            assert_eq!(r.status, 200, "{}", r.body);
            assert!(r.body.contains(&hex(&comms(1))), "{}", r.body);
            assert!(!r.body.contains(&stranger), "{}", r.body);
        }

        #[test]
        fn every_gated_read_of_a_pinned_vault_needs_the_read_key() {
            let (_v, st, c, id) = pinned("gated");
            for route in GATED_READS {
                let r = with(
                    &st,
                    &c,
                    &Method::Get,
                    &format!("{route}?vault={id}"),
                    b"",
                    None,
                );
                assert_eq!(r.status, 401, "{route}: {}", r.body);
                let wrong = "cd".repeat(32);
                let r = with(
                    &st,
                    &c,
                    &Method::Get,
                    &format!("{route}?vault={id}"),
                    b"",
                    Some(&wrong),
                );
                assert_eq!(r.status, 401, "{route}: {}", r.body);
            }
            assert!(GATED_READS.contains(&"/api/vault/ledger.csv"));
        }

        #[test]
        fn a_refused_second_bundle_leaves_the_pinned_files_as_they_were() {
            let (v, st, c, id) = pinned("files");
            let dir = c.vaults_dir.join(&id);
            let before = std::fs::read(dir.join("read-key.json")).unwrap();
            let other_key = [9u8; 32];
            let other = body(&v, &[proof(&v, 1, &other_key), proof(&v, 2, &other_key)]);
            assert_eq!(post(&st, &c, &other).status, 409);
            assert_eq!(std::fs::read(dir.join("read-key.json")).unwrap(), before);
        }

        #[test]
        fn an_unreadable_registration_gets_no_key_file_beside_it() {
            let v = vault(2, 3);
            let (st, c) = (HelperState::new(), coordinator("bad-reg", &v));
            let dir = c.vaults_dir.join(hex(&v.id));
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("registration.json"), "{cut").unwrap();
            let r = post(
                &st,
                &c,
                &body(&v, &[proof(&v, 1, &READ_KEY), proof(&v, 2, &READ_KEY)]),
            );
            assert_eq!(r.status, 503, "{}", r.body);
            assert!(!dir.join("read-key.json").exists());
            assert!(!st.contains(&hex(&v.id)));
        }

        #[test]
        fn a_pin_that_cannot_be_written_is_not_answered_as_done() {
            let v = vault(2, 3);
            let (st, c) = (HelperState::new(), coordinator("pin-fails", &v));
            let dir = c.vaults_dir.join(hex(&v.id));
            std::fs::create_dir_all(dir.join("creation-pin.json")).unwrap();
            let b = body(&v, &[proof(&v, 1, &READ_KEY), proof(&v, 2, &READ_KEY)]);
            let r = post(&st, &c, &b);
            assert_eq!(r.status, 500, "{}", r.body);
            assert!(!st.contains(&hex(&v.id)), "not served");
            std::fs::remove_dir_all(dir.join("creation-pin.json")).unwrap();
            assert_eq!(post(&st, &c, &b).status, 200, "the same bundle finishes it");
        }

        /// The engine's address with its last character changed, which no key derives.
        fn swap_address(script: &str) -> String {
            let from = script.find("address: \"").unwrap() + "address: \"".len();
            let to = from + script[from..].find('"').unwrap();
            // Not the character it already ends in, or this address is the right one.
            let other = if script[..to].ends_with('q') {
                'p'
            } else {
                'q'
            };
            format!(
                "{}{}{other}{}",
                &script[..from],
                &script[from..to - 1],
                &script[to..]
            )
        }
    }

    // ---- #575: tests from the test challenge, and the round-1 audit fixes ----------------------
    use orchestrator::helper::vote_basis;

    /// A 2-of-2 vault `vault` on disk (the count reads its gate from the registration), roster
    /// alice/bob unless `roster` says otherwise.
    fn t575_vault(
        st: &HelperState,
        dir: &std::path::Path,
        vault: &str,
        roster: &[&str],
        cp: Option<u32>,
    ) {
        seed(st, vault);
        let mut reg = st.get(vault).expect("seeded");
        reg.total = 2;
        reg.cp = cp;
        orchestrator::helper::save_registration(dir, &reg).expect("saved");
        st.insert(reg);
        let names: Vec<String> = roster.iter().map(|s| s.to_string()).collect();
        let _ = claim_members(dir, vault, &names);
    }

    fn t575_propose(st: &HelperState, c: &HelperConfig, vault: &str, extra: &str) -> Resp {
        handle(
            st,
            c,
            &Method::Post,
            "/api/vault/proposals",
            format!(
                r#"{{"vault":"{vault}","to":"{TESTNET_ORCHARD_UA}","amount_zat":1000,{extra}}}"#
            )
            .as_bytes(),
        )
    }

    fn t575_id(r: &Resp) -> String {
        serde_json::from_str::<serde_json::Value>(&r.body).expect("json")["id"]
            .as_str()
            .expect("an id")
            .to_string()
    }

    fn t575_listed(st: &HelperState, c: &HelperConfig, vault: &str, id: &str) -> serde_json::Value {
        let r = handle(
            st,
            c,
            &Method::Get,
            &format!("/api/vault/proposals?vault={vault}"),
            b"",
        );
        assert_eq!(r.status, 200, "{}", r.body);
        let v: serde_json::Value = serde_json::from_str(&r.body).expect("json");
        v["proposals"]
            .as_array()
            .expect("proposals")
            .iter()
            .find(|p| p["id"] == id)
            .cloned()
            .expect("the proposal is listed")
    }

    /// Race / design audit §5: votes cast while the gate was Open; a device registers before the
    /// next read. Every read (load, list, the send gate) now counts zero and the send is refused.
    #[test]
    fn t575_votes_cast_while_open_stop_counting_once_a_device_registers_and_the_send_is_refused() {
        use konclave_seal::WriteAction;
        let st = HelperState::new();
        let c = cfg();
        let dir = &c.vaults_dir;
        t575_vault(&st, dir, "race", &["alice", "bob"], None);
        let created = t575_propose(&st, &c, "race", r#""proposer":"bob""#);
        assert_eq!(created.status, 200, "{}", created.body);
        let id = t575_id(&created);
        let voted = handle(
            &st,
            &c,
            &Method::Post,
            &format!("/api/vault/proposals/{id}/approve"),
            br#"{"vault":"race","member":"alice"}"#,
        );
        assert_eq!(voted.status, 200, "{}", voted.body);
        let answered: serde_json::Value = serde_json::from_str(&voted.body).unwrap();
        assert_eq!(
            answered["state"], "ready",
            "open vault: both unsigned votes count"
        );
        assert_eq!(answered["approvals_counted"], 2);

        let sk = alice_registers_seat_one(dir, "race");

        assert_eq!(
            load_proposal(dir, "race", &id, now_unix()).unwrap().state,
            "pending"
        );
        let listed = t575_listed(&st, &c, "race", &id);
        assert_eq!(listed["approvals_counted"], 0, "{listed}");
        assert_eq!(listed["state"], "pending", "{listed}");
        let rows = listed["stances"].as_array().unwrap();
        assert!(rows.iter().all(|r| r["counted"] == false), "{listed}");
        // §8 insufficient quorum: the send gate reads the same count.
        let env = signed_as_seat_one(&sk, "race", WriteAction::Send, &id, "s1");
        let send = handle(
            &st,
            &c,
            &Method::Post,
            &format!("/api/vault/proposals/{id}/send"),
            format!(r#"{{"vault":"race","relay_base":"https://relay.test","room":"r","dry_run":false,{env}}}"#)
                .as_bytes(),
        );
        assert_eq!(send.status, 409, "{}", send.body);
    }

    /// §8 insufficient quorum with the issue's EXACT-name plant: the send gate answers 409 (the
    /// branch's own test stops at the vote answer and the load).
    #[test]
    fn t575_an_exact_name_plant_cannot_open_the_send() {
        use konclave_seal::WriteAction;
        let st = HelperState::new();
        let c = cfg();
        let dir = &c.vaults_dir;
        t575_vault(&st, dir, "exact2", &["alice", "bob"], None);
        let created = t575_propose(&st, &c, "exact2", r#""proposer":"bob""#);
        assert_eq!(created.status, 200, "{}", created.body);
        let id = t575_id(&created);
        let sk = alice_registers_seat_one(dir, "exact2");
        let env = signed_as_seat_one(&sk, "exact2", WriteAction::Approve, &id, "n1");
        let voted = handle(
            &st,
            &c,
            &Method::Post,
            &format!("/api/vault/proposals/{id}/approve"),
            format!(r#"{{"vault":"exact2","member":"alice",{env}}}"#).as_bytes(),
        );
        assert_eq!(voted.status, 200, "{}", voted.body);
        let env = signed_as_seat_one(&sk, "exact2", WriteAction::Send, &id, "n2");
        let send = handle(
            &st,
            &c,
            &Method::Post,
            &format!("/api/vault/proposals/{id}/send"),
            format!(r#"{{"vault":"exact2","relay_base":"https://relay.test","room":"r","dry_run":false,{env}}}"#)
                .as_bytes(),
        );
        assert_eq!(send.status, 409, "{}", send.body);
    }

    /// The proposer's approval on a gated vault counts, and carries the signed Propose it came
    /// with, taken from the authorized write (never invented).
    #[test]
    fn t575_a_signed_proposal_records_its_seat_and_proof_and_counts() {
        use konclave_seal::WriteAction;
        let st = HelperState::new();
        let c = cfg();
        let dir = &c.vaults_dir;
        t575_vault(&st, dir, "prop", &["alice", "bob"], None);
        let sk = alice_registers_seat_one(dir, "prop");
        let env = signed_as_seat_one(&sk, "prop", WriteAction::Propose, "alice", "p1");
        let created = t575_propose(&st, &c, "prop", &format!(r#""proposer":"alice",{env}"#));
        assert_eq!(created.status, 200, "{}", created.body);
        let v: serde_json::Value = serde_json::from_str(&created.body).unwrap();
        assert_eq!(v["approvals_counted"], 1, "{v}");
        assert_eq!(v["stances"][0]["counted"], true, "{v}");
        let p = load_proposal(dir, "prop", &t575_id(&created), now_unix()).unwrap();
        assert_eq!(p.votes.len(), 1);
        assert_eq!(p.votes[0].seat, 1);
        let proof = p.votes[0]
            .proof
            .as_ref()
            .expect("a proof from the authorized write");
        assert_eq!(proof.action, "propose");
        assert_eq!(proof.target, "alice");
        assert_eq!(proof.nonce, "p1");
        assert!(
            env.contains(&proof.sig),
            "the sig recorded is the one the device sent"
        );
    }

    /// A body that carries signed-write fields on an OPEN vault records no proof: a proof only ever
    /// comes from `Authorized`. Once a device registers, that vote does not count.
    #[test]
    fn t575_a_proof_is_never_taken_from_the_body() {
        let st = HelperState::new();
        let c = cfg();
        let dir = &c.vaults_dir;
        t575_vault(&st, dir, "body", &["alice", "bob"], None);
        let created = t575_propose(&st, &c, "body", r#""proposer":"bob""#);
        let id = t575_id(&created);
        let forged = format!("{:0128}", 7);
        let voted = handle(
            &st,
            &c,
            &Method::Post,
            &format!("/api/vault/proposals/{id}/approve"),
            format!(r#"{{"vault":"body","member":"alice","seat":1,"ts":1700000000000,"nonce":"zz","sig":"{forged}"}}"#)
                .as_bytes(),
        );
        assert_eq!(voted.status, 200, "{}", voted.body);
        let p = load_proposal(dir, "body", &id, now_unix()).unwrap();
        assert!(p.votes.iter().all(|v| v.proof.is_none()), "{:?}", p.votes);
        let _ = alice_registers_seat_one(dir, "body");
        let listed = t575_listed(&st, &c, "body", &id);
        assert_eq!(listed["approvals_counted"], 0, "{listed}");
    }

    /// An unreadable registry fails closed: nothing recorded unsigned counts.
    #[test]
    fn t575_an_unreadable_registry_counts_nothing_unsigned() {
        let st = HelperState::new();
        let c = cfg();
        let dir = &c.vaults_dir;
        t575_vault(&st, dir, "unread", &["alice", "bob"], None);
        let created = t575_propose(&st, &c, "unread", r#""proposer":"bob""#);
        let id = t575_id(&created);
        let voted = handle(
            &st,
            &c,
            &Method::Post,
            &format!("/api/vault/proposals/{id}/approve"),
            br#"{"vault":"unread","member":"alice"}"#,
        );
        assert_eq!(voted.status, 200, "{}", voted.body);
        assert_eq!(
            load_proposal(dir, "unread", &id, now_unix()).unwrap().state,
            "ready"
        );
        std::fs::write(dir.join("unread").join("device-keys.json"), "{ half").unwrap();
        let p = load_proposal(dir, "unread", &id, now_unix()).unwrap();
        assert_eq!(p.state, "pending", "unreadable gate = requires signatures");
        let basis = vote_basis(dir, "unread");
        assert!(basis.requires_signatures);
        assert_eq!(p.view(&basis.as_basis()).approvals_counted, 0);
    }

    fn t575_record(vault: &str, id: &str, approvals: &[&str], votes: Vec<Vote>) -> HelperProposal {
        HelperProposal {
            id: id.into(),
            vault_id: vault.into(),
            kind: "payment".into(),
            to: "u1dest".into(),
            amount_zat: 1000,
            memo: None,
            lines: vec![],
            proposer: approvals.first().map(|s| s.to_string()).unwrap_or_default(),
            state: "pending".into(),
            approvals: approvals.iter().map(|s| s.to_string()).collect(),
            refusals: vec![],
            votes,
            threshold: 2,
            total: 2,
            created_at_unix: now_unix(),
            expiry_unix: 0,
            txid: None,
            title: None,
        }
    }

    fn t575_signed(seat: u16, name: &str) -> Vote {
        Vote {
            seat,
            name: name.into(),
            approve: true,
            proof: Some(VoteProof {
                action: "approve".into(),
                target: "x".into(),
                ts: 1,
                nonce: format!("n{seat}"),
                sig: "00".into(),
            }),
            carried: false,
        }
    }

    /// Legacy files on disk: no `votes` field at all (older than #575), and votes plus a name an
    /// older binary added after a rollback. Gated: only the signed vote counts. Open: as before.
    #[test]
    fn t575_legacy_files_are_read_both_ways() {
        let st = HelperState::new();
        let c = cfg();
        let dir = &c.vaults_dir;
        t575_vault(&st, dir, "legacy", &["alice", "bob"], None);
        // (a) the field absent, written as an old binary writes it. Open vault: counted as before.
        let mut v =
            serde_json::to_value(t575_record("legacy", "pa", &["alice", "bob"], vec![])).unwrap();
        v.as_object_mut().unwrap().remove("votes");
        std::fs::create_dir_all(dir.join("legacy").join("proposals")).unwrap();
        std::fs::write(
            dir.join("legacy").join("proposals").join("pa.json"),
            v.to_string(),
        )
        .unwrap();
        assert_eq!(
            load_proposal(dir, "legacy", "pa", now_unix())
                .unwrap()
                .state,
            "ready"
        );
        // (b) votes with alice signed; bob added by an older binary after a rollback.
        save_proposal(
            dir,
            &t575_record(
                "legacy",
                "pb",
                &["alice", "bob"],
                vec![t575_signed(1, "alice")],
            ),
        )
        .unwrap();
        let _ = alice_registers_seat_one(dir, "legacy");
        let a = load_proposal(dir, "legacy", "pa", now_unix()).unwrap();
        assert_eq!(a.state, "pending", "gated: legacy names do not count");
        let b = load_proposal(dir, "legacy", "pb", now_unix()).unwrap();
        assert_eq!(b.state, "pending");
        let basis = vote_basis(dir, "legacy");
        let view = b.view(&basis.as_basis());
        assert_eq!(view.approvals_counted, 1);
        assert_eq!(view.stances[1].stance, "approved");
        assert!(!view.stances[1].counted, "bob, merged in unsigned");
    }

    /// On disk, two entries for one seat count once, and a seat past the roster or the total never
    /// counts, however it is signed.
    #[test]
    fn t575_duplicate_and_out_of_range_seats_on_disk_count_once_or_never() {
        let st = HelperState::new();
        let c = cfg();
        let dir = &c.vaults_dir;
        t575_vault(&st, dir, "seats", &["alice", "bob"], None);
        let _ = alice_registers_seat_one(dir, "seats");
        save_proposal(
            dir,
            &t575_record(
                "seats",
                "pd",
                &["alice", "alice"],
                vec![t575_signed(1, "alice"), t575_signed(1, "alice")],
            ),
        )
        .unwrap();
        save_proposal(
            dir,
            &t575_record(
                "seats",
                "pr",
                &["alice", "x"],
                vec![t575_signed(1, "alice"), t575_signed(5, "x")],
            ),
        )
        .unwrap();
        let basis = vote_basis(dir, "seats");
        for id in ["pd", "pr"] {
            let p = load_proposal(dir, "seats", id, now_unix()).unwrap();
            assert_eq!(p.state, "pending", "{id}");
            assert_eq!(p.view(&basis.as_basis()).approvals_counted, 1, "{id}");
        }
    }

    /// A protocol-3 vault never took an unsigned write: its votes from before `votes` existed keep
    /// counting. A legacy vault with a registered device does not get that trust.
    #[test]
    fn t575_protocol_three_legacy_approvals_keep_counting() {
        let st = HelperState::new();
        let c = cfg();
        let dir = &c.vaults_dir;
        t575_vault(&st, dir, "p3", &["alice", "bob"], Some(3));
        save_proposal(dir, &t575_record("p3", "pa", &["alice", "bob"], vec![])).unwrap();
        let basis = vote_basis(dir, "p3");
        assert!(basis.every_write_signed);
        assert!(basis.requires_signatures);
        assert_eq!(
            load_proposal(dir, "p3", "pa", now_unix()).unwrap().state,
            "ready"
        );
    }

    /// Two seats under one name on an OPEN vault: an unsigned vote that does not say which seat is
    /// refused (400 seat_required), never guessed; naming the seat records it, and a resend of the
    /// same vote counts once.
    #[test]
    fn t575_an_ambiguous_unsigned_vote_is_refused_and_a_resend_counts_once() {
        let st = HelperState::new();
        let c = cfg();
        let dir = &c.vaults_dir;
        t575_vault(&st, dir, "amb", &["bob", "bob"], None);
        let refused = t575_propose(&st, &c, "amb", r#""proposer":"bob""#);
        assert_eq!(refused.status, 400, "{}", refused.body);
        assert!(refused.body.contains("seat_required"), "{}", refused.body);
        let created = t575_propose(&st, &c, "amb", r#""proposer":"bob","seat":1"#);
        assert_eq!(created.status, 200, "{}", created.body);
        let id = t575_id(&created);
        let path = format!("/api/vault/proposals/{id}/approve");
        let r = handle(
            &st,
            &c,
            &Method::Post,
            &path,
            br#"{"vault":"amb","member":"bob"}"#,
        );
        assert_eq!(r.status, 400, "{}", r.body);
        assert!(r.body.contains("seat_required"), "{}", r.body);
        // The sentence says what resolves it (the device proves its seat), not "update the app".
        assert!(r.body.contains("Unlock the vault"), "{}", r.body);
        assert!(!r.body.contains("Update the app"), "{}", r.body);
        // Seat 1 resending: still one approval.
        let r = handle(
            &st,
            &c,
            &Method::Post,
            &path,
            br#"{"vault":"amb","member":"bob","seat":1}"#,
        );
        assert_eq!(r.status, 200, "{}", r.body);
        let v: serde_json::Value = serde_json::from_str(&r.body).unwrap();
        assert_eq!(v["approvals_counted"], 1, "{v}");
        let r = handle(
            &st,
            &c,
            &Method::Post,
            &path,
            br#"{"vault":"amb","member":"bob","seat":2}"#,
        );
        let v: serde_json::Value = serde_json::from_str(&r.body).unwrap();
        assert_eq!(v["approvals_counted"], 2, "{v}");
        assert_eq!(v["state"], "ready", "{v}");
    }

    /// A rename moves the seat's vote name (display), keeps its proof, and the count is unchanged.
    /// The record left on disk carries the state the vault's real basis gives.
    #[test]
    fn t575_a_rename_carries_the_seats_vote_and_keeps_the_count() {
        use konclave_seal::WriteAction;
        let st = HelperState::new();
        let c = cfg();
        let dir = &c.vaults_dir;
        t575_vault(&st, dir, "ren", &["alice", "bob"], None);
        // bob plants unsigned while open, then alice registers and approves signed.
        let created = t575_propose(&st, &c, "ren", r#""proposer":"bob""#);
        let id = t575_id(&created);
        let sk = alice_registers_seat_one(dir, "ren");
        let env = signed_as_seat_one(&sk, "ren", WriteAction::Approve, &id, "n1");
        let voted = handle(
            &st,
            &c,
            &Method::Post,
            &format!("/api/vault/proposals/{id}/approve"),
            format!(r#"{{"vault":"ren","member":"alice",{env}}}"#).as_bytes(),
        );
        assert_eq!(voted.status, 200, "{}", voted.body);
        rename_member(dir, "ren", "alice", "ali", now_unix()).expect("renamed");
        let p = load_proposal(dir, "ren", &id, now_unix()).unwrap();
        let mine = p.votes.iter().find(|v| v.seat == 1).expect("seat 1");
        assert_eq!(mine.name, "ali");
        assert!(mine.proof.is_some());
        assert_eq!(p.state, "pending");
        let basis = vote_basis(dir, "ren");
        let view = p.view(&basis.as_basis());
        assert_eq!(view.approvals_counted, 1);
        assert_eq!(
            (view.stances[0].name.as_str(), view.stances[0].counted),
            ("ali", true)
        );
        // The raw record a rename writes: is its state the gated one?
        let raw: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(dir.join("ren").join("proposals").join(format!("{id}.json")))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(raw["state"], "pending", "rename persisted {raw}");
    }

    // Round-1 audit (B1/F4): a payment sent before this change keeps who approved it. Its record has
    // only names; the view reads them as history, not re-judged by today's gate.
    #[test]
    fn t575_a_payment_sent_before_votes_existed_keeps_its_approvers() {
        let st = HelperState::new();
        let c = cfg();
        let dir = &c.vaults_dir;
        t575_vault(&st, dir, "old", &["alice", "bob"], None);
        let mut p = t575_record("old", "p1", &["alice", "bob"], vec![]);
        p.state = "sent".into();
        p.txid = Some("ab".repeat(32));
        save_proposal(dir, &p).unwrap();
        let _ = alice_registers_seat_one(dir, "old"); // the vault now requires signatures
        let listed = t575_listed(&st, &c, "old", "p1");
        assert_eq!(listed["approvals_counted"], 2, "{listed}");
        assert_eq!(listed["state"], "sent");
    }

    // Round-1 audit (B2): a refusal recorded before the vault required signatures still counts, so a
    // payment the group refused does not come back to the desk.
    #[test]
    fn t575_a_refusal_recorded_while_open_keeps_a_refused_payment_refused() {
        let st = HelperState::new();
        let c = cfg();
        let dir = &c.vaults_dir;
        t575_vault(&st, dir, "refd", &["alice", "bob"], None);
        let mut p = t575_record("refd", "p1", &[], vec![]);
        p.refusals = vec!["bob".into()];
        p.threshold = 2;
        p.total = 2;
        p.state = "refused".into();
        save_proposal(dir, &p).unwrap();
        let _ = alice_registers_seat_one(dir, "refd");
        assert_eq!(
            load_proposal(dir, "refd", "p1", now_unix()).unwrap().state,
            "refused"
        );
    }

    // Round-1 audit (F6): the answer to a write names only the seats that voted.
    #[test]
    fn t575_a_write_answer_names_only_the_seats_that_voted() {
        let st = HelperState::new();
        let c = cfg();
        let dir = &c.vaults_dir;
        t575_vault(&st, dir, "quiet", &["alice", "bob"], None);
        let created = t575_propose(&st, &c, "quiet", r#""proposer":"bob""#);
        assert_eq!(created.status, 200, "{}", created.body);
        let v: serde_json::Value = serde_json::from_str(&created.body).unwrap();
        let rows = v["stances"].as_array().expect("stances");
        assert_eq!(rows.len(), 1, "{}", created.body);
        assert_eq!(rows[0]["name"], "bob");
    }

    // Round-1 audit (I1/F2): with no registration readable on disk, a vault whose device registered a
    // write key still requires signatures (fail closed).
    #[test]
    fn t575_a_missing_registration_file_does_not_open_the_count() {
        let c = cfg();
        let dir = &c.vaults_dir;
        let _ = claim_members(dir, "noreg", &["alice".into(), "bob".into()]);
        let _ = alice_registers_seat_one(dir, "noreg");
        assert!(vote_basis(dir, "noreg").requires_signatures);
    }

    // A payment sent SINCE votes exist is read by the vault's basis,
    // so an approval recorded without a signature on a gated vault is not listed as an approver, in
    // the ledger route or its CSV. (A payment sent before votes existed is history: test above.)
    #[test]
    fn t575_the_ledger_and_its_csv_list_only_counted_approvers_of_a_new_payment() {
        let st = HelperState::new();
        let c = cfg();
        let dir = &c.vaults_dir;
        t575_vault(&st, dir, "book", &["alice", "bob"], None);
        let _ = alice_registers_seat_one(dir, "book");
        let mut p = t575_record(
            "book",
            "p1",
            &["bob", "alice"],
            vec![
                Vote {
                    seat: 2,
                    name: "bob".into(),
                    approve: true,
                    proof: None,
                    carried: false,
                },
                t575_signed(1, "alice"),
            ],
        );
        p.state = "sent".into();
        p.txid = Some("cd".repeat(32));
        save_proposal(dir, &p).unwrap();
        let r = handle(&st, &c, &Method::Get, "/api/vault/ledger?vault=book", b"");
        assert_eq!(r.status, 200, "{}", r.body);
        let v: serde_json::Value = serde_json::from_str(&r.body).unwrap();
        assert_eq!(v["entries"][0]["approvals_counted"], 1, "{}", r.body);
        let csv = handle(
            &st,
            &c,
            &Method::Get,
            "/api/vault/ledger.csv?vault=book",
            b"",
        );
        assert_eq!(csv.status, 200, "{}", csv.body);
        let row = csv.body.lines().nth(1).expect("a row");
        // created_at,amount_zat,amount_zec,to,memo,proposer,approvals,txid
        let approvers = row.split(',').nth(6).expect("the approvals column");
        assert_eq!(approvers, "alice", "{row}");
    }

    // ADR-0011 amendment 2026-11-13: on a proposal still open, an unsigned refusal stops counting once
    // the vault requires signatures, as an unsigned approval does; a refusal planted while the vault
    // was open no longer holds the payment. (An already-refused record stays refused: test above.)
    #[test]
    fn t575_an_unsigned_refusal_on_an_open_proposal_stops_counting_once_signatures_are_required() {
        let st = HelperState::new();
        let c = cfg();
        let dir = &c.vaults_dir;
        t575_vault(&st, dir, "hold", &["alice", "bob"], None);
        let mut p = t575_record("hold", "p1", &[], vec![]);
        p.refusals = vec!["bob".into()];
        p.threshold = 2;
        p.total = 2;
        p.state = "pending".into();
        save_proposal(dir, &p).unwrap();
        let _ = alice_registers_seat_one(dir, "hold");
        let got = load_proposal(dir, "hold", "p1", now_unix()).unwrap();
        assert_eq!(got.state, "pending");
        let basis = vote_basis(dir, "hold");
        assert_eq!(got.view(&basis.as_basis()).refusals_counted, 0);
    }

    /// A 2-of-3 vault on disk whose payment p1 reached `refused` while it was open: bob and carol
    /// refused unsigned. Then devices registered (seats 1 and 2), so the vault requires signatures.
    fn t575_refused_two_of_three(
        st: &HelperState,
        dir: &std::path::Path,
    ) -> (ed25519_dalek::SigningKey, ed25519_dalek::SigningKey) {
        seed(st, "r3");
        let mut reg = st.get("r3").expect("seeded");
        (reg.threshold, reg.total) = (2, 3);
        orchestrator::helper::save_registration(dir, &reg).expect("saved");
        st.insert(reg);
        let _ = claim_members(dir, "r3", &["alice".into(), "bob".into(), "carol".into()]);
        let mut p = t575_record("r3", "p1", &["alice"], vec![]);
        p.refusals = vec!["bob".into(), "carol".into()];
        (p.threshold, p.total) = (2, 3);
        p.state = "refused".into();
        p.proposer = "alice".into();
        save_proposal(dir, &p).unwrap();
        (
            seat_device(dir, "r3", 1, "aa"),
            seat_device(dir, "r3", 2, "bb"),
        )
    }

    fn t575_vote(
        st: &HelperState,
        c: &HelperConfig,
        sk: &ed25519_dalek::SigningKey,
        seat: u16,
        name: &str,
        approve: bool,
        nonce: &str,
    ) -> serde_json::Value {
        use konclave_seal::WriteAction;
        let action = if approve {
            WriteAction::Approve
        } else {
            WriteAction::Refuse
        };
        let env = signed_as(sk, "r3", seat, action, "p1", nonce);
        let path = format!(
            "/api/vault/proposals/p1/{}",
            if approve { "approve" } else { "refuse" }
        );
        let r = handle(
            st,
            c,
            &Method::Post,
            &path,
            format!(r#"{{"vault":"r3","member":"{name}",{env}}}"#).as_bytes(),
        );
        assert_eq!(r.status, 200, "{}", r.body);
        serde_json::from_str(&r.body).unwrap()
    }

    // Round-4 audit (R4-A): a refused payment read as history ends its history PER SEAT. A signed vote
    // from a seat that did not refuse does not reopen it, and a refuser confirming their own refusal
    // signed does not reopen it either; a refuser withdrawing (approving, signed) lifts only their own.
    #[test]
    fn t575_a_refused_payment_is_not_reopened_by_another_seats_signed_vote() {
        let st = HelperState::new();
        let c = cfg();
        let dir = &c.vaults_dir;
        let (alice, _) = t575_refused_two_of_three(&st, dir);
        let after = t575_vote(&st, &c, &alice, 1, "alice", true, "a1");
        assert_eq!(after["state"], "refused", "{after}");
        assert_eq!(
            load_proposal(dir, "r3", "p1", now_unix()).unwrap().state,
            "refused"
        );
    }

    #[test]
    fn t575_a_refuser_confirming_their_refusal_keeps_the_payment_refused() {
        let st = HelperState::new();
        let c = cfg();
        let dir = &c.vaults_dir;
        let (_, bob) = t575_refused_two_of_three(&st, dir);
        let after = t575_vote(&st, &c, &bob, 2, "bob", false, "b1");
        assert_eq!(after["state"], "refused", "{after}");
    }

    #[test]
    fn t575_a_refuser_withdrawing_lifts_only_their_own_refusal() {
        let st = HelperState::new();
        let c = cfg();
        let dir = &c.vaults_dir;
        let (_, bob) = t575_refused_two_of_three(&st, dir);
        let after = t575_vote(&st, &c, &bob, 2, "bob", true, "b2");
        // carol's refusal is carried and still counts (1 of 3 refused: the quorum stays reachable).
        assert_eq!(after["state"], "pending", "{after}");
        assert_eq!(after["refusals_counted"], 1, "{after}");
    }
}
