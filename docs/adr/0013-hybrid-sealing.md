# ADR-0013: Hybrid post-quantum sealing of the device channel (amends ADR-0012)

- **Status:** proposed. This is a design. **None of it is shipped**: every box a vault's devices
  seal today is X25519 only, and no vault uses a hybrid key. Each slice below is its own PR and its
  own audit, and this file changes when a slice changes the design.
- **Date:** 2026-12-08
- **Issue:** [#643](https://github.com/deegalabs/konclave/issues/643). Depends on
  [#642](https://github.com/deegalabs/konclave/issues/642) (the sealed-format registry, merged in
  #1204) and on [#1205](https://github.com/deegalabs/konclave/issues/1205) (the readers of what the
  device stores refuse a newer version as "update") being released (see D-D).
- **Amends:** ADR-0012 (D1, D2, D6, D8 and its key-hygiene consequence; see D-E and the amendment
  recorded in that file).
- Code references are to `staging` at 1669f9ad unless a line says otherwise.

## Context

"Hybrid" here means X25519 combined with ML-KEM-768, not the KEM+DEM envelope that #63 introduced
and the code already calls a hybrid envelope.

What a vault's devices seal to each other is sealed today with X25519 + HKDF-SHA256 +
XChaCha20-Poly1305 in `konclave-seal`: the signing request, the creation round-2 boxes and the
hand-off of the vault secret S, which cross the relay, and the viewing-key answer, which the
coordinator returns over HTTPS. An adversary who records them now and has a quantum computer later
opens them. This is "harvest now, decrypt later", and #643 closes it **for what is sealed after a
vault's floor** (D-F). What crossed before, including everything sealed when a vault was created under
an earlier creation protocol, keeps the protection it had.

What #643 does **not** close, stated up front:

- The hosted coordinator holds each vault's viewing key and reads its books (CLAUDE.md §6, principle
  4), so it has the plaintext whatever the sealing.
- The rest of the members' HTTPS traffic to the coordinator (reads, writes, the read key in each
  request) rides TLS, and the post-quantum status of that hop is not measured.

#642 gives every sealed container a version carried in a field it already has (wire `kind`, export
`version`, record `v`) and one registry, `konclave_seal::formats`, that decides which versions a build
produces and accepts, with a newer version refused as `update`. #643 adds the hybrid versions inside
that registry. Version numbers in this ADR are always the registry's.

## Decisions taken (maintainer, 2026-12-08)

| # | Decision |
|---|---|
| 1 | Accept the unaudited post-quantum crates (`ml-kem`, `x-wing`), with the Known-limits sentence below published, under the merge gates below. Revisit if an audit of `ml-kem` or `x-wing` is published. |
| 2 | The hybrid secret is a fresh random 32-byte seed, never derived from the share or from S. It is stored sealed at rest and carried in the backup. |
| 3 | Order: #642, then #643, then the key material of the next signing milestone. That key agreement must not cross the relay classically; it rides the creation-protocol-5 hybrid family (slice 11). |
| 4 | Rotation of the vault secret S is out of scope here; it is the first cut after #643. |
| 5 | Close the remaining plaintext paths after a census of the vaults that use them. Owned by the coordinator's own work, not by this ADR's slices. |
| 6 | One hybrid seed per seat. A member's second device gets the seed only from a fresh backup made on the first. |

### Decision 1 conditions: merge gates, enforced per slice

