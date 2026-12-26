# Konclave - Complete Guide

> The end-to-end guide to how Konclave works and how to use it: use cases, domain
> model, state machine, sequence diagrams, step-by-step walkthroughs, the key
> processes explained, and honest tips. Everything here is grounded in the real
> code (`orchestrator/src/*`, `ui/src/*`, `konclave-wasm/`, `konclave-signer/`).

**Konclave** is a local-first app that lets a group create and operate a **collective,
private, single-person-proof fund vault** on Zcash using **threshold signatures (FROST)**.
Two equally weighted faces: **quorum-approved payment** and **private payroll**. The
signing and transaction cryptography is the Zcash ecosystem's own: the Zcash Foundation's FROST
tools, and the Zcash libraries and tools that build and prove transactions. Konclave is the
**human layer** on top.

**Design rule:** *hide the cryptography, expose the trust.* You never see "FROST", "DKG",
or "SIGHASH" - you see *vault, members, approval, payment*.

---

## Contents

1. [The three layers](#1-the-three-layers)
2. [Domain model (class diagrams)](#2-domain-model-class-diagrams)
3. [The proposal state machine](#3-the-proposal-state-machine)
4. [Use-case catalog](#4-use-case-catalog)
5. [Sequence diagrams](#5-sequence-diagrams)
6. [Key processes explained](#6-key-processes-explained)
7. [Step-by-step quick reference](#7-step-by-step-quick-reference)
8. [Tips & gotchas](#8-tips--gotchas)
9. [Honest status ladder](#9-honest-status-ladder)

---

## 1. The three layers

```
  Layer 3 · UI            Vite + React (vault · members · payment · payroll · proposal · ledger)
     │  structured JSON over a loopback-only bridge (127.0.0.1), Host-gated + per-session CSRF
  Layer 2 · ORCHESTRATOR  Rust: proposal state machine · validation (ZIP-317, addresses) ·
     │                    payroll · sealed key custody · SQLite/SQLCipher store · FROST↔PCZT bridge
     │  structured I/O (never "screen-scraping" a CLI)
  Layer 1 · ENGINE        official Zcash tools (crypto is NOT reimplemented):
                          Zcash Foundation: frostd · frost-client · zcash-sign
                          zcash (GitHub org): zcash-devtool · librustzcash
```

Each layer has a clear job. The orchestrator never reimplements cryptography - it wraps the
official binaries with **structured output** and adds the usability, orchestration, and
accounting layer. See [ARCHITECTURE.md](ARCHITECTURE.md) for the full module map.

---

## 2. Domain model (class diagrams)

### 2.1 Core domain

The money type, the proposal + its votes, the payroll plan, and the two address layers.

```mermaid
classDiagram
    direction LR

    class Zatoshis {
        <<value>>
        -u64 value
        +ZERO Zatoshis
        +from_u64(u64) Result
        +from_zec_str(str) Result
        +checked_add(Zatoshis) Result
        +checked_sub(Zatoshis) Result
        +to_zec_string() String
    }
    class Quorum {
        +u16 threshold
        +u16 total
        +new(u16, u16) Result
    }
    class Proposal {
        -MemberId proposer
        -Quorum quorum
        -Set approvals
        -Set refusals
        -ProposalState state
        +propose(MemberId, Quorum) Proposal
        +approve(MemberId) Result
        +refuse(MemberId) Result
        +broadcast() Result
        +confirm() Result
        +expire() Result
        +cancel(str) Result
    }
    class ProposalState {
        <<enum>>
        Draft
        Awaiting
        Ready
        Sent
        Confirmed
        Rejected
        Expired
        Cancelled
        Superseded
    }
    class PayrollLine {
        +Option label
        +String address
        +Zatoshis value
        +String memo
    }
    class PayrollPlan {
        +Vec lines
        +validate(Zatoshis, Zatoshis) Result
    }
    class PayrollSummary {
        +usize count
        +Zatoshis total
        +Zatoshis estimated_fee
        +Zatoshis total_with_fee
    }
    class AddressKind {
        <<heuristic>>
        Unified
        Sapling
        Transparent
        Unknown
    }
    class AddressReport {
        <<authoritative>>
        +bool orchard
        +bool transparent_only
        +bool memo
        +is_payable() bool
    }

    Proposal *-- Quorum : has
    Proposal *-- ProposalState : current
    PayrollPlan *-- "0..*" PayrollLine : outputs
    PayrollPlan ..> PayrollSummary : validate returns
    PayrollLine *-- Zatoshis : value
    PayrollLine ..> AddressKind : classify(address)
    AddressReport ..> AddressKind : authoritative vs heuristic
```

**Two address layers by design:** `validation::AddressKind` is a fast, non-authoritative
prefix heuristic that drives the "public destination" UX warning; `address::AddressReport`
(via `validate_recipient`) is the authoritative `zcash_address` decode - receiver-pool +
network gate - and is the real guard against the "Sapling address = locked funds" risk.

### 2.2 Orchestration, store & network

The subprocess driver, the encrypted store, the send pipeline, reconciliation, the
Architecture-B wire protocol, and the browser engine.

```mermaid
classDiagram
    direction LR

    class Store {
        -Connection conn
        +open(path) Result
        +open_keyed(path, key) Result
        +reconcile_proposals(...) Result
        +list_all_proposals(...) Result
    }
    class Tools {
        +PathBuf frost_client
        +PathBuf frostd
        +PathBuf zcash_sign
        +PathBuf zcash_devtool
        +PathBuf konclave_signer
    }
    class SendConfig {
        +String wallet_dir
        +Vec members
        +usize threshold
        +String group
        +Option sealing_keychain_id
        +String network
    }
    class SpendPlan {
        <<enum>>
        Payment
        Payroll
    }
    class SendOutcome {
        +Option txid
        +String sighash
    }
    class SigningInput {
        +bytes sighash
        +Vec randomizers
    }
    class Randomizer {
        +usize action_index
        +bytes alpha
    }
    class DkgVault {
        +String group_pubkey
        +String orchard_address
        +String ufvk
        +String wallet_dir
        +String passphrase
    }
    class ReconcileReport {
        +Vec decisions
        +Zatoshis reserved_live
    }
    class Outcome {
        <<enum>>
        Unchanged
        Confirm
        Invalidate
    }
    class SignRequest {
        +String kind
        +String sighash
        +Vec spends
        +String pczt_hex
    }
    class SignResponse {
        +String kind
        +Vec sigs
        +into_sigs(SignRequest) Result
    }
    class InheritancePolicy {
        +i64 lapse_secs
        +i64 grace_secs
        +String heir_address
    }

    Store *-- "0..*" Proposal : caches
    SendConfig *-- "1..*" CeremonyMember
    SpendPlan ..> SendOutcome : rehearse_send / send_with
    SigningInput *-- "1..*" Randomizer
    ReconcileReport *-- "0..*" Outcome
    SignResponse ..> SignRequest : validates against
    SignRequest ..> SigningInput : from_signing_input
    DkgVault ..> SendConfig : create_vault_dkg
```

### 2.3 Type → module → responsibility

| Type / area | Module | Responsibility |
|---|---|---|
| `Zatoshis`, `MoneyError` | `money.rs` | Checked zatoshi value type; float-free ZEC parsing. The only unit value-math trusts. |
| `Quorum`, `Proposal`, `ProposalState`, `ProposalError` | `proposal.rs` | The auditable proposal + votes; 9 lifecycle states; guarded `from→to` transitions. |
| `PayrollPlan`, `PayrollLine`, `PayrollSummary`, `import_csv` | `payroll.rs` | N-output payroll: one line per beneficiary; aggregate + ZIP-317 validation; CSV import. |
| `AddressKind`, ZIP-317 fee fns, `ValidationError` | `validation.rs` | Boundary validation: fee estimate, memo/value rules, available-to-propose, prefix heuristic. |
| `AddressReport`, `validate_recipient` | `address.rs` | Authoritative `zcash_address` decode: receiver-pool + network gate. |
| `Store`, `VaultRecord`, `ProposalRecord`, `Member`, `Beneficiary` | `store.rs` | Encrypted SQLite (SQLCipher) cache of public material + votes; ledger + reconcile persistence. |
| `Tools`, `ToolError` | `tools.rs` | Subprocess driver for the official binaries; non-zero exit → error with stderr. |
| `Balance`, `ChainInfo`, `list_confirmed_txids` | `wallet.rs` | Read-side wallet: parse `zcash-devtool` JSON (balance / get-info / list-tx). |
| `SigningInput`, `Randomizer`, `inject` | `signer.rs` | Bridge to `konclave-signer`: extract sighash + randomizers, inject FROST sigs. |
| `pczt::prove/send` | `pczt.rs` | Drive `zcash-devtool pczt` (building is `konclave-signer build-payroll`, for a payment as one line); validate broadcast output (reject expired even on exit 0). |
| `Frostd`, `run_coordinator`, `run_participant` | `ceremony.rs` | `frostd` lifecycle (killed on drop) + coordinator/participant FROST roles. |
| `SendConfig`, `SpendPlan`, `SendOutcome`, `rehearse_send` | `send.rs` | Build/prove PCZT → ceremony → inject, and stop (the dry run). A real send of a proposal goes through `send_record::send_with`, which records the attempt before the broadcast; `orchestrate_send_untracked` is the operator CLI's, with no proposal and no record. The ceremony file's `network` (`main` or `test`, default `main`) is handed to the builder, so a payment on a testnet wallet needs `"network": "test"`. |
| `DkgVault`, `create_vault_dkg` | `dkg.rs` | Create a vault by real DKG through the app; shares sealed, key never reconstituted. |
| `ReconcileReport`, `Outcome`, `reconcile` | `reconcile.rs` | Pure "on-chain wins" engine: confirm sent txids, invalidate underfunded reservations (FIFO). |
| `InheritancePolicy`, `SwitchState`, `evaluate` | `inheritance.rs` | Pure dead-man's-switch policy: heartbeat → lapse → grace → release-authorized. |
| `SignRequest`, `SignResponse` | `net_send.rs` | Architecture-B wire protocol: helper publishes a signing request, validates aggregate sigs. |
| relay `Msg`/`RelayState`; `RelayClient` | `relay.rs`, `relay_client.rs` | Blind in-memory mailbox + poll/post transport (forwards bytes it never parses). |
| `seal`/`unseal`, `KeyStore`, `KeychainStore` | `secrets.rs` | XChaCha20-Poly1305 sealing of shares at rest; keychain trait; ephemeral 0600 unseal. |
| `DkgSession`, `Coordinator`, `DeviceKey`, `RecoveryHelper` | `konclave-wasm/src/lib.rs` | Browser engine: in-tab DKG, FROST signing, ECIES device keys, RTS recovery - shares never cross to JS. |

---

## 3. The proposal state machine

The domain's spine: 9 states, transitions guarded by `Proposal`'s methods, with the one exception below. `Superseded` is the newest terminal
state and is the **only** one not reachable from `Proposal`'s own methods - it is applied
exclusively by reconciliation (`Store::reconcile_proposals` mapping `Outcome::Invalidate`).

```mermaid
stateDiagram-v2
    [*] --> Draft
    Draft --> Awaiting : "propose (t>1), proposer is 1st approval"
    Draft --> Ready : "propose (t==1): quorum met at once"

    Awaiting --> Ready : "approve reaches threshold t"
    Awaiting --> Rejected : "refuse makes quorum unreachable"
    Awaiting --> Expired : "deadline passed (chain-derived time)"
    Awaiting --> Cancelled : "cancel (proposer only)"
    Awaiting --> Superseded : "reconcile: chain can no longer fund it"

    Ready --> Sent : "broadcast (FROST ceremony signed & sent)"
    Ready --> Superseded : "reconcile: chain can no longer fund it"

    Superseded --> Sent : "its send is found mined"
    Expired --> Sent : "its send is found mined"

    Sent --> Confirmed : "confirm (txid mined)"

    Rejected --> [*]
    Expired --> [*]
    Cancelled --> [*]
    Superseded --> [*]
    Confirmed --> [*]
```

- **One exception to "terminal admits no transition":** a proposal that reads `Superseded` or
  `Expired` goes to `Sent` when a send of it is found mined (as does a `Ready` one whose broadcast
  answer was lost). On the local bridge those three are the only source states: a rejected, cancelled,
  awaiting or already finished proposal is left as it is. The hosted coordinator promotes from any
  state but `sent`, since a payment that went out is sent, whatever the book said. The send record
  decides it (`send_record::promote_from`), not a method of `Proposal`. And reconciliation leaves out of its funding walk any proposal whose send is on
  record and not yet settled, since that payment may already be on the network.
- `propose` sets `Ready` immediately when `threshold == 1`, otherwise `Awaiting`.
- `approve`/`refuse` only act from `Awaiting`; a conflicting vote errors; votes are idempotent.
- `refuse` auto-rejects when `total - refusals < threshold`.
- `broadcast`/`confirm`/`expire`/`cancel` are strict `from→to` guards.

---

## 4. Use-case catalog

Cross-cutting guarantees that hold across every use case:

- **The key is never reassembled.** DKG and every signing ceremony produce shares / partial
  signatures only; no code path reconstitutes the group secret.
- **Preview + explicit confirm before money moves.** Every fund-moving screen renders a
  preview, and the real broadcast is gated behind a danger dialog.
- **Shares sealed at rest** (XChaCha20-Poly1305), unsealed only to ephemeral 0600 tmpfs files
  during signing.
- **The loopback bridge is Host-gated + per-session CSRF token.**

| # | Use case | Route | Actor |
|---|---|---|---|
| UC-1 | Create a vault (DKG, in-vault modal); closed in the app | `/vaults` (embedded `<NetVault embedded />`) | Treasurer |
| UC-2 | Create / join a vault across devices | `/vaults` modal (standalone `/net` is legacy/diagnostics) | 2-3 browser devices |
| UC-3 | Fund / Receive | `/receive` | Sender / treasurer |
| UC-4 | Propose a payment | `/pay` | A member (proposer) |
| UC-5 | Approve / Refuse (quorum) | `/proposal` | Members |
| UC-6 | Sign & send (FROST broadcast) | `/proposal` | `t` shares: on the web, the members who sign; in the local build, the first `t` approvers |
| UC-7 | Private payroll | `/payroll` | Proposer + quorum |
| UC-8 | Social recovery (RTS) | `/recovery` | Quorum of helpers |
| UC-9 | Inheritance / dead-man's-switch | `/inheritance` | Owner + quorum + heir |
| UC-10 | Browser signer demo | `/signer` | Visitor |
| UC-11 | Ledger / accounting export | `/ledger` | Treasurer / accountant |
| UC-12 | Members registry | `/members` | Treasurer |
| UC-13 | Beneficiaries registry | `/people` | Treasurer |

### UC-1 - Create a vault (DKG, in-vault modal)
- **Status:** creating new vaults is closed in the app, on every route below. Vaults that already exist
  keep working, and one whose keys were already made can still finish its registration. The rest of
  this section describes the flow as built.
- **Where:** the real create path is the embedded `<NetVault embedded />` modal launched from
  `/vaults` ([ADR-0009](adr/0009-vault-ia-restructure.md)), so creation happens inside the vault
  shell without ejecting to a separate route. The old standalone `/create` / `/net` routes remain
  as legacy / diagnostics surfaces.
- **Precondition:** for the local-mode DKG, bridge running + engine binaries + `frostd` available;
  for the browser-native path, the blind relay (and helper) reachable.
- **Flow:** name the vault, list members, choose quorum `t of n` → a real DKG runs (`frost-client
  init` ×N → contact exchange → concurrent `frost-client dkg -C redpallas` over `frostd` → group
  key → `zcash-sign generate --ak` → Orchard address + UFVK → view-only wallet → **seal each
  share**). The result screen shows the one-time vault passphrase, receive address, group key;
  "Go to vault" is gated on acknowledging the passphrase is saved.
- **Quorum default:** the create flow defaults to **`2-of-3`** (redundant by construction) and, if
  you pick `n === t` (e.g. 2-of-2), shows a **non-blocking warning badge** that losing a device and its
  backup then locks the funds ([ADR-0010](adr/0010-quorum-redundancy-default.md)). It is a product guardrail,
  not a protocol constraint: `n === t` is still allowed.
- **Postcondition:** a vault with sealed shares, key never reconstituted.
- **Honest limits:** single-device demo runs all participants as threads; the legacy `/create`
  invite codes are illustrative (the real product uses each member's `frost-client` contact token).

### UC-2 - Create / join a vault across devices (in-vault modal; standalone `/net` is legacy)
- **Flow:** creator generates a room code and announces `config{n,t}` + a device-key hello;
  joiners announce their hellos; deterministic seating by sorted tag. Then DKG over the relay:
  round-1 packages broadcast (public), round-2 packages **sealed per recipient** (ECIES:
  X25519 → HKDF-SHA256 → XChaCha20-Poly1305), round-3 combined locally. All devices derive the
  **same** group key. Optional: save the share encrypted in IndexedDB (restore without redoing
  DKG).
- **Honest limits:** an unsaved share is lost on reload (persistence closes that). Live proof is
  across two tabs / two hosted contexts; multi-note over the live relay is unit-tested.

### UC-3 - Fund / Receive
- **Flow:** the screen reads the vault's shielded address (`u1…`) and renders it + a QR + a
  **ZIP-321** `zcash:` payment URI (optional amount), all client-side. Funds land in the Ironwood
  pool (since NU6.3); balance appears after sync.
- **Honest limits:** receiving needs no key or signature; the receive address is shielded
  (shielded-first). Post-NU6.3 the vault's **spendable** balance is **Orchard + Ironwood
  combined** - a legacy Orchard note can be spent or migrated into the Ironwood pool, and Ironwood
  notes are spendable in their own right (see the post-Ironwood note in §8).

### UC-4 - Propose a payment
- **Flow:** pick a beneficiary or paste an address; enter value + optional memo (≤512 bytes).
  Live classification warns on transparent (public), Sapling (locked-funds risk), or unknown
  destinations. Submit → boundary validation + **authoritative address guard**
  (`validate_recipient`) + spend guard vs. real balance server-side.
- **Postcondition:** a proposal in `awaiting`, proposer auto-counted as the first approval.
- **Honest limits:** backend re-validates (400 on Sapling-only / wrong-network / malformed /
  insufficient).

### UC-5 - Approve / Refuse (quorum)
- **Flow:** the proposal detail shows the state trail, amount, per-person stance, and progress
  `count/threshold`. Approve/Refuse posts the vote; the authoritative state machine returns `409`
  on a conflicting/out-of-state vote. At `t` approvals the state flips to `ready`.
- **Postcondition:** `ready` at quorum, or `rejected`/still `awaiting`. Who signs depends on
  the build. On the web, signing is open to any member of the vault once the proposal is `ready`: the
  shares that sign are those of any `t` of the members who press Sign, whether or not they approved.
  In the local build, the ceremony signs with the shares of the first `t` members who approved.
- **Honest limits:** a proposal can hit `expired` (72h placeholder) - terminal, cannot be sent.

### UC-6 - Sign & send (FROST broadcast)
- **Flow:** optionally **validate (dry-run)**, in the local build only (the hosted coordinator takes
  no dry run) - the whole chain except broadcast, returning a sighash with no funds moved. **Sign & send** requires the explicit danger-dialog confirm, then
  broadcasts. On success the proposal becomes `sent` with the `txid` + explorer link.
- **Postcondition:** `sent` (later `confirmed` via reconcile); on the web, signed by the shares of any `t` members; in the
  local build, by the shares of the first `t` approvers.
- **Honest limits:** in the local build `frostd` is started fresh per call, killed on drop, and the
  ceremony can take 30-60s; on the web, the signatures themselves take seconds once the signers are online, and the whole send takes a few minutes, most of it building and proving the transaction.

### UC-7 - Private payroll
- **Flow:** build the document (accrual period + description); add rows manually, from the
  registry, or import CSV (`label,address,amount,memo`) parsed locally. Per-row issues +
  public/Sapling warnings; live aggregate (count, Σ, ZIP-317 fee, balance-after); local
  auto-saved draft. Submit → one payroll proposal = **N outputs in one Orchard envelope**,
  aggregate-validated. Approved **once**, then signed as **N-spend FROST** (one ceremony per
  real note).
- **Postcondition:** a single shielded transaction with N encrypted per-beneficiary memos; the
  ledger itemizes it as N entries.
- **Honest limits:** line count bounded by max tx size; each memo is private to that recipient's
  UFVK. Proven on mainnet (txid `b1e24c07…`).

### UC-8 - Social recovery (RTS)
- **Flow:** a lost share is rebuilt by a quorum of helpers via the Repairable Threshold Scheme
  entirely in the browser: round-1 helper deltas (public) → round-2 delta exchange → round-3 the
  recovering device combines into the repaired KeyPackage, validated against the group's public
  share. The repaired share is byte-identical and signs a verifying 2-of-3.
- **Honest limits:** core proven in WASM/tests; not yet wired into a live vault UI.

### UC-9 - Inheritance / dead-man's-switch
- **Flow:** configure the policy (silence window, cancellable grace, heir address). `evaluate`
  maps silence → `Active`/`Pending`/`Released` (skew-safe). On `Released`, the quorum may release
  to the heir **as an ordinary quorum-signed payment** (reuses the FROST send path).
- **Honest limits:** the screen moves no funds - it is a pure policy visualization; the engine is
  pure and tested.

### UC-10 - Browser signer demo
- **Flow:** "Run" performs a full 2-of-3 rerandomized-redpallas FROST ceremony entirely in WASM.
  "Read the real PCZT" reads a real mainnet DKG-vault-send PCZT, describes its outputs, extracts
  randomizers, and reconstructs the exact broadcast signed PCZT (linking to `/proof`).
- **Honest limits:** the "Run" ceremony signs a demo digest; the bridge reads/reconstructs an
  existing signature - it does not re-sign real funds.

### UC-11 - Ledger / accounting export
- **Flow:** the full ledger (terminal states included) with a document band (vault, period,
  count, settled-out/open totals); filter by state and kind; payroll rows expand per beneficiary.
  Export **itemized** CSV (1 payment = 1 row, payroll of N = N rows, RFC-4180 escaped) or
  print/PDF. Settled rows link to the explorer via `txid`.
- **Honest limits:** read-only; the itemized CSV is the accounting-track deliverable.

### UC-12 - Members registry
- **Flow:** displays the real members (name + FROST comm pubkey), coordinator vs. signer role,
  and the quorum seal `t of n`.
- **Honest limits:** membership is fixed at DKG; this screen is a viewer, not an editor. When a
  member leaves, the group moves the money out with a normal payment to an ordinary single-signature
  shielded wallet, not to another vault: [WHEN_A_MEMBER_LEAVES.md](WHEN_A_MEMBER_LEAVES.md).

### UC-13 - Beneficiaries registry (address book)
- **Flow:** list/register/edit/delete beneficiaries (name, address, default memo, public flag);
  classification warns on transparent/Sapling. Registered people feed the pickers on `/pay` and
  `/payroll`.
- **Honest limits:** the screen edits a person in place (`/people` → edit), but there is no update
  endpoint: saving an edit adds the new entry and then deletes the old one. Scoped per selected vault.

---

## 5. Sequence diagrams

### 5.1 Quorum payment (propose → approve → sign → broadcast → ledger)

```mermaid
sequenceDiagram
    autonumber
    participant U as UI (browser)
    participant S as Server (loopback bridge)
    participant O as Orchestrator core
    participant DT as zcash-devtool (pczt)
    participant KS as konclave-signer
    participant FD as frostd + frost-client
    participant DB as Store (SQLite)
    participant R as Send record (file beside the store)
    participant Z as Zcash mainnet

    U->>S: POST /api/proposals {amount, to, memo}
    S->>O: create_proposal (boundary + address + spend guard)
    O->>DB: persist (state Awaiting, proposer is 1st approval)
    S-->>U: 201 proposal

    U->>S: POST /api/proposals/{id}/approve (per member)
    S->>O: vote_proposal calls Proposal.approve(member)
    Note over O: at threshold t, Awaiting becomes Ready. 409 on conflict
    O->>DB: persist votes and state
    S-->>U: 200 (ready at quorum)

    U->>S: POST /api/proposals/{id}/send {dry_run}
    Note over S: guards - ceremony configured, vault group matches, a dry run needs state Ready, a real send first settles an earlier attempt
    S->>O: send_with, or rehearse_send for a dry run (signers are who approved, shares unsealed to tmpfs 0600)
    O->>KS: build-payroll --spec (one line for a payment)
    O->>DT: pczt prove (local ZK proofs)
    O->>KS: extract yields SIGHASH and a RANDOMIZER per real spend
    O->>FD: start frostd (readiness handshake)
    loop per real spend (randomizer)
        O->>FD: coordinator + participants (FROST, sighash + alpha)
        FD-->>O: aggregate signature
    end
    O->>KS: inject (verify each sig as applied) yields signed PCZT
    alt dry-run
        O-->>U: signed + sighash, NO broadcast (no funds moved)
    else real send
        O->>R: record the attempt (txid, expiry) before anything leaves
        O->>DT: pczt send (broadcast)
        DT-->>Z: transaction
        Z-->>O: txid
        O->>DB: mark Sent with the txid (whatever the state: the payment is on the network)
        O-->>U: sent + txid (explorer link)
    end
    Note over O,DB: later, reconcile promotes Sent to Confirmed from confirmed_txids
```

### 5.2 DKG vault creation across devices (blind relay)

```mermaid
sequenceDiagram
    autonumber
    participant DA as Device A (creator)
    participant DB as Device B (joiner)
    participant BR as Blind Relay
    participant W as konclave-wasm (per device)

    Note over DA,DB: Each device runs DkgSession locally. The share stays sealed in the browser
    DA->>W: DkgSession(seat, n, t) and DeviceKey()
    DA->>BR: config{n,t} + hello{encPub}
    DB->>BR: hello{encPub}
    BR-->>DA: poll - DB hello
    BR-->>DB: poll - config + DA hello

    Note over DA,DB: Deterministic seating by sorted tag (no central assigner)
    DA->>W: part1() yields round1 package
    DB->>W: part1() yields round1 package
    DA->>BR: r1 package (public)
    DB->>BR: r1 package (public)
    BR-->>DA: poll - DB r1
    BR-->>DB: poll - DA r1

    Note over DA,DB: Round 2 packages are SECRET, sealed per recipient (ECIES)
    DA->>W: part2() then sealTo(B.encPub, pkg)
    DB->>W: part2() then sealTo(A.encPub, pkg)
    DA->>BR: r2 (to B, ciphertext box)
    DB->>BR: r2 (to A, ciphertext box)
    BR-->>DA: poll - r2 box for A
    BR-->>DB: poll - r2 box for B
    DA->>W: open(box) then part3() yields groupVk
    DB->>W: open(box) then part3() yields groupVk
    Note over DA,DB: Both derive the SAME group key. Key never reconstituted
    opt persistence
        DA->>DA: encrypt share to IndexedDB under a passphrase
    end
```

### 5.3 Private payroll (one shielded tx, N memos, N-spend FROST)

```mermaid
sequenceDiagram
    autonumber
    participant U as Treasurer (UI /payroll)
    participant O as Orchestrator
    participant F as frostd + approver shares
    participant Z as Zcash mainnet

    U->>O: POST /api/payroll/preview {csv}
    O-->>U: lines + per-row errors + summary (sum and ZIP-317 fee)
    Note over U: Local draft auto-saved. N beneficiaries, each with its own encrypted memo
    U->>O: POST /api/payroll {proposer, description, lines}
    O->>O: PayrollPlan.validate (sum + fee within available)
    O-->>U: 201 payroll proposal (state awaiting)

    Note over U,F: Approved ONCE as a single N-output envelope
    U->>O: approve x t (quorum reached, state ready)

    U->>O: POST /api/proposals/{id}/send (explicit confirm)
    O->>O: build-payroll yields a PCZT with N Orchard outputs, then prove
    O->>O: extract yields sighash and N randomizers (alpha per note)
    loop one FROST ceremony per real spend k
        O->>F: coordinator - signing package for spend k (alpha_k)
        F-->>O: partial signatures from t approver shares
        O->>O: aggregate + verify signature k
    end
    O->>O: inject all N signatures into the proven PCZT
    O->>Z: pczt send (single shielded transaction)
    Z-->>O: txid
    O-->>U: state sent + txid (ledger itemizes N entries)
    Note over O,Z: Key never reassembled. Each memo is encrypted, readable by its recipient and by the vault's viewing key
```

### 5.4 Multi-device signing - Architecture B

The browser devices keep the shares and sign; a **helper** builds, proves, injects, and
broadcasts - and never sees a share. It does hold the vault's viewing key, so it reads the
payments, the amounts, the memos and the member names. The helper comes in two forms, the same
share-blind contract either way: the **hosted `helper-server`** (a real
CI-tested crate deployed on Railway, ADR-0006 Rung A) for the web/browser-native path, or the
**native `orchestrator`** (`konclave serve`) as the equivalent **local-mode** helper.

```mermaid
sequenceDiagram
    autonumber
    participant H as Helper / Orchestrator (blind to shares)
    participant BR as Blind Relay (room)
    participant DA as Device A (completed the quorum / coordinator)
    participant DB as Device B (seat 2)
    participant Z as Zcash mainnet

    Note over H: Helper holds the vault's viewing key (reads payments, amounts, memos, names), never a share
    H->>H: build + prove real PCZT for the vault OWN address
    H->>H: extract sighash + per-spend randomizers (alpha)
    H->>BR: SignRequest (kind, sighash, spends, pczt_hex)
    BR-->>DA: poll - sign request
    BR-->>DB: poll - sign request

    DA->>DA: readPayment(pczt) checks outputs vs commitments, opens memos, bounds fee (ZIP 317)
    DB->>DB: readPayment(pczt) checks outputs vs commitments, opens memos, bounds fee (ZIP 317)
    loop per spend k (fresh nonces, alpha_k)
        DA->>BR: s1 (commit, k)
        DB->>BR: s1 (commit, k)
        DA->>DA: Coordinator.prepare() builds the signing package
        DA->>BR: sp (signers, sp, msg, k)
        DA->>DA: participantRound2WithRandomizer(alpha_k)
        DB->>BR: s2 (share, k)
        DA->>DA: aggregateWithRandomizer + verify (ak+alpha)
        DA->>BR: signed (sig, ok, k)
    end

    DA->>BR: SignResponse (kind, sigs) raw, one per spend
    BR-->>H: poll - aggregate signatures
    H->>H: konclave-signer inject (maps sig to action index)
    H->>Z: broadcast signed tx
    Z-->>H: txid
    Note over BR: Relay only ever carried public material or ciphertext
    Note over DA,DB: No single device can spend alone. Helper never held a share
```

---

## 6. Key processes explained

**The FROST↔PCZT bridge (`konclave-signer`).** FROST signs a *sighash*; Zcash spends live in a
*PCZT* (Partially Created Zcash Transaction). `konclave-signer extract` reads a proven PCZT and
emits the sighash plus one randomizer (`alpha`, the Orchard rerandomization) per real spend;
after the ceremony, `konclave-signer inject` writes each aggregate signature back into the PCZT
and **verifies it as applied**, rejecting an out-of-range index or a non-verifying signature.
This crate was born to resolve the pczt version gap between frost-tools and zcash-devtool, and
is the birth of the orchestrator.

**Key custody & sealing (`secrets.rs`).** A share is never stored in plaintext. It is sealed with
XChaCha20-Poly1305 (passphrase via Argon2id; a sealing key from the OS keychain is coded, but no
build enables a platform backend yet), and unsealed only for the length of a signing ceremony into
an ephemeral private file (`0600` on Unix; in tmpfs where the system has one, otherwise in the
system temp directory), removed by a RAII guard. The `frost-client` configs used by the ceremony are the sealed ones.

**The blind relay (`relay.rs`, `relay-server/`).** An in-memory room mailbox that never parses what
it forwards: public DKG packages, ECIES-sealed round-2 packages and, once every seat has registered
its device key, sealed signing requests (until then a signing request crosses it unsealed, #63). Public by design (CSRF-exempt) yet Host-gated on the loopback
bridge; the standalone hosted version adds CORS + rate-limit + presence pruning.

**Reconciliation (`reconcile.rs`).** A pure "on-chain wins" engine: given the freshly-synced
spendable balance and the wallet's confirmed txids, it promotes a `Sent` proposal whose txid
mined to `Confirmed`, and invalidates (→ `Superseded`) live reservations the chain can no longer
fund, FIFO by `created_at` so every device agrees. Triggered by `POST /api/vault/reconcile`. On the
local bridge the route first reads the send records beside the database: a payment whose send is on
record and not settled is *held* (left out of the funding walk, never superseded), and one whose
transaction the wallet the send used shows mined is recorded as `Sent` first, so it is confirmed in
the same pass.

**ZIP-317 validation (`validation.rs`).** Every value crossing a boundary funnels through the
checked `Zatoshis` type; the fee is estimated per ZIP-317, and a payment/payroll is rejected
before the builder if `sum + fee > available`.

---

## 7. Step-by-step quick reference

The everyday flow, route by route. For a group new to its vault, the plain-language
version, with the day-one checklist and what to do if something stops working, is
[FIRST_DAY.md](FIRST_DAY.md).

1. **Open your vault** (`/vaults`), or import it from a backup. Creating new vaults is closed in the
   app; UC-1 describes how it worked.
2. **Fund it** (`/receive`) - share the shielded address (QR + ZIP-321) and receive ZEC. Test amounts
   only.
3. **Propose a payment** (`/pay`) - amount + recipient; address + balance validated up front.
4. **Approve to quorum** (`/proposals` → a proposal) - approve/refuse; nothing moves until `t`;
   proposals expire.
5. **Sign & send** - on the web, members open the payment and press Sign, and one shielded
   transaction goes out when `t` of them have signed; in the local build the send signs with the
   shares of the first `t` approvers. A preview and an explicit confirmation come first; the key is
   never reassembled.
6. **Payroll** (`/payroll`) - CSV of beneficiaries → one shielded tx, N encrypted memos, approved
   once.
7. **Account** (`/ledger`) - full internal ledger + itemized CSV for the accountant.

To see FROST signing without a vault, open the
[browser signer](https://konclave-demo.vercel.app/#/signer). To run the code locally, see the README's
**Try it** section; the same walkthrough is in-app under `/docs`.

---

## 8. Tips & gotchas

- **Sapling ≠ Orchard.** A Sapling-only destination can lock funds; Konclave decodes the address
  authoritatively (`validate_recipient`) and blocks it with a clear message - heed the warning.
- **Memos need a shielded destination.** Transparent (public) destinations cannot carry a memo; the memo
  field is disabled for them, and a transparent payment is flagged as **public on-chain**.
- **Who signs depends on the build.** On the web, any member can sign an approved payment: approving
  does not pick who signs. In the local build, the ceremony signs with the shares of the first `t`
  members who approved, so approve as the member you intend to sign as.
- **Dry-run first.** The send path has a dry-run that runs the whole ceremony and stops *before*
  broadcast - use it to verify a proposal signs, with zero funds moved. (Note: the dry-run's
  inject verifies the FROST signature it applied, not the full bundle - see the Ironwood note.)
- **In the local build the ceremony takes 30-60s.** `frostd` is started fresh and killed on drop;
  there is no client timeout, so let it finish. On the web, the signatures themselves take seconds
  once the signers are online, and the whole send takes a few minutes, most of it building and
  proving the transaction.
- **Post-Ironwood spends.** A spend of a single legacy Orchard note once failed at signing, on a
  dummy spend the FROST inject did not sign (upstream librustzcash `#2777`). The engine line of
  2026-10-04 (v0.10.0) carries the fix and the coordinator builds with its own builder, so there is
  no workaround to apply.
- **A reload can lose an unsaved `/net` share.** Save it (encrypted IndexedDB) if you want to
  restore without redoing the DKG.
- **The hosted app has no mock data.** It shows only vaults you created. The proof is on-chain -
  run `node scripts/verify-proof.mjs` or see [PROOF.md](PROOF.md).

---

## 9. Honest status ladder

What is shipped, dry-run-only, or roadmap - validated against the code (not just prose):

| Capability | Status |
|---|---|
| Quorum payment (propose → approve → sign → broadcast) via the UI | **Proven on mainnet** (txid `43433a10…`) |
| Private payroll (one shielded tx, N memos) | **Proven on mainnet** (txid `b1e24c07…`) |
| Send from a **real DKG** vault | **Proven on mainnet** (txid `aab00f90…`) |
| **Browser-signed** broadcast (each tab signs in-browser over the relay) | **Proven on mainnet** (txid `3022420a…`) - *two tabs on one machine* |
| Broadcast across **separate physical devices** (carried to a confirmed txid) | **Proven on mainnet** (`aec83baf…`, separate machines over the internet; `2d861b8f…`, from a phone) |
| **Ironwood / NU6.3** (Orchard→Ironwood migration + first Ironwood-pool spend) | **Proven on mainnet** (`54266f47…`, `36c60f1e…`) |
| C6 signer tests (extract/inject vectors) | **Closed** (real Ironwood PCZT vectors, tests green) |
| `/net` multi-device - single-spend live | **Done, history** (the browser-signed broadcast `3022420a…`; `/net` no longer signs payments, proposals are signed from their signing panel) |
| Multi-note signing over the live relay | **Wired + unit-tested; live proof pending** |
| On-device share persistence + sign-after-restore | **Wired + live-exercised; `storage.ts` lacks a direct unit test** |
| Social recovery (RTS) / Inheritance policy engine | **Core proven by tests; not yet wired into a live vault UI** |
| Tauri single desktop binary | **Shipped** (first released as **v0.2.0** on 2026-08-03, now **v0.27.0**, a pre-release; `src-tauri/`: Windows, Linux and Apple Silicon macOS installers, not code-signed or notarized). Open: embedding the orchestrator and the OS keychain (#212), live per-platform hardware validation, and signed installers (#606). The loopback bridge remains the local delivery form; see [ADR-0004](adr/0004-local-http-bridge.md) |

See [CLAIMS.md](CLAIMS.md) and [PROOF.md](PROOF.md) for the authoritative, evidence-linked ladder.

---

*This guide is checked against the code and kept honest. If something here disagrees with the
code, the code wins - please open an issue.*