| Gate | Slice 2 (step 0) | Slice 3 (box) | Slice 4 (statement) | Slice 8 (request v3) | Slice 10 (answer v2) | Slice 11 (cp 5) |
|---|---|---|---|---|---|---|
| Pins | `ml-kem`, `x-wing` (with its `zeroize` feature on), `rand_core 0.10`, `x25519-dalek 3` and their tree pinned exactly; a dependency-graph test on native AND wasm32 fails on a version or feature change, or on any copy beyond an allowlist that names the duplicates at slice 2 (dalek 2/3 once `x-wing` brings 3; the three `rand_core` and the three `getrandom` versions; amended: Amendment 1 names the seven the allowlist holds) | inherits | inherits | inherits | inherits | inherits |
| Known-answer vectors | upstream ML-KEM-768 and X-Wing vectors, both draft 06 (what the crate implements) and draft 11 (to prove no wire change; if draft 11 changes the wire, slice 2 stops and this ADR is decided again); a small-order X25519 component refused on both encapsulation and decapsulation; run natively AND on wasm32 through vitest over the built `wasm-pkg` | box vectors: fixed seed, ephemeral, nonce, expected bytes | statement message vectors | v3 wire vectors | v2 answer vectors | hello and round-2 vectors |
| Second reader | an independent opener of the upstream X-Wing vectors (a short script in a different language, written from the draft text over an ML-KEM implementation independent of the draft's reference, in `scripts/` with a self-test; amended: Amendment 1) | opens our box vectors | verifies our statement vectors | opens our v3 vectors | opens our v2 vectors | opens our round-2 vectors |

**Enforcement:** one test walks the `konclave_seal::formats` registry **and** a closed list of hybrid
primitives in `konclave-seal` (`HYBRID_PRIMITIVES`: the upstream vectors, the box
`konclave-xwing-box-v1`, the statement `konclave-device-key-v1`), and requires, for every hybrid
family version and every listed primitive, a hash-pinned vector file and a passing second-reader run
in the same CI job. A version or primitive with no vectors fails CI, from slice 3 on (amended: Amendment 1, which names
slice 2's gate).

Two gates are about what runs in production, which CI cannot see: #1205 in production before slice 7,
and the coordinator tripwire (4b) in a release before slice 9. Both go in the release preflight
checklist, each with the command that confirms the live state.

### Known limits sentence (decision 1, as decided)

> If ML-KEM is broken the vault keeps today's security; a defect in the unaudited crates, which would also carry the X25519 half, is not covered by that argument, and vectors plus a second reader are the mitigation.

The release that ships the first hybrid version carries **additional** Known-limits lines, drafted
with that release, covering at least:

1. The rest of the members' HTTPS traffic to the coordinator (reads, writes, the read key in each
   request) is not covered by hybrid sealing, and its post-quantum status is not measured.
2. The coordinator holds the viewing key and the plaintext it is given; hybrid sealing protects
   recordings, not the coordinator.
3. Every web build and every desktop build released before the one that guards record `v` (#1205) can
   drop the seed on a passphrase change, and an export made by such a build carries no seed (D-D). A
   production deploy does not retire open tabs, cached PWAs or installed desktop builds, so this line
   has **no end date**.
4. A coordinator rollback, or an old backup restored onto it, is a trust event for the floors (D-F).
5. The statements are signed by the share: their authority ends when a quantum adversary can forge a
   share signature, which is also when it can forge the spend (a passive threat model).

## Decision

### D-A. Versions, inside the #642 registry

| Family | New version | Carrier |
|---|---|---|
| Signing request | 3 | `kind` `net-sign-request-v3`; `RequestVersion::V3`; its own length cap. **V3's plaintext is V2's after the domain prefix, which is `konclave-sign-request-v3\0` in `konclave_seal::domains`**; the box construction changes |
| Viewing-key answer | 2 | `kind` `konclave-ufvk-sealed-v2` |
| Vault record | 2 | `v: 2` when the seed, a floor or a statement is present |
| Vault export | 3 | `version: 3` when the seed, a floor or a statement is present |
| Creation | cp 5 | the whole creation-protocol rule moves behind the registry in slice 11, so it has one home |

A build that predates a version refuses it with `update` (#642). The `update` refusal stays log-only
and unauthenticated; the device passes the message on and does nothing else with it.

**Readable before produced.** Signing request v3 enters the readable set in slice 8 and the produced
set in slice 9, with the floor; viewing-key answer v2 enters both in slice 10, in the same release, and
the coordinator writes it only to records whose seat's statement enables it. A test holds that every
wire hybrid version in the produced set (request v3, answer v2) has its floor in the sealers. Record v2
and export v3 are produced from slice 7; creation protocol 5 from slice 11. So devices read v3 before
any coordinator writes it, and no build writes v3 without the floor.

### D-B. The KEM and the box

- **KEM: X-Wing (MLKEM768-X25519)**, `x-wing 0.1.1`, implementing draft 06, pinned. Decapsulation only
  through `DecapsulationKeyRejectNonContrib`; a **source scan** (not a type guarantee) fails if
  `konclave-seal` names the accepting `DecapsulationKey` (amended: Amendment 1, the scan runs over
  `crates/xwing-box/src`, the only code that decapsulates).
- **Encapsulation keys are always parsed and checked.** `EncapsulationKey::try_from` checks only the
  ML-KEM half, so registration and sealing also refuse an X-Wing key whose X25519 half has small
  order, with the same check as `seal` today.
- **The box:** `ss = XWing.Encaps(pk)`, then HKDF-SHA256, then XChaCha20-Poly1305 with a 24-byte
  nonce, the shape of today's box. HPKE (code point `0x647a`) is not taken, because that code point is
  being redefined; a split key is not taken, because decision 1 accepted the classical half inside
  `x-wing`.
- **Length-prefixed derivation inputs.** HKDF `info` = `"konclave-xwing-box-v1"` followed by
  length-prefixed family, version, recipient id and `fp = SHA-256(xwing_pk)[..8]` of the key sealed
  to, and, for creation boxes, the payload kind and the from and to seats (bound today too). The
  recipient id is the 64-hex comms key after creation, and `SHA-256(xwing_pk)` for creation boxes,
  where no comms key exists yet. `fp` is also **carried in the clear** in each box, as an addressing
  aid only: it is bound by the derivation, so a changed `fp` makes the box fail to open, and it never
  decides a refusal category on its own (D-C). Body AAD = a length-prefixed encoding of `kind`, the
  sorted box keys and the key commitment below. A test vector pins the bytes.
- **Key commitment:** the shared AAD carries `commit = SHA-256("konclave-body-commit-v1" || K)` of the
  body key, and each opener checks it after unwrapping `K`, so one body cannot be opened under two
  keys to two plaintexts.
- **Box size:** 1,120 (KEM ciphertext) + 8 (`fp`) + 24 (nonce) + 32 + 16 (body key and tag) = 1,200
  bytes.
- **RNG path:** `x-wing` uses `rand_core 0.10`; slice 2 names the RNG it is given on native and wasm32
  (`getrandom` with its wasm backend) and pins it in the dependency-graph test (amended: Amendment 1,
  `xwing_box::OsRng`).
- **New domains** (`konclave-xwing-box-v1`, `konclave-body-commit-v1`, `konclave-device-key-v1`, the
  cp 5 certificate domain, `konclave-sign-request-v3`) live in `konclave_seal::domains` with its `\0`
  terminator convention, under its one-home scan.

### D-C. The hybrid seed: one per seat (decisions 2 and 6)

- 32 fresh random bytes from the platform CSPRNG, the X-Wing decapsulation seed. **One minting
  function, in Rust** (`konclave-seal`), exported through WASM. A source scan holds that no function
  in `konclave-seal` or `konclave-wasm` takes a key package, a share or S and returns the seed.
- **Custody, stated plainly:** like the share, the seed reaches JS memory while the vault is unlocked.
- **Minted once per seat**, by the first device of the seat to unlock on a #643 build (for cp 5, at
  creation: D-G), and copied to other devices only through the export.
- **Statement identity is the signed message, never the signature bytes.** The share's signatures use
  fresh nonces, so two signatures of one message differ; two statements are "the same" when their
  signed messages (vault, seat, package digest, key hash, enabled versions, counter) are equal.
- **The registered key is the source of truth for "stale".** For cp ≥ 5 it is the newest of the pinned
  seat certificate (which counts as counter 0) and any later verified `DeviceKeyStatement`; for cp 3-4
  it is the newest `DeviceKeyStatement` the device verified against its own package. Never a key the
  coordinator serves unsigned.
- **The device keeps a per-seat counter floor and the current statement** in its record. It refuses a
  statement whose counter is below the floor, accepts one at the floor whose signed message equals
  the one it holds, refuses a different one at it, and accepts and raises the floor above it; so a
  replayed older statement cannot change what the device believes is registered. The floor and the
  current statement are sealed record fields, written by the one TS re-sealer, under the monotonic
  rule, and they travel whole in export v3 (D-D).
- **A device with no floor** (a fresh import of an older export, a second device) sets it from the
  statement it signs for its own key, or from the newest statement it verifies for its own key, before
  it trusts any served statement. It signs only after reading the served set, at one above the highest
  counter it sees for its seat. Until then a served statement that disagrees with its own key gives
  `Tampered`, never `stale-key`.
- A device that finds a verified hybrid key registered for its seat, different from its own, does not
  replace it without an explicit member confirmation.
- **Stale key versus tampered is decided from local state only.** The device reports `stale-key`
  ("this seat's key was set on another device; restore a backup from it") only when its own key
  differs from the newest verified registered key for its seat, which it knows before reading any box;
  the box's cleartext `fp` must then equal that registered key, as a consistency check. Every other
  failure is `Tampered`. No wire field can turn a tamper into a "restore a backup" prompt, and a box
  with a forged `fp` does not open (D-B).
- Boxes stay addressed by the 64-hex comms key.
- **Re-offer after a restore:** on every unlock a #643 device re-offers its current statement if the
  coordinator's served set lacks it; the coordinator accepts it only through the D-E rule (a higher
  counter, or the same signed message). This is how a floor lost to a coordinator restore comes back.
  A re-offer that collides with a different statement at the same counter is refused as a conflict
  that names the seat; it does not invalidate the seat's statements already held.
- **Fresh keys for later secrets:** the rotation of S (after #643) and the key agreement of the next
  signing milestone are sealed to fresh per-event keys, never to the seat's seed key, so they keep
  their forward secrecy if the seed and the share ever stop being held together.
- **Cost, stated as a limit:** a member's second device needs a fresh backup from the first device.
  Restoring an export with no seed is treated as a second device: if the seat has no key it mints; if
  it has one it asks; under the floor it cannot sign until it holds the seat's seed.

### D-D. At rest and in the backup

- New sealed fields on the record (the seed, the device floor, the per-seat counter floor and current
  statement), under the same PBKDF2 key, AAD `konclave-kem-at-rest`. Record `v: 2`.
- **Precondition, a release gate.** Builds before #1205 do not read the record's `v`, and their
  passphrase change and seal upgrade copy every field and rekey only the ones they know, so an unknown
  seed field stays sealed under the old passphrase and stops opening. So **#1205 must be released and
  in production before slice 7 ships**, and Known-limits line 3 stays with no end date. Slice 7 also
  bumps `DB_VERSION` (`ui/src/storage.ts`, today 1) as a fence, so a build that predates it cannot open
  the upgraded store at all and so cannot rekey it. Such an old build shows its generic "failed to open
  the local database" error, not "update"; the release notes say so. A web rollback below #1205 is
  treated as a seed-loss event in the runbook.
- **One re-sealing function in TS** for these fields, called by every writer: save, seal upgrade,
  passphrase change (whose guard covers only the viewing-key and secret ciphers today; the new fields
  join it), import, export, mint, re-mint after confirmation, and floor update. A source scan holds
  that no other code writes these fields, and the re-sealer itself refuses to lower either floor.
  Red test: after a passphrase change on a #643 build, the seed still opens with the new passphrase.
- **A seed that does not open** with the key that opened the share is **reported** in its own
  category ("this device's sealing key cannot be opened; restore a backup"), never silently
  re-minted, never `wrong-passphrase` or `tampered`. Re-minting is only the explicit member action of
  D-C.
- **The device floor and the per-seat counter floor are monotonic:** importing a v2 export over a v3
  record, or any write, never lowers either.
- An export made by a build before #1205 drops the seed silently; the import of such a file is treated
  as a second device (D-C). Export `version: 3` carries the seed, the format floor, the per-seat
  counter floor and the current statement inside the encrypted payload. A build with #642 but without
  #643 refuses v3 with `update` rather than importing it and dropping the seed.
  `scripts/open-export.mjs` learns v3 in the same PR and reports whether the seed is present.
- **Passkey unlock:** the passkey wrap holds only S, and the device key comes from the share, so a
  passkey-only session already cannot open sealed requests or answers. The seed sits at the share's
  tier, needs the passphrase like the share, and does **not** go in the wrap.

### D-E. Registration: the hybrid key's own writer (amends ADR-0012)

- A `DeviceKeyStatement` in `konclave-seal::share_sig`, **one statement per seat covering every hybrid
  family**: vault id, seat, package digest, SHA-256 of the hybrid public key, the set of family
  versions it enables, and a counter. Signed by the seat's share, under a new domain
  `konclave-device-key-v1`. **Built in Rust from typed fields:** the builder derives the public key
  from the seed and the enabled set from the registry inside Rust, and never takes the key hash or the
  versions from JavaScript or the coordinator.
- **ADR-0012 amendment, clause by clause:**
  - ADR-0012 D1 ("each seat's share signs exactly one certificate"): amended to "one certificate, plus
    `DeviceKeyStatement`s under their own domain, with a strictly increasing counter".
  - ADR-0012 D2 (the domain list and its rules): the new domain `konclave-device-key-v1` joins the
    list, and **all of D2's rules apply to it unchanged**, plus a cross-domain test that a seat
    certificate's bytes do not verify as a statement and back.
  - ADR-0012 D6 (the comms binding, `bundle_invalid` for one seat signing two different statements,
    and "one writer of the device registry"): `DeviceKeyStatement`s with distinct counters are carved
    out of `bundle_invalid`; two statements with the **same** counter and different signed messages
    stay `bundle_invalid`. The hybrid key's writer is a second registry writer, of its own file only.
  - ADR-0012 D8 ("the share signs nothing new beyond the certificate"): amended for this one statement
    type only.
  - The key-hygiene consequence (the share signs as little as possible): accepted for this statement,
    because only the share is verifiable by a device against its own package. Alternative considered
    and not taken: signing the statement with the pinned Ed25519 write key, which respects D8 but loses
    the device's check against its own package.
  - For cp ≥ 5 the first statement is the seat certificate itself (counter 0), which carries
    `SHA-256(xwing_pk)` (D-G). The cp 5 certificate message is the cp 3/4 message with one
    length-prefixed 32-byte field appended, under a new certificate domain version, so a cp 3/4
    verifier refuses it rather than reading it short.
- **One source of "which version a seat reads":** V3 and the floor read only verified statements. The
  unauthenticated `reads_sign_request` field stays for the V1/V2 choice only and is never consulted for
  hybrid versions.
- **Device-side flow:** building, signing and verifying the statement is built in slice 6 (library
  only) and wired, with the offer and re-offer on unlock, in slice 9, the release of the floor.
- **Storage and home:** statements and the floor live in their **own file per vault**
  (`device-statements.json`), written only by the #643 writer, which lives in `orchestrator` beside the
  seat registry, never in `helper-server` (which maps HTTP only). No pre-#643 build opens it, so none
  of the writers that rewrite a device record whole (`write_device_records`, `record_seat_report`,
  `record_pinned_seats`) can clear them.
- **Rule:** the hybrid key and its statement change only by a newer valid statement from the same seat
  (a strictly higher counter). A registration that lacks them never clears them.
- **Red tests:** (0) a statement with a counter below the device's floor is refused, one at the floor
  with the same signed message and another signature is accepted, a different message at the floor is
  refused; (0b) after a fresh import, a replayed older statement gives `Tampered`, not `stale-key`;
  (1) register a valid statement for seat 1, then `offer_device` for seat 1 with the same keys, no
  statement and the read key: the statement remains, and the version choice still gives V3; (2) a
  `device-statements.json` fixture survives a `record_seat_report` and a `record_pinned_seats` run.
- Offered to vaults with creation protocol 3 or later only; older vaults re-create.

### D-F. The floor, inside the writers and on the reader

- Whether a request crosses the relay classically is decided by the coordinator when it writes. A
  device refusal comes after the classical copy has crossed. So the property "this vault's requests
  are no longer sealed classically" holds only because the coordinator refuses to write below the
  floor; the device check makes a downgrade visible and stops the signature. **The device floor
  detects a buggy or rolled-back coordinator, not a hostile one**: a hostile coordinator has the
  plaintext anyway.
- **The floor is an argument of the sealing functions themselves, as a type.** `seal_request_wire_in`,
  `seal_to_devices`, the viewing-key answer writer and the creation sealer take a `Floor` value and
  refuse a version below it. `Floor` is built from verified statements (or, for creation, from the
  creation protocol), never from a bare number, and a **source scan** (not a type guarantee: the
  loader lives in another crate, so the constructor is public) holds that only the
  `device-statements.json` loader and the creation path build one, so no caller seals without one. Today's
  `seal_request_wire` (`orchestrator/src/net_send.rs`, which pins V1, called from
  `orchestrator/src/send.rs`) is removed or routed through the floor. A source scan asserts there is
  no other sealing entry point outside `konclave-seal`. The scan covers every `pub` sealing primitive
  (`seal`, `seal_body`, `seal_key_box`, `seal_v2`, `seal_to_devices`) and the wasm exports `sealTo`,
  `sealToSeat` and `sealBody`: each is made crate-private, or takes the floor, or is listed in the
  scan's allowlist with the reason (for example the wasm creation sealer, which takes the floor from
  the creation protocol). `publish_request` (plaintext, with a test-only caller) is removed. On the
  device the reader's floor is a separate type, built only by the record loader of D-D.
- **The viewing-key answer has one writer**, in `konclave_seal::ufvk` beside `read_answer`, which takes
  the floor and the records and decides plaintext, v1 or v2; `helper-server` calls it and maps the
  result to HTTP. Today that decision lives in the route itself.
- **Red test at the send path:** drive `net_prepare_send_gated` with `fixed_clock_gate`, a recording
  `Transport` and the existing fake-binary fixtures (the module already forbids its tests from reaching
  the live gate and so the real clock). With the floor at 3 and one recipient lacking a hybrid key, it
  returns the floor refusal, checked by its category, and the transport records **no post**. Green
  twin: with every recipient hybrid, exactly one post, a V3 request, and no X25519 box in it.
- **One function, two callers:** `konclave_seal::formats::accepts(family, version, floor)`, called by
  the coordinator's writers and the device readers.
- **Device:** `read_classified` **and** `ufvk::read_answer` take the floor as a required argument. The
  device keeps its own floor in its record (`v: 2`), monotonic (D-D). For cp 3-4 it learns the floor
  from statements it verified against its own package (built in slice 6, wired in slice 9 with the
  floor, so no build has a floor learned unverified). For cp ≥ 5 the floor is set at the pin (D-G).
- **Coordinator:** a per-vault floor per family, kept by `orchestrator` in `device-statements.json`,
  set when the seat of every record a request is sealed to has a verified statement, and for cp ≥ 5 at
  the pin. No public route lowers it.
- **Choice of version:** V3 whenever every recipient has a verified hybrid key, never mixed; a device
  advertises (in its statement's enabled set) only versions its build reads. A V3 request that does
  not fit is `TooLarge`, never a fallback to V2. Red test: with every recipient hybrid,
  `version_for(actions > cap_v3)` is `None`. Slice 8 is also the first to wire `version_for` into the
  send path, which today seals V1 through `seal_request_wire`.
- **Liveness:** once floored, a seat that registers from an old build cannot receive, and blocks every
  send that needs it. The send refusal names the seat and says "update Konclave on that device"; the
  floor is not lowered. The enabled set is per seat while the seed is shared by the seat's devices, so
  a second device of a seat on an older build gets `update` for what the newer one enabled.
- **Capacity, a stated limit (estimated, pinned by test in slice 8):** about 20 actions at 1 to 3
  devices, 16 at 16, 12 at 32 (v2: 21 to 19).
- **Rollback.** A coordinator rolled back below #643 cannot sign for a floored vault, **and could
  expose a request if it wrote one** (it would seal classically). Before any coordinator rollback, the
  floored vaults are counted (a note in `deploy/helper/README.md`). `docs/RECOVERY.md` gains: a
  restore older than a floor's creation brings back a `device-statements.json` without that floor; the
  floor returns when the devices re-offer their statements (D-C), and until then the census lists the
  vaults whose floor regressed.
- **Fail-closed tripwire (slice 4b), shipped in a release before slice 9.** The coordinator refuses a
  creation with a protocol above a `MAX_CREATION` it knows, in the same function as `creation_min`
  (`helper-server/src/main.rs`, today only a lower bound), and in builds before slice 9 it refuses any
  classical seal, by either writer (the signing request and the viewing-key answer, including its
  plaintext fallback), for a vault that has a `device-statements.json`. From slice 9 the floor recorded
  in that file decides, and the tripwire remains only for a file the build cannot read. So a
  coordinator rolled back to a build after the tripwire fails closed instead of sealing classically.
  The cp 5 pin is written through the `device-statements.json` writer. Slice 11 moves both bounds into
  the registry.
- **Decision 5:** the claim "sealed only in hybrid" is made per floored vault, never globally, until
  decision 5 is done.

### D-G. Creation protocol 5

- **The creation key is the seat's seed key**, **minted fresh for each ceremony attempt** (a failed
  or abandoned attempt's seed is discarded). The same key goes into the seat certificate (D-E), so the
  registered key exists from the pin. An ephemeral creation key was considered; the seed key is kept
  because one key then serves creation and registration. **Stated cost:** creation has no forward
  secrecy beyond the seed. Later secrets use fresh keys (D-C).
- **How the full key reaches the coordinator:** the 1,216-byte X-Wing key travels in the seat's report
  at the pin, and the coordinator accepts it only if its SHA-256 equals the hash in that seat's cp 5
  certificate.
- **Floored at creation:** for cp ≥ 5 the floor is set at the pin, and the coordinator never writes a
  classical version for a cp ≥ 5 vault, including the viewing-key answer a device fetches right after
  the pin.
- How each seat's hybrid key enters the ceremony itself is specified, with its vectors and red tests,
  in slice 11's PR.
- Sizes: a 1,216-byte key per seat and +1,120 bytes per round-2 box; far below the relay's 128 KiB cap
  at 16 seats (estimated; pinned in the slice).

## Slices (each its own PR, each audited; order fixed)

1. This ADR + the ADR-0012 amendment.
2. Step 0: the `hybrid` feature with pins, upstream known-answer vectors (draft 06 and 11, small order
   on both sides), the second reader of the upstream vectors, a wasm32 build with the vectors run
   through vitest, the module-size delta, the dependency-graph test (native and wasm32) and the dalek
   2/3 split; no product call.
3. Hybrid box seal/open, with length-prefixed inputs, `fp` and key commitment (amended: Amendment 2
   splits it into 3a, the neutral box, and 3b, the `konclave-seal` adapter).
4. `DeviceKeyStatement` and the ADR-0012 amendment in code.
   4b. Coordinator tripwire (D-F), in a release before slice 9.
5. Coordinator `device-statements.json` with its own writer in `orchestrator`.
6. Seed: one Rust minter, random only, the derivation scan, the per-seat rule and counter floor, the
   `stale-key` and seed-cannot-open categories, the statement builder and verifier. Library only.
7. Record `v: 2` and export `version: 3`, the one TS re-sealer and every writer, the `DB_VERSION`
   fence, `open-export.mjs`. **Ships only after #1205 is in production.**
8. Signing request v3, readable only: `RequestVersion::V3`, caps, `TooLarge`, `version_for` wired into
   the send path.
9. The floor inside the writers and on the readers, and v3 into the produced set; the device flow that
   signs, offers and re-offers the statement on unlock.
10. Viewing-key answer v2, through its one writer in `konclave_seal::ufvk`.
11. Creation protocol 5, floored at creation.
12. A staging run with one seat left on an old build and one seat on two devices; then claims. Staging
    runs on mainnet: the live send in this slice is broadcast by the maintainer only.

Slices 4 to 6 come before the seed is used by anything; slices 8 to 10 ship in one release, and the
readable-before-produced rule (D-A) makes the order hold in code, so no build ever has a v3 writer
without the floor.

## Questions decided with this ADR (maintainer, 2026-12-08)

| # | Question | Decision |
|---|---|---|
| 1 | Does the creation-protocol rule move into the registry at cp 5? | Yes: the whole rule moves behind the registry in slice 11, which deletes the old check, held by a source scan |
| 2 | Retire the v1 request and the v1 viewing-key envelope globally or per floored vault? | Per floored vault; a global retirement is decided at the first release after the decision 5 census |
| 3 | A floor when every record a request is sealed to has a verified statement, or only when all n seats do? | Every sealed-to record's seat, safe only with D-E's own file. Open for slice 9: whether a request sealed to the up-to-date subset may go out when that subset reaches the threshold, which would amend ADR-0012 D6's "sealed to the records that carry a seat and a write key" |

## Consequences

- Good: relay recordings of v3 requests and cp 5 creation rooms, and recordings of the coordinator's
  HTTPS answer that carries the viewing key (v2), no longer open to a quantum adversary, if ML-KEM
  holds, for what is sealed after a vault's floor. The coordinator has the plaintext regardless.
- Cost: two unaudited crates and a second X25519 stack in the module (decision 1); about one action
  less per request at small vaults and a third less at 32 devices; a member's second device needs a
  backup from the first (decision 6); old builds refuse new versions with `update`; a floored vault
  blocks sends while one of its seats runs an old build (D-F).
- No public claim that a vault is post-quantum protected is made before slice 11 ships, and then only
  for a vault created under creation protocol 5, only about recordings, and with the Known-limits lines
  above. A vault created earlier is described by what is sealed after its floor ("its requests are
  sealed only in hybrid"), never as protected.
- Pinned versions (slice 2): `x-wing =0.1.1`, `ml-kem =0.3.4`, `x25519-dalek =3.0.0`, `rand_core
  =0.10.1` and `getrandom =0.2.17`, in `crates/xwing-box/Cargo.toml` (features as resolved: `zeroize`
  on `x-wing`; `hazmat` and `zeroize` on `ml-kem`; `static_secrets` and `zeroize` on `x25519-dalek`).
  The features, like the whole tree, are pinned by the snapshot
  `crates/xwing-box/tests/dependency-graph.txt`, not by the manifest.

## Amendment 1: the crate seam and the RNG of step 0 (slice 2, 2026-12-10)

**Status:** ratified by the maintainer, 2026-12-10. The rest of this ADR keeps its own status above.

Slice 2 found seven places where this file's words and the built step 0 differ. Each is decided here
rather than left to the code.

- **Where the box lives.** The KEM crates are reached through one crate, `crates/xwing-box`, not
  through a `hybrid` feature of `konclave-seal`. It owns the pins, the small-order check on a
  recipient key and the upstream vectors; `konclave-seal` depends on it from slice 3. A test reads
  the resolved graph of the whole workspace (`cargo tree -i`, every feature of every member on,
  normal and build edges, native and wasm32), so a renamed or optional entry is caught too: `x-wing`
  is reached only from `xwing-box`, `ml-kem` only from `x-wing` and `xwing-box`, and `xwing-box` only
  from `konclave-wasm` and (from slice 3) `konclave-seal`. The box is a sealing primitive outside
  `konclave-seal`, so that last rule keeps D-F's floor whole: no other crate can seal around it. The
  `hybrid` feature named in slice 2 is a feature of `konclave-wasm`, off by default, that links
  `xwing-box` only to run the vectors on wasm32; no product code calls it, and a test holds that the
  module built without it carries no `xwing-box`. The module the app ships still changes in slice 2,
  for one reason: `module-lattice 0.2.6` (under `ml-kem`) needs `ctutils >= 0.4.7`, which moves the
  lockfile's `ctutils` from 0.4.6 to 0.4.7 for every crate that links it, the module included. The
  module built from the base tree with only that bump is byte-identical to slice 2's (checked
  2026-12-10, sha256 `2580b0fc…`, 1,653,087 bytes). From slice 3, when the default build links the
  box through `konclave-seal`, a test holds that it resolves `xwing-box` without its `kat` feature
  (randomness given by the caller), replacing the feature-off assertion rather than deleting it.
- **Where D-B's source scan runs.** The scan that refuses x-wing's accepting `DecapsulationKey` runs
  over `crates/xwing-box/src`, the only code that decapsulates (`tests/accepting_key.rs`), not over
  `konclave-seal`, which never names `x-wing`. The X-Wing key check has one home,
  `check_recipient_key`. It is equivalent to the classical box's small-order check in `konclave-seal`
  (both refuse exactly the points of small order, in every spelling), not the same function: they
  check different keys on different `x25519-dalek` versions.
- **Small order on encapsulation.** `x-wing 0.1.1` checks a non-contributory X25519 result only on
  decapsulation. `xwing-box` checks the recipient key's X25519 half before it encapsulates
  (`check_recipient_key`), and the gate's "refused on both encapsulation and decapsulation" is met by
  that check plus the crate's refusing decapsulation key.
- **The RNG on native and wasm32.** The RNG `x-wing` is given is `xwing_box::OsRng`, behind the
  crate's `getrandom` feature, so the native sealer of slice 3 and the module use one source. It
  implements `rand_core 0.10` over the `getrandom 0.2` the module already links (`js` backend,
  `crypto.getRandomValues`, on wasm32, which `xwing-box`'s own manifest enables; the OS source natively). No new
  `getrandom` version enters the module. A failure of the source panics, because `rand_core 0.10`'s infallible
  RNG trait has no error to return, and a box sealed without randomness is worse than a refusal.
- **What the allowlist covers in the module.** The duplicates the `hybrid` feature adds to the module
  are three: `x25519-dalek` 2/3, `curve25519-dalek` 4/5 and `digest` 0.10/0.11. The module already
  links two `crypto-common`, `cpufeatures` and `rand_core` without it. A test fails if the feature
  adds any other second copy, on native or wasm32. The lock-wide allowlist names seven crates: these
  three, plus `crypto-common`, `cpufeatures`, `rand_core` and `getrandom`, which the workspace already
  carried in two or three versions.
- **The second reader.** The gate row asked for "a short script in a different language over a
  reference X-Wing implementation". The script built (`scripts/xwing-second-reader.py`) is not over
  the reference: it writes the X-Wing key derivation, encapsulation, decapsulation and combiner, and
  RFC 7748's X25519, from the draft's text, and runs ML-KEM-768 through `kyber-py` 1.0.1 (pure Python,
  FIPS 203, installed by hash). This is the stronger check: the draft's vectors are generated by its
  own reference (`spec/xwing_test.py` at tag `draft-connolly-cfrg-xwing-kem-06` writes
  `test-vectors.json` from `spec/xwing.py` and its `mlkem.py`), so running that reference would only
  re-read vectors it produced. A reader written from the text over another ML-KEM agrees with them
  only if the text, the vectors and the `x-wing` crate agree.
- **The registry walk.** `HYBRID_PRIMITIVES` in `konclave-seal` starts in slice 3, when `konclave-seal`
  first depends on the box, so the Enforcement paragraph's "from slice 2 on" reads "from slice 3 on"
  for the walk. Until then the gate is the `xwing-box` tests, the wasm32 vitest run and the second
  reader, all three reading the vector files against one list of hashes,
  `crates/xwing-box/tests/vectors/SHA256SUMS`. They run in one CI job, `Hybrid box (vectors on
  wasm32, second reader)`; the Rust tests also run in the workspace job. That job blocks a merge
  only as a required check: ratifying this amendment makes it one on `staging` and `main`, set once
  slice 2 is merged; until then it is not a merge gate. On `staging` it is set right after slice 2
  merged; on `main` it is set with the release that brings the job to `main`'s CI, since a required
  check that `main` never runs would block every pull request to it. From slice 3 the same job also runs the walk
  (`cargo test -p konclave-seal` over `HYBRID_PRIMITIVES`), so the walk and the second reader keep
  sharing one job as the Enforcement paragraph asks.

## Amendment 2: the neutral box of slice 3 (slice 3a, 2026-12-10)

**Status:** ratified by the maintainer, 2026-12-10. The rest of this ADR keeps its own status above.

Slice 3a built the box in `crates/xwing-box` and found places where this file's words and the built
box differ. Each is decided here rather than left to the code.

- **Slice 3 is two PRs.** 3a is the neutral box in `xwing-box`: seal and open, the one encoder of the
  derivation inputs, a refused empty label, and committed neutral and refusal vectors that the second
  reader opens and refuses. 3b is the `konclave-seal` adapter: the label `konclave-xwing-box-v1` in
  `konclave_seal::domains`, the family, version, recipient id and creation fields, the body AAD and
  the key commitment through the same encoder, the Konclave vector, `HYBRID_PRIMITIVES` and its walk,
  the default-build test that `xwing-box` resolves without `kat` (Amendment 1), and the box vectors
  run on wasm32 through vitest. No product code calls the box before 3b. This amends "each slice is
  its own PR" for slice 3 only. The slice 3 column of the gates is met when 3b merges: the
  second-reader row is met in 3a; the known-answer row, which runs the box vectors natively in 3a,
  runs them on wasm32 in 3b. Until then 3a is held by the interim gate of Amendment 1 (the
  `xwing-box` tests, the wasm32 run and the second reader over one `SHA256SUMS`, in the `Hybrid box`
  job, a required check), now covering the two box files; the Enforcement walk starts in 3b. 3a is
  opened only after slice 2 is merged and that job is required on `staging` and `main`.
- **The exact layout of the derivation inputs.** D-B lists the inputs; the order and encoding are:
  `info = enc(label) || enc(field_1) || ... || enc(field_n) || enc(fp)`, where `enc(x)` is the length
  of `x` as a 4-byte big-endian integer followed by `x`, the label is never empty, and `fp =
  SHA-256(xwing_pk)[..8]` of the key sealed to is always last. This order replaces D-B's enumeration,
  whose natural reading puts `fp` before the creation fields. HKDF-SHA256 takes no salt (RFC 5869's
  default, 32 zero bytes) and is expanded to 32 bytes; XChaCha20-Poly1305 takes an empty AAD (the box
  binds its context through `info`; the body AAD of D-B is the body's, not the box's). The box on the
  wire is `ct (1,120) || fp (8) || nonce (24) || AEAD output`. The opener derives with **its own
  key's** `fp` and refuses a box whose carried `fp` differs, so a box naming another key does not
  open even when its tag was made for that `fp` (D-C's "a box with a forged `fp` does not open"). That
  refusal is reported as `tampered`, the category of a failed tag, so `fp` still decides no category
  of its own. A refusal vector pins it. In 3b, the label is the `konclave_seal::domains` constant; whether the
  bytes given to the encoder include its `\0` terminator, and the byte encoding of each field (family,
  version, recipient id, and for creation boxes the payload kind and the from and to seats, in that
  order), are fixed in 3b's PR with the Konclave vector, whose `info` bytes this file then records.
  Every value a classical caller binds today through the AEAD's associated data becomes one of these
  fields; none is left in an associated data the hybrid box does not have.
- **What the second reader checks, and what holds the layout.** The second reader checks the
  primitives independently: the X-Wing encapsulation and decapsulation, the fingerprint, HKDF-SHA256
  and XChaCha20-Poly1305 are written there from their texts. The layout above it shares with the
  Rust, so it cannot see a layout written the same wrong way twice. That is held instead by the worked
  example below, whose `info` bytes a reader checks by eye against the paragraph above and a test
  (`crates/xwing-box/tests/sealed_box.rs`) compares with a hand-written literal; by a neutral vector
  with four fields and an empty one in the middle, so the position of `fp` is visible; and by the box
  half of the second reader being rewritten from this amendment alone, without the crate, before 3b
  records the Konclave vector. Worked example (neutral vector 0: label `xwing-box-neutral-test-v1`,
  fields `family`, the four bytes `00000001` and `recipient-0`, then `fp`), 74 bytes:
  `00000019 7877696e672d626f782d6e65757472616c2d746573742d7631 00000006 66616d696c79 00000004
  00000001 0000000b 726563697069656e742d30 00000008 2e816deebcd76c5c` (spaces for reading only).
- **The box does not commit to its key.** XChaCha20-Poly1305 lets a dishonest sealer make one box that
  opens under two sets of fields. The crate's documentation says so; a caller never opens one box
  under more than one candidate set of fields, and commits separately to what must not change. The
  commitment itself is 3b's, through the body commit of D-B.
- **What the allowlist covers.** The lock-wide allowlist names seventeen crates, not seven: the seven
  of Amendment 1, plus ten pairs the box's symmetric half sits beside (`aead`, `block-buffer`,
  `chacha20`, `chacha20poly1305`, `cipher`, `hmac`, `inout`, `poly1305`, `sha2`, `universal-hash`).
  The box uses the lines the classical box already links (`chacha20poly1305 0.10`, `hkdf 0.12`, `sha2
  0.10`). The newer lines come in through `zcash_note_encryption` (the AEAD chain), `bip32` (`hmac`,
  `sha2`) and the 0.11 digest line (`block-buffer`); eight of the ten pairs were already in the
  `konclave-wasm` module, and `hmac` and `sha2` have one version there, so the module's duplicates
  stay the three Amendment 1 names, and the test that fails on any other copy in the module is
  unchanged.

## Amendment 3: the Konclave fields, the envelope and the commit (slice 3b-1, 2026-12-10)

**Status:** ratified by the maintainer, 2026-12-21. The rest of this ADR keeps its own status above.

Amendment 2 left three things to 3b: the label's bytes, the encoding of each field, and the body AAD
and key commitment of D-B. This amendment fixes them. A reader can rebuild every byte of a Konclave
box, an envelope's body, its associated data and its commit from this text and Amendment 2 alone;
the second reader is written that way. It also refines D-B in the places named below.

- **Slice 3b is two PRs.** 3b-1 is this text, the adapter in `konclave-seal`, the Konclave vector and
  the second reader of the whole envelope. 3b-2 is the `kat` split of `konclave-wasm`, the box
  vectors on wasm32 and the `HYBRID_PRIMITIVES` walk. The adapter is behind a `hybrid` feature of
  `konclave-seal` that no product crate turns on, so 3b-1 changes no production wire and no existing
  vault. Product use starts with the family writers of slices 8 to 11.
  This refines Amendment 2: the slice 3 column of the gates is met when 3b-2 merges; until then 3b-1
  is held by the interim gate of Amendment 1, which also covers the Konclave vector file. It refines
  Amendment 1: the test that the module carries no `xwing-box` stays until a product crate turns on
  `konclave-seal`'s `hybrid` feature, and is then replaced by the test that `xwing-box` resolves
  without `kat`; the `HYBRID_PRIMITIVES` walk starts in 3b-2.
- **The label** is 22 bytes: the 21 ASCII bytes `konclave-xwing-box-v1` and one zero byte, the
  `konclave_seal::domains::XWING_BOX_V1` constant passed to the encoder as it stands, terminator
  included. The length prefix already ends the label; the terminator is kept so the constant has one
  spelling everywhere. This refines D-B, which writes the label without it.
- **The fields, in order,** each passed to the one encoder of Amendment 2 (4-byte big-endian length,
  then the bytes), with `fp` after them:
  1. **family**: the family's registry name in ASCII (`sign-request`, `ufvk-answer`, ...), the name
     `Family::from_name` reads and `Family::name` writes, from one table; for creation boxes the
     ASCII word `creation`.
  2. **version**: the family's registry version number (Version numbers in this ADR are always the
     registry's), or the creation protocol, as a 4-byte big-endian integer, never 0. The adapter
     checks the family by its type and refuses version 0; whether a version is one the registry
     lists for that family is checked by the family writers of slices 8 and 9, which hold the
     registry's floor.
  3. **recipient id**: 32 raw bytes. After creation it is the recipient device's comms key (the
     X25519 public key the classical box seals to); for creation boxes it is `SHA-256(xwing_pk)` of
     the key sealed to, computed by the sealer from that key and by the opener from its own key,
     never passed in. This refines D-B, which names the comms key in its 64-hex wire spelling: the
     field is the key, the hex is how JSON carries it.
  4. for creation boxes only: **kind**, the payload kind in ASCII (`r2` for a round-2 package,
     `vsec` for the vault secret), then **from** and **to**, the sending and receiving seats, each a
     2-byte big-endian integer.
  Every value the classical sealing binds through its associated data is one of these: the key
  box's associated data (the recipient's public key) is the recipient id; the creation sealing's
  (`konclave-dkg-v2 {kind} ` then from and to) is the label, family, version, kind, from and to.
- **The hybrid envelope** carries one body to several devices. The sealer draws a random 32-byte body
  key `K` and computes `commit = SHA-256(c || K)`, where `c` is 24 bytes: the 23 ASCII bytes
  `konclave-body-commit-v1` and one zero byte (`konclave_seal::domains::BODY_COMMIT_V1`). This refines
  D-B, which writes the domain without the terminator. The body is XChaCha20-Poly1305 under `K` with
  a random 24-byte nonce, written `nonce (24) || AEAD output (ciphertext, then the 16-byte tag)`,
  with associated data `enc(kind) || enc(id_1) || ... || enc(id_n) || enc(commit)`: `kind` is the
  envelope's kind string in ASCII, `id_1 < ... < id_n` are the recipient ids of its boxes as raw 32
  bytes in unsigned lexicographic byte order, and `enc` is the same encoder. This refines D-B's
  "sorted box keys": the raw ids, not their hex. Each recipient gets the box of Amendment 2 over the
  32-byte plaintext `K`, a 1,200-byte box, with the device fields above. The envelope is the kind,
  the body, the commit and the boxes keyed by recipient id; its JSON spelling belongs to each
  family's writer (slice 8 and on), which refuses, as `tampered`, box keys that are not 64 lower-case
  hex or that name one id twice.
- **Opening an envelope**, in this order: an envelope with no box for this device is refused as
  `not-a-recipient` before anything is opened; check the kind by the sealer's rule (not empty, ASCII,
  else `tampered`); open this device's box under the one set of fields its family fixes, which gives
  `K` (32 bytes, else `tampered`); recompute the commit from `K` and compare it with the carried one
  in constant time, refusing a difference as `tampered`, before the body is touched; rebuild the
  associated data from the kind, the ids of the boxes the envelope carries and the commit; open the
  body. A body moved under another box set, another kind or another commit does not open. Past the
  first answer, every refusal that comes from what the envelope carries is `tampered`. A context the
  caller passes wrong (a version 0, a field too long) is a caller error, `context`, checked after
  the kind: a wrong context with a bad kind answers `tampered`, which tells the caller nothing it
  does not hold.
- **Opening a creation box:** the opener computes its recipient id from its own key, as it does `fp`,
  and takes `from` from the room sender, never from a field it is handed. Every refusal of the box
  (length, small order, tag) is `tampered` to the caller, as in D-C.
- **Key commitment rules.** (a) The box opener has exactly two callers,
  both in `konclave-seal`: the envelope opener, which checks the commit, and the creation opener,
  typed to creation fields only (rule c). A scan over every workspace crate, `konclave-wasm`
  included, refuses any other call to the box opener, by name, alias, glob import or a renamed
  dependency. The deterministic entry points behind the `kat` feature, which open a key box without a
  commit, are reached only from tests and the wasm32 vector runner of slice 3b-2, which may call them
  and nothing else of the box. (b) A caller never opens one
  box under more than one candidate set of fields: the fields come from the family's type, never
  tried in turn. (c) A creation box carries its payload directly, with no body and no commit, decided
  here and re-checked in slice 11. That is acceptable only because creation protocol 5 has no phase
  that reveals a box key to a third party, so a box that opens two ways under two field sets gives a
  dishonest sender nothing it could not send openly.
- **The box does not authenticate its sender.** The from and to seats in a creation box, like every
  field, say what the box is for, not who sealed it. Whoever holds the recipient's public key can seal
  under any from. Origin never comes from the box. For `vsec` it comes from the creator's share
  signature over the box; for `r2`, which no share can sign yet, from the check of the share against
  the sender's revealed round-1 commitment (`SecretShare::verify`); after creation, from the room's
  signed messages (ADR-0012). The envelope does not authenticate its sender either: whoever holds the
  recipients' public keys can build one, and any recipient, who holds `K`, can re-seal another body
  under the same commit. A family the coordinator writes (the signing request, the viewing-key
  answer) has no origin at all; what a device trusts in it comes from its own checks (the sighash it
  recomputes), never from the envelope opening. The commit keeps one envelope from carrying two
  bodies; it does not keep two envelopes sent to different devices alike.
- **Two limits of the box, written down.** A degenerate ML-KEM key (all-zero
  `t`) passes the FIPS 203 §7.2 check, so a box sealed to it is only as strong as its X25519 half,
  and an envelope is as confidential as its weakest box. That is no escalation: whoever can register
  such a key for a seat can register a sound one and leak the plaintext. Authority over a seat's key
  comes from the statements its share signs (D-E), and during creation from the code the members
  confirm (ADR-0007), until the pin; the key check replaces neither. And what the hybrid protects
  against a recorder with a future quantum computer is privacy, not funds, and only the part of it
  the chain does not already give away. Orchard's proof system and note commitments rest on discrete
  logarithms over the Pasta curves, so such an adversary could forge spends without any key. The same
  adversary reads the vault's incoming notes, with their amounts and memos, from the chain alone: the
  incoming viewing key is a discrete logarithm of any of the vault's addresses, and the receive
  address is published. A payment the vault makes is readable the same way whenever the payee's
  address is known. What hybrid sealing keeps from such a recorder is `S`, the parts of the viewing
  key no address reveals (which notes the vault spent, and its payments to addresses the recorder
  does not know), and the content of signing requests and memos that never reach the chain.
- **The Konclave vector's bytes, for a reader to check against** (`box-konclave.json`, inputs in its
  file). The device box's derivation info, for family `sign-request`, version 3, recipient id the
  bytes `0x20` to `0x3f`, and the `fp` of the first neutral vector's key:
  ```
  00000016 6b6f6e636c6176652d7877696e672d626f782d763100   label (22)
  0000000c 7369676e2d72657175657374                       family "sign-request"
  00000004 00000003                                       version 3
  00000020 202122232425262728292a2b2c2d2e2f
           303132333435363738393a3b3c3d3e3f               recipient id
  00000008 2e816deebcd76c5c                               fp
  ```
  The creation box's, for protocol 5, kind `r2`, from 1, to 2, sealed to the second neutral key:
  ```
  00000016 6b6f6e636c6176652d7877696e672d626f782d763100   label (22)
  00000008 6372656174696f6e                               family "creation"
  00000004 00000005                                       version 5
  00000020 c42ba5f8430d7d2c83739338203819f0
           90e8303ce9c8b02107c272bfa5376916               SHA-256(xwing_pk)
  00000002 7232                                           kind "r2"
  00000002 0001                                           from 1
  00000002 0002                                           to 2
  00000008 c42ba5f8430d7d2c                               fp
  ```
  The envelope's body associated data, for kind `net-sign-request-v3`, two ids (the bytes `0x00` to
  `0x1f` sorts before `0x20` to `0x3f`) and the commit to the body key `0x60` to `0x7f`:
  ```
  00000013 6e65742d7369676e2d726571756573742d7633         kind
  00000020 000102030405060708090a0b0c0d0e0f
           101112131415161718191a1b1c1d1e1f               id 1
  00000020 202122232425262728292a2b2c2d2e2f
           303132333435363738393a3b3c3d3e3f               id 2
  00000020 810a7530892932a65453ef1c8598a97e
           60abaadc3a5d455fd44560bb49577c11               commit
  ```
- **A refinement of D-B, recorded late.** D-B says the carried `fp` "is bound by the derivation, so a
  changed `fp` makes the box fail to open". The effect holds; since Amendment 2 the mechanism on the
  opening side is that the opener derives with its own key's `fp` and refuses a carried one that
  differs. The sealer still binds `fp` through the derivation.
- **Not changed:** the box itself (Amendment 2), its size, and every classical form. The opener of
  Amendment 2 derives the public key from the seed on each open; a caller that opens many boxes may
  keep its own key's `fp`, which is public.

## Amendment 4: the capacity figures used an estimate that was too high (2026-12-24)

The text above is left as it was written. Its capacity limit ("about 20 actions at 1 to 3 devices, 16
at 16, 12 at 32 (v2: 21 to 19)") was worked out with the size estimate of the time, which counted about
three and a half times what a signing request carries. The estimate was fitted again in
[#1283](https://github.com/deegalabs/konclave/issues/1283). Under it, v2 holds 69 actions with one
device, down to 65 with 32. The v3 figures have not been worked out again; slice 8, which pins them by
test, does that. No decision in this ADR changes.
