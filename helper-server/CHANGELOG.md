# Changelog — coordinator (helper)

Written for the person who has to live with it: a treasurer holding real ZEC.

## What this service is, and why it has no version number

The coordinator is deployed by hand — a binary is built, dropped into `bin/`, and pushed with
`railway up`. It is never downloaded, never installed, and nobody ever asks "which version am I
on?". A semantic version here would be a number that moves when someone remembers to move it, which
is the kind of number that lies.

What it has instead is a build identity it reports itself:

```
curl -s https://konclave-helper-production.up.railway.app/api/health
{"helper_commit":"9487cdc","helper_built_at":"...","name":"konclave-helper","status":"ok"}
```

That commit is the answer to "is what production runs the same as what `main` says?" — a question
that had no answer until it was added, during a week when the deployed binary was nine days behind
`main` and nothing said so. So entries here are dated and name the commit they went out with, rather
than being grouped under a release that does not exist.

**`railway redeploy` re-uploads the OLD image.** The path is: rebuild, swap `bin/`, `railway up`.
Then verify by BEHAVIOUR — ask `/api/health` which commit answered — not by the deploy log.

## Categories

Same meanings as the root [CHANGELOG.md](../CHANGELOG.md): `Security` always says what was exposed
and for how long; `Fixed` only if a member could have hit it; `Known limits` survives rather than
being a draft note. Anything a member cannot notice does not go in at all.

## Where the earlier entries are

This file starts on 2026-09-20. Coordinator changes before that date are in the root
[CHANGELOG.md](../CHANGELOG.md), mixed in with the web app's — which is the reason this file exists.
They were not moved: rewriting history to tidy it is how context gets lost.

---

## [Unreleased]

Production runs commit 1cd9cb41 (v0.28.0) since 2026-12-28 at about 15:41 UTC. Before it, it ran 2b2082c1
(v0.27.2) from 2026-12-17, 0fe26198 (v0.27.1) from 2026-12-15 at about 23:59 UTC and f063376f (v0.27.0) from
2026-12-14 at about 23:30 UTC. Five entries of this section are live from 1cd9cb41: the more durable record of
each payment, the message for a send that could not be recorded, the check of the send records' folders at
boot, the case of a refused destination, and the expired address. "Payments work again" is live from
2b2082c1, the pause around NU8 from 0fe26198, and every other entry from f063376f at the latest.

### Security

- **The record of each payment the coordinator sends is kept more durably.** Nothing changes
  for members in ordinary use. The hosted coordinator has run this since 2026-12-28. The full account is
  published with the disclosure of this fix.

- **The coordinator checks requests, and the actions members sign, more strictly.** Nothing
  changes for members in ordinary use. The hosted coordinator runs this. The full account is
  published with the disclosure of this fix.

- **The copy of a transaction the coordinator shares for signing no longer carries what finishes
  it.** The copy each device receives to check and sign a payment also carried each action's
  value-commitment blinding, the bundle's binding signing key and its proof, and each spend's
  witness. With those and the devices' signatures, which cross the signing room unsealed, anyone
  who could read the request could put the signed transaction together and broadcast it without the
  coordinator. The vault's members always received it. Others could read it when it crossed the
  room unsealed: every send until 29 August 2026; after that, a send from a vault created before
  8 November 2026 while one of its seats had not registered its device key; and every send from the
  `konclave net-send` command line. The room of a vault created before 30 August 2026 is derived
  from the vault's id, so anyone holding the id could read it; for a later vault, the relay and
  anyone who learned the room. It is the transaction the quorum signed, with the same recipients and
  amounts, so no funds could be sent anywhere else; what it allowed was broadcasting a signed payment
  outside the coordinator's send step, including a practice run of `konclave net-send`, which the
  devices sign and which is meant not to be broadcast. The copy now leaves out those fields in both
  pools, so it cannot be finished from the room, and what a device shows and checks (the payment,
  the fee and what it signs) is unchanged. Through the coordinator, a vault created since 8 November
  2026 never sends its request unsealed. The hosted coordinator has run this since 23 November 2026,
  published on 23 November 2026; exposed from 31 July 2026 to 23 November 2026, and for `konclave net-send`
  until the member runs this release's command line.

- **The coordinator builds a vault's payments from fewer of its notes.** Same change as the root
  changelog's Security entry of 0.22.0; details follow in a later entry. The hosted coordinator has
  run this since 2026-11-18 (e5e581ee).

- **New vaults have a ceiling in all, and creation pauses when the volume is nearly full.** The coordinator accepts at most 60
  new vaults an hour from every address together, and pauses new vaults while the volume has less
  than 5 GiB free; a refused creation is answered to try again later, and existing vaults, payments,
  reads and devices joining a vault are not affected. The boot log says whether the floor is on.
  Before this change the coordinator limited new vaults for each address (5 an hour) and had no
  limit in total, so many addresses together could keep creating vaults until its volume was full.
  That put the service at risk for every vault; no funds and no vault's books were exposed by it.
  The hosted coordinator has run this since 2026-11-14 19:18 UTC (56db642f).

- **An approval counts once per member, and only if it was signed once the vault requires signatures
  (#575).** Until now an approval was a name. While a vault still took unsigned actions, anyone holding
  its id could record an approval under a member's exact name, and it went on counting as that
  member's after the vault required signatures; on a 2-of-2 a payment could read as approved by both
  when one had approved. Two members with the same name counted as one. Each vote now records the
  seat that cast it and, when it was signed, the signed action itself; the coordinator counts seats,
  and a vote recorded without a signature, approval or refusal, stops counting on a payment still open
  once the vault requires signatures (ADR-0011, amendment of 2026-11-13). A payment already sent or
  refused is read as it was recorded. The answers about a proposal carry the counts and each seat's
  stance, for the app to show the coordinator's count instead of counting names.
  A proposal under a name on no seat is refused. An approval given before a vault required signatures
  has to be given again, signed. Records stay readable by an older coordinator: the names are kept as
  before, beside the votes.

- **The first read key of a vault was accepted from anyone who knew its id, from 2026-08-30 until
  2026-11-08 00:06 UTC
  ([GHSA-42h7-6fcj-554w](https://github.com/deegalabs/konclave/security/advisories/GHSA-42h7-6fcj-554w)).**
  For a vault with no read key yet, `POST /api/vault/readkey` registered the first key it received,
  with no proof of membership. Whoever set it could then read the vault's gated routes, fetch its
  viewing key (`/api/vault/ufvk`) and claim its unregistered seats (`/api/vault/devicekey`), and the
  members' own read key answered `401`; nothing could be spent. Since the coordinator of 2026-11-08 a
  new vault is created under creation protocol 3 and opens nothing until `t` seats' certificates agree
  on one package and one read-key hash (ADR-0012), and no vault takes a first read key any more. At the
  fix, none of the vaults checked on the hosted coordinator was without a read key (one, belonging to a
  user outside the project, was not opened). The hosted coordinator has run this
  since 2026-11-08 00:06 UTC.
- **A new vault must be created with the current app.** The coordinator requires creation
  protocol 3 of every new vault registration, and `/api/health` reports it (`client.creation: 3`);
  an older app is answered `update_required`: from 0.13.0 it tells its member to update, an older
  one shows a failed registration. A new vault has at most 16 seats; room for up to 32 devices
  stays for the vaults older apps created. Vaults already registered keep working as they do. The
  hosted coordinator has run this since 2026-11-08 00:06 UTC.
- **A payment that moves funds from one shielded pool to another could have been built in the last
  hours before the network upgrade, if the coordinator's source of block heights was out of date.
  Nobody was affected.** Before the next network upgrade (NU7, at block 3,543,405) the coordinator
  refuses to build such a payment in the last 288 blocks (about six hours), because the vault's
  wallet would keep the payment's notes reserved for weeks if the upgrade arrived before the payment
  was mined. The coordinator learned the current block height from one place only, the Zcash server
  it syncs from (lightwalletd), and checked it against nothing, so a server out of date by enough
  would have let such a payment through. The harm would have been funds reserved for weeks, not
  funds moved or lost. This could happen from 2026-10-30 11:18 (UTC-3), when the coordinator first
  knew about NU7 (before that there was no later upgrade, so the refusal could not apply), until
  2026-10-31 01:12 (UTC-3), when the fix went live. Throughout that time the chain was more than
  five days of blocks before the point where the refusal starts (block 3,543,117; the chain was near
  block 3,536,600), so no payment of this kind could have been near the upgrade. The coordinator now
  also estimates the height from its own clock and uses the larger of the two; if it cannot read the
  clock, it refuses these payments. Other payments are built as before, and their shorter pause
  before the upgrade still reads the height from the Zcash server alone. The clock's estimate runs
  about 500 blocks ahead of the chain today, so the refusal begins about 16 hours before the upgrade
  rather than 6. The hosted coordinator has run this since 2026-10-31.
- **The hosted send takes no practice run.** A send request could ask for a practice run. It no longer does: a request that asks for one
  (`dry_run` true), or does not say which it wants, is answered 400 before the relay, the vault or
  the engine is looked at, and only a request with `dry_run` false goes on. The app's send always
  asks for the send itself, so a member sees no difference. The hosted send path in the
  orchestrator (`send_record::send_proposal`) has no practice branch, and takes a token that only a
  request for the send itself can obtain. This changes the hosted coordinator only. The hosted
  coordinator has run this since 2026-10-24.
- **The coordinator reads hex in one place, and answers a request it cannot handle with an error.**
  A request the coordinator cannot handle is answered 500 and logged by file and line, with
  nothing the request carried; a send's answer carries no text, so the app resolves it against the
  vault's record. Hex is read by one function that accepts hex digits and nothing else
  (`konclave-seal`'s `hex`). A sealed key is filed under one spelling of the device's key. A send
  to a vault whose device list holds a key that cannot be sealed to is refused before anything is
  built (409), and the boot log counts such vaults and names them by prefix: their sealed sends
  are refused until the entry is restored (`docs/RECOVERY.md`, G2), not sent in the clear. The
  hosted coordinator has run this since 2026-10-24.

- **The transaction the coordinator builds for a payment or payroll, and the copy its funding check
  makes, are written to private temporary storage (0600) instead of the volume, and removed when the
  step ends** (the builder's output also at the next start).
- **The proven and signed transaction files of a send no longer touch the coordinator's volume:**
  they are kept in private temporary storage (0600) and removed when the send step ends, on every
  outcome, and any that an interrupted send left are removed when the coordinator next starts. The
  recovery backup command now leaves out each vault's send working directory. Until this change the
  files sat on the volume while a send ran (since 27 August 2026 they were removed when it ended;
  before that date they stayed), so a backup or copy of the volume taken during a send carried them.
  The same volume and backup hold each vault's viewing key and its proposals, so the files showed no
  payment such a reader could not already read. The hosted coordinator has run this since
  23 November 2026, published on 23 November 2026; the files were on the volume from 31 July 2026 to 23 November 2026.

### Added

- **`/api/health` lists the light-client servers (`light_servers`).** Each entry is `{host, ok, chain, height_lag}` (`chain` is `main`, `test` or `other`):
  `ok` is true when the last background check found the server on the configured chain and, once three or more
  answered, within 20 blocks of the median of the answers (when no answer is that close, as in an even split, every server on
  the right chain counts as ok), false when it did not answer or fell outside that, and `null` before any check has run
  (always, with a single configured server, which is not checked) and while the server is on one side of a tie between
  network branches, which decides nothing about it. `height_lag` is how many blocks it is behind that
  median. The route serves the cache the background check fills and never starts a check itself; the hosts are public
  and nothing in the entry concerns a vault. The boot log lists each server.
- **The coordinator can use several light-client servers.** `KONCLAVE_LIGHTWALLETD` takes one server or a
  comma-separated list (one value behaves as before: no probe, nothing else changes). With a list, a background
  check asks each server every 60 seconds which chain and height it reports, never inside a request, and the
  coordinator keeps the server it is on while that one answers and stays near the others, and moves only when it
  stops answering or falls well behind and at least three others agree. A new vault's wallet starts from the lowest
  height the servers report (never far below the middle of the answers), and only when three of them agree.
  An entry that is not `host:port` (a scheme, a path, a space) stops the coordinator at boot and is named in the error,
  and so does, in a list, an onion name, `localhost` or an IP address (the list is checked over https by name; one
  server alone may still be any of those). When it moves, it prefers a server not behind the one it was using.
- **Each seat reports which network fees its device accepts (#847).** `POST /api/vault/devicekey` takes an
  optional `fee_from` (a block height, or absent) and keeps it on the seat's record; a registration
  without it clears that seat's report, and the newest registration of a seat speaks. A malformed
  value is refused with a 400, and a registration that names no seat writes nothing. The report
  is not authenticated (whoever may register that seat's keys can set or clear it): a hint about
  availability, never a guarantee. The builder's permission reads it (a vault is permitted the lower
  fee only when every seat reported it and the operator's switch is `per-vault`); with the switch at
  its default, what a payment pays does not change.
  The hosted coordinator has run this since 2026-11-14 19:18 UTC (56db642f).

- **A payroll can carry a name (#296).** `POST /api/vault/payroll` accepts an optional `title`:
  trimmed, an empty one is no title, and one longer than 120 characters or holding a control or
  bidirectional character is answered 400 with nothing stored. It is stored on the proposal as its
  own field, never as the memo, and returned on the reads. A payroll without one, a single payment,
  and every proposal stored before this version carry no `title` key, so an older reader sees the
  same record. It is a label: no signature covers it yet (#567). The hosted coordinator has run
  this since 2026-11-09 16:51 UTC (60e1525f, a local build with the service code of 670a1683).

### Changed

- **The message for a send that could not be recorded no longer names the coordinator.** Nothing else changes for members.

- **Payments pause around the NU8 network upgrade (block 3,685,000) until the coordinator is updated for it.** From 192 blocks before the upgrade, a send or a payroll is refused before it is built (409, reason `hold`). From the upgrade block, the engine still builds for NU7, and the coordinator refuses that build before it publishes a signing request (409, reason `not_updated`), so no member signs a transaction the network refuses and nothing is broadcast. A payment that moves funds between pools is paused earlier, from 288 blocks (about two hours) before the upgrade, once built. The engine, the wallets and the light servers are unchanged. Known limit: a coordinator run for testnet with this table pauses every send, since testnet's heights fall in the NU8 row (the hosted service runs mainnet only).

- **The sealed viewing-key answer is a 500 when it cannot be written, never a plaintext answer.**
  The route that answers a device's viewing-key request with a sealed answer now returns a 500 that
  says it could not seal, if serialising the sealed answer fails. Before, that failure fell back to
  the plaintext answer, so the viewing key would have gone out unsealed; the failure could not happen
  with the answer's types, so no key went out that way. The answer's format version comes from the one registry in `konclave-seal`, which the
  device reads too. (#642)

- **A registration with a key no vault can have, or with a quorum of one, is refused with its own
  answer, before it is counted.** A group key that is not a key a vault can have (not a point on the curve,
  the identity, or a point with an odd y) is answered with a 400 that says so, before the creation
  gate and before the registration takes one of the coordinator's count slots. A quorum of 1 is
  answered with a 400 that says a vault needs at least 2 approvals. Since creation protocol 3
  (v0.18.0) both were already refused, as a package that is not well formed, before they counted
  against any allowance. Before that, a key that was not a point reached the engine, failed there
  with a 502 and counted. (#590, #589)

- **The builder decides its network fee from a permission (#847), and an operator switch pins it.**
  `konclave-signer build-payroll` reads the wallet's target height before it builds its fee rule, and
  takes `--zip2009-permitted` and `--zip2009-from <height>`; without them it pays 5,000 per action, as
  before. One rule (`zip2009_in_force`) says when the permission applies, and both the builder and the
  coordinator's own check of its transaction read it. The coordinator checks the fee of its own
  transaction with the reader the devices use and refuses its own build unless it pays exactly the fee
  the builder's rule gives for that target (1,000 per action once the lower fee was in force for the
  build's target, 5,000 otherwise). That is a consistency check on the coordinator's own build, not a
  defence: from block 3,590,000 the devices accept either fee. The proof of funds at creation is
  always built at 5,000, so a proposal that only fits at a lower fee is not accepted. A ceremony
  file cannot grant the permission. A vault is permitted
  only with the switch set to `per-vault` AND every seat `1..=total` having reported the height from
  which its device accepts the lower fee; the permission then holds from the highest of those reports
  and the height the fee table starts the era at (a seat cannot report it earlier than the table has
  it), judged against the coordinator's own block height, never a report. With the switch at its
  default (unset or `5000`: every vault pays 5,000 per action), nothing pays a different fee from this entry.
  `KONCLAVE_FEE_MARGINAL_MAX` is the operator's switch: **unset or exactly `5000`**, every vault pays
  5,000 per action; **exactly `per-vault`**, each vault's own permission decides; **any other value**
  (empty, `1000`, text), the coordinator refuses to start and says why. It logs one line at boot saying
  which case is in force. See `deploy/helper/README.md`.
  The hosted coordinator has run this since 2026-11-14 19:18 UTC (56db642f).
- **A payment is built the same way as a payroll line.** The coordinator builds a single payment
  with the builder that builds a payroll (`konclave-signer build-payroll`), as a payroll of one
  line, so the two share one set of rules. Nothing changes in what a payment pays: the same
  recipient, amount and memo, the same network fee and the same shielded pool for the change. The
  payee's address and the memo are no longer passed to a helper program on its command line, where
  another process on the same machine could read them. Build the coordinator and
  `konclave-signer` from the same release commit, as `deploy/helper/README.md` asks: the signer's fee
  rule and flags changed with the fee permission (#847), and a coordinator set to `per-vault` passes
  flags an older signer does not know.
  The hosted coordinator has run this since 2026-11-14 19:18 UTC (56db642f).
- **A new vault must be created with the current app (creation protocol 4).** A registration that
  declares an older creation protocol is refused with `update_required`, which the app shows as
  "update the app"; `/api/health` reports `client.creation` 4. Vaults already registered keep
  working.
- **The coordinator can be told how many proxies in front of it to trust**, with the relay's
  setting and the same meaning (`KONCLAVE_TRUSTED_PROXY_HOPS`; `DEPLOY.md`). Unset, which is how it
  runs, nothing changes. A value it does not understand stops the coordinator at boot, before it
  reads the vaults, and the boot log and `/api/health` (`trusted_proxy_hops`) say which rule is in
  force. The log also says, once per length, how many values a request's header carried (a count,
  never an address).
- **A registration whose members' proofs do not count is answered before anything else.** The
  coordinator checks a new vault's proofs once, before the sender's allowance and the vault's lock, and
  answers a set that does not count right there, with the same answer as before. At most four such
  checks run at once across the service; past that it answers `503` with `busy: service`, which the app
  retries. Registrations that count are unchanged. This takes effect when the coordinator is next built
  and deployed.
- **How long a send waits for the devices is the operator's setting.** The coordinator waits for
  `KONCLAVE_SEND_MAX_POLLS` polls (one a second when the relay answers at once, longer when it does not): default 300, from 120 to 600. Below 120,
  zero or a value that is not a whole number is read as 300, and above 600 as 600; the boot log
  says when it did not take the value given. The app never sent the field, so a member sees no
  difference. The hosted coordinator has run this since 2026-10-24.
- **The coordinator knows about the next network upgrade (#638).** Since the coordinator of
  2026-10-30, its list of network upgrades includes NU7 (activation block 3,543,405), so it refuses
  to build a new payment in the last blocks before the upgrade ("the network is upgrading", 409,
  `reason: epoch`), refuses a cross-pool payment further out, refuses a transaction the engine built
  for the wrong network version ("the coordinator has not been updated for the
  network upgrade"), and tells a payment whose earlier attempt the upgrade ended that it needs a new
  signature, naming the block its funds are held until when the wallet still reserves them. Each of
  these answers carries a stable `reason` (`hold`, `crossing_hold`, `not_updated`,
  `needs_new_signature`) and `held_until`, which the app decides by; the English text is only for a
  reader of the reply. A proposal that expired in the meantime is answered as not ready, not as
  needing a new signature. A send record with no branch (every record written before this) is never
  ended by an upgrade. The boot log says whether the cap on a transaction's life is on and why;
  it is off today, because the engine does not yet report the upgrade's height to confirm the
  table's (the boot check gives it five seconds and no input). The ceremony ceiling (600
  polls) is one constant shared with the hold.
- The coordinator builds its request-limit keys in the same place as the relay, scoped to the client
  address it attributes to the request. Different spellings of one address, such as upper or lower
  case, compressed or expanded IPv6, or IPv4-mapped IPv6, are one address. The hosted coordinator
  has run this since 2026-10-22.

### Fixed

- **A payroll is no longer refused at a fraction of the size a vault can sign (#1283).** The `422`
  `too many actions` refusal at creation counted about three and a half times what a signing request
  carries, since the request began carrying a smaller copy of the transaction (#1099), so
  `max_actions` was 6 for a vault of up to 31 devices and 5 at 32. With the estimate fitted again on
  payrolls of up to 120 lines, it is 21 for a vault of up to 18 devices and 20 from 19 to 32. The
  send still measures the exact request before publishing it.
- **A payment to a very long address could be approved and then refused at the send (#1291).** The
  check made when a payment is proposed counted the parts of the transaction and not the length of
  the addresses. A unified address that carries a receiver of a type the coordinator does not know
  can be much longer than an ordinary one, so such a payment could collect its approvals and only
  then be refused as too large. No funds moved, and nothing oversized was sent to the devices. The
  length of each address is now counted when the payment is proposed and again at the send.

- **The coordinator checks at boot that the folders of its send records can be made durable.**
  The log says so when they cannot.

- **A refused destination says which case it is.** When the coordinator refuses the address of a
  payment or a payroll line, its answer now carries a stable `reason` code beside the text
  (`tex_address`, `no_orchard_receiver`, `wrong_network`, `sapling_destination` and the others), read
  from the one destination verdict. The app words each case on its own instead of as an
  unrecognized address (#1187, #1292).
- **An expired address is refused as expired, not as "send failed".** A ZIP 316 address can carry
  an expiry. When the wallet library refuses one, because it has expired or will before the
  transaction could be mined, the coordinator now answers 422 with reason `destination_expired`,
  which way it expired (`expiry`), and for a payroll the line number. It does so when the proposal
  is created and again at the send, since an address can expire between the two. It used to answer
  the send with a 502 "send failed" carrying the library's debug text. The library decides the
  expiry; the coordinator only translates its answer (#1053).
- **Payments work again after the NU8 network upgrade (block 3,685,000).** The coordinator of
  v0.27.1 paused payments from 192 blocks before the upgrade (409, reason `hold`) and kept refusing
  them from the upgrade block on (409, reason `not_updated`), because the Zcash crates it and its
  engine were built with did not know NU8: every transaction they made was for NU7, which the network
  refuses after the upgrade. The coordinator, `konclave-signer` and `zcash-devtool` now build on the
  backport of NU8 to the same crate versions (zcash/librustzcash PR 3676, taken from git and pinned by
  its full commit, since no crates.io release carries it), so from the upgrade block a payment is built
  for NU8 and the pause ends. The pause before the upgrade is unchanged in when it applies; its
  refusal text now says payments are paused until just before the upgrade block. A coordinator still on
  the old engine past the upgrade keeps answering `not_updated`, so nothing built for the old rules is
  signed. A proposal approved during the pause keeps its votes until it expires (72 hours); it is
  sent again from the proposal, and since the refusal withdrew the signatures given, a quorum of
  members signs it again; the last signature sends it. Takes effect when the
  coordinator is redeployed from v0.27.2 with the engine recorded in `engine/versions.lock`.

- **A coordinator that lost its request workers now stops with a failure code, so the platform can restart it.** A
  worker that failed ended alone, and when none were left the coordinator exited with code 0, which a
  restart-on-failure policy does not restart. Now the first worker to end takes the process with it, with code 70, and
  the log says so. Requests in flight on the other workers end too: a send that had reached its broadcast wrote its
  record to the volume first, and is reported as held when the coordinator starts again; a send still collecting its
  signatures had broadcast nothing and is signed again. A request whose handler fails was already answered with a 500
  and cost only its own answer, and still is.

- **The coordinator's answers are not kept by the browser's cache.** Every answer now says so, so a
  read made under a vault's address does not stay in the browser after the session ends.
- **A send no longer fails because one light-client server stops answering.** The broadcast goes to the server the send
  has been using; if that server cannot be reached, or the attempt does not answer within its time limit, the same
  signed transaction goes to the next configured server that is within 3 blocks of the median, within three minutes in
  all. Every server's answer is handled the same way. When no server takes it after a time-out, the answer says the
  transaction may have reached the network and not to send it again before checking, and the attempt record stays, as
  it does for any broadcast error.

- **A payment or payroll too large to be signed was refused only after the quorum approved it
  (#821).** Its signing request did not fit the relay's 128 KiB message, so the send died as a relay
  failure after everyone had voted. Creating one is now refused with a `422` `too many actions`,
  carrying `actions`, `max_actions` and `plan` (`payment` or `payroll`). The limit depends on the
  vault, because each device adds to the request: 6 actions for a vault of up to 31 devices, 5 at 32.
  The send refuses the same way, for a proposal approved before this or one that grew because the
  vault's notes changed: it counts again before proving, sized for the devices it really seals to, and
  measures the request's exact size before publishing it, so nothing reaches the room. Registering a
  vault with more than 32 seats is now a `400`. Each device record adds to every signing request, so
  a vault now holds at most 32 of them, and device records no longer block a seat: a device
  registering for a seat is always accepted, and when the registry is full the oldest record without
  a seat makes room for it. Records without a seat are limited to the vault's seat count; one past
  that is a `409`. A proposal whose build fails for an unrelated reason is still let through, as
  before, and the send checks it. The hosted coordinator has run this since 2026-11-06.
- **A wallet sync that never returned held a vault's wallet and one of the coordinator's workers
  until the coordinator restarted.** The coordinator put no time limit on the engine's wallet sync,
  and the engine's own connection has none. While a sync hung, that vault's later reads and sends
  could not proceed. It was a known limit for reads since 2026-10-17 (see 0.13.2 below), and a send
  was exposed to it too: it read the balance first, which syncs when the last sync is older than 15
  seconds. From 2026-10-30 11:18 (UTC-3), the date of the Security entry above, every send also
  forced a sync before building, because the coordinator then asks for the chain height, and a sync
  that fails stops the send. A sync that runs past 300 seconds is now stopped, and the read or the
  send fails with an error; the blocks it had scanned are kept, and the next sync carries on from
  there. The hosted coordinator has run this since 2026-10-31.
- **A send looked at one candidate answer per poll.** While a send waits for the devices, the
  coordinator and the operator's command line now look at more than one candidate message in a
  poll. The hosted coordinator has run this since 2026-10-24; the command line has it when next
  built.
- **A call to the relay that never answered could leave a send waiting indefinitely.** Each call the
  coordinator makes to the relay now has a time limit: 10 seconds to connect and 30 in all. A poll
  that runs past it counts as a failed poll, which ends the wait, as any failed poll already did.
  The wait is still counted in polls and not in minutes. The hosted coordinator has run this since
  2026-10-24.

### Known limits

- **A copy the browser stored before this change was deployed stays in its cache** until the browser clears it; the change only
  stops new copies from being kept.

- **Who holds a seat is not proven on vaults created before 8 November 2026 (#577).** A vote is bound
  to the seat that signed it, but on an older vault the first device to register a seat's key holds it,
  and that device's votes count as the seat's. Vaults created since prove each seat with its share.
- **A payment refused before its vault required signatures stays refused,** even if a refusal on it
  was not the member's own. A member can lift only their own refusal, and the app does not offer it
  on a refused payment; the remedy is a new proposal.
- **On a vault whose reads are protected but which still takes unsigned actions,** a proposal under a
  name is refused when the name is on no seat, which tells a caller holding the vault id whether a
  name is a member's.
- **Going back to an older coordinator counts names again.** The record keeps the names beside the
  votes, so an older binary reads every record, but it counts the names, with the limits this entry
  removes. A proposal it writes keeps only the names, so if it is still open after the update, its
  members vote again.
- **Restoring a vault created before 8 November 2026 without its device registry opens it to
  unsigned actions again,** and unsigned approvals count again (`docs/RECOVERY.md`). A protocol-3
  vault without its registry refuses governance writes and sends instead (503).
- **The lower fee ZIP 2009 allows is in use on the hosted coordinator since 2026-11-19 (#847).** The
  operator set `KONCLAVE_FEE_MARGINAL_MAX=per-vault` after a send at the lower fee on staging (block
  3,590,417). Even so, a vault pays it only when every seat has reported that its device accepts it. A seat's report is
  self-declared and is not authenticated against the members: whoever may register a seat's keys
  (anyone holding the vault id, on a vault with no read key) can change that seat's report. And two devices of one seat share one registration, so the newest
  one speaks for the seat. The coordinator can therefore build at 1,000 for a vault where a signing
  device still refuses 1,000, and that device then refuses the ceremony. The effect is availability
  (the payment does not go out at that fee), never funds: the device's own fee check stays the
  defence, and setting `KONCLAVE_FEE_MARGINAL_MAX=5000` puts every vault back on 5,000. Signing the
  report by the seat is #1076, not started.
- **A paused creation reads as "busy" in the app.** When new vaults are paused, the app says the
  coordinator is busy and to try again in a moment; the hourly ceiling is a fixed one-hour window that
  starts at the first attempt to create a new vault after the previous window ended, admitted or not;
  a refused attempt is not queued and does not count toward the 60. So once 60 are admitted creation
  waits until that window ends, which is up to an hour when the 60 arrive early in it, and the next
  window can fill the same way. Below the free-space floor creation waits until space is freed on the
  volume; if the free space cannot be read, it waits until it can be. With `KONCLAVE_VAULTS_DIR` unset
  there is no floor at all (the vaults are still written, to `./helper-vaults`), and the boot line says so.
  The coordinator's log says when it pauses and when it resumes; it logs the resume when a creation
  is next admitted.
- **A creation with an older app that is still in progress when the coordinator is updated cannot
  finish.** A member whose device had not yet finished registering such a vault is refused
  (`update_required`) and its record stays pending, even if another member's device already
  finished and was shown the address. The members start a new vault with the current app; do not
  fund a vault whose members did not all finish.
- **A payroll is limited to a few lines (#821).** The signing request still crosses the relay as one
  message, so a transaction can carry at most 21 actions (20 in a vault of 19 devices or more): a
  payroll of about 20 lines (19 when the vault pays from Orchard notes), one fewer in a vault of 19
  devices or more, and fewer when it pays from many small notes. Such a proposal is refused when it
  is created, with the numbers, instead of after approval. The limit stays until the signing request no
  longer travels inside one relay message. The hosted coordinator has refused at creation since
  2026-11-06, at 6 actions (5 in a 32-seat vault) until it runs the build with #1283.
  A long address takes more of the limit, and the refusal does not say so. It may name the
  number of parts when the cause is an address.
  With a single address of roughly 27,000 characters or more, the refusal suggests a smaller amount or
  a split, and neither helps.
- **The 300-second limit covers the wallet sync only.** Every other call to the engine still has
  none: the step that upgrades a vault's wallet, the balance and history reads that follow a sync,
  the build and proof of a payment or a payroll, and the broadcast of a send.
- **A send can pass through up to three syncs of up to 300 seconds each** (two in the usual case),
  so one send can hold its vault for up to about fifteen minutes before it fails.
- **The first sync of a restored vault with an old birthday can need more than one attempt.** The
  engine scans in batches of 10,000 blocks and keeps each batch it finishes, so the next attempt
  carries on. It would fail for good only if a single batch took longer than 300 seconds; a batch
  took about 20 seconds in a measurement, on one machine, which is not the hosted coordinator's.
- **Only the refusal of a payment between pools reads the coordinator's clock.** The shorter pause
  before the upgrade for other payments, and the check that the engine built a transaction for the
  right network version, still read the height from the Zcash server alone.
- **The refusal before the upgrade is made by the coordinator alone.** A device refuses a payment
  between pools only after the upgrade, and the operator's command line (`orchestrate_send`) has no
  such refusal, so a payment built or signed outside the coordinator is not stopped by it.
- **A coordinator clock that runs fast makes these payments be refused earlier than needed;** one
  that runs slow does not lower the height, because the larger of the two is used.

## [0.13.2] 2026-10-17

### Fixed

- **A vault whose registration could not be written to disk was served anyway, and was no longer
  found after the next restart.** Creating a vault gives it an address on the coordinator and keeps
  its record on the volume. If the volume could not take the record (full, read-only), the
  coordinator still answered with the address and served the vault from memory. At the next restart
  nothing found it; its viewing key stayed, on the coordinator, only in a wallet directory that
  nothing in the coordinator reads again. Since 2026-07-31 (dd1ae16). We did not check
  whether it happened; the boot log now lists, by prefix, every vault directory that holds a wallet
  and no registration, which is how it would look. The registration now fails when its record cannot
  be written: the answer is 503 (`registration_not_persisted`) and nothing is served. The
  coordinator accepts a new registration of the same vault once the volume is healthy, and gives it
  a new address, which is correct because the first was never given out. A failure part way through
  creating the wallet no longer leaves it where the next attempt would fail on it. Where an operator
  has to act before another attempt can work, the answer is 503 (`registration_cleanup_failed`):
  a leftover that could not be set aside, three leftovers, a wallet directory with no registration,
  or a registration that cannot be read. Those last two are never touched, and the second used to
  be written over with a new identity. `docs/RECOVERY.md`, procedure I, says what to do. The boot
  log also lists, by prefix, any vault that still has no recorded birthday.

- **A deposit now shows on Add funds on the first read after it is mined, without the dashboard
  having run.** The history only listed what the vault's wallet already knew, and only the balance
  read synced the wallet, so a member who sent funds and waited on Add funds saw nothing arrive until
  the balance had been read (#637). The history read now brings the wallet up to date under the same
  15 second window as the balance: one sync serves both, one window per vault, so a deposit can
  still take up to one window after its block. If that sync fails the history still answers with the
  list the wallet had, and the failure is logged; the balance stays an error, as before. While a
  payment is being signed the history answers "busy" at once, as it already did, and starts no sync
  of its own.

### Known limits

- **A sync that never returns holds the vault's wallet lock until the process restarts.** The
  coordinator puts no time limit on the engine's calls. A vault whose wallet is stuck in a sync
  answers every balance and history read "busy", a payment that arrives waits behind it, and
  nothing recovers until the process restarts. While it waits, every other change to that vault (a
  vote, a rename, a proposal, a payroll, a device's keys) waits behind it too, each holding a
  worker, and the health check keeps answering, so nothing restarts the process by itself. The
  history read now starts a sync as well, so a lightwalletd that is down is retried by every
  balance and history read, one after the other, where only the balance did it before. A time limit
  on those calls is not done.
- **A history read that is syncing keeps the wallet busy.** A payment that arrives meanwhile waits
  for the sync to end, and the proposals list, the ledger and its CSV, which only settle a mined
  payment when they find the wallet free, can lag behind a history read as they already could
  behind a balance read.
- **The first history read of a vault that has been idle waits for a full sync.** Add funds used to
  answer at once with what the wallet knew; the first read after a long idle now waits for the
  recovery sync, and if that outlasts the proxy's own time limit the screen shows "No transactions
  yet" until the next poll finds the sync done.
- **The app has no retry for a registration the coordinator refused this way.** Its screen says the
  coordinator did not respond and to try registering later; it does not say the coordinator could
  not save the vault, and offers no button to register again.

## [0.13.1] 2026-10-15

> Released as 0.13.1, not 0.14.0, although it carries a Security entry: the number was already
> named in the published notice for this release (decided 2026-10-15).

### Security

- **A stranger could make the coordinator's memory grow without limit.** Every request that named a
  vault, registered or not, was given a lock that was never released, so requests with made-up
  names of up to 2 MiB each used the coordinator's memory up, at the pace one address is allowed
  to send (300 requests per ten seconds). Since the lock per vault was merged (#384, 2026-08-28).
  We did not check whether it was used. A name that is not a registered vault, and a registration
  that cannot register, no longer get a lock. In production since 2026-10-15 02:46 UTC
  (coordinator build 4223028).

### Fixed

- **Reads of a vault no longer wait for a send.** While a payment was being signed, every read of
  that vault (the proposal list, the ledger, the member list) waited behind it for as long as the
  quorum took, and the members' screens stayed on "loading". On 2026-10-14, on the staging
  coordinator, reads of one vault waited from about a minute to almost five behind a send. The
  balance and the transactions now answer "busy" at once while a payment that has passed its checks
  is being signed, and wait a few seconds for anything else that has the wallet; the proposal list
  says which proposal is being sent. A mined payment is recorded by the next read that finds the
  vault free. In production since 2026-10-15 02:46 UTC (coordinator build 4223028).

### Known limits

- **Writes still wait behind a send.** While a payment is being signed, other writes to that vault
  wait for it, including requests that are later refused. A send can therefore delay other
  members' votes and renames, and a device's registration of its keys, for as long as the quorum
  takes. A ceremony nobody answers still ends only at its own wait; aborting one from the app does
  not exist yet.
- **The balance can answer "busy" instead of a number** during a send, and while another read or a
  funding check has the wallet. A screen that is already open keeps the figure it had; an app older
  than the 0.13.1 web build shows a page opened in that moment as not connected, and New payment
  will not let a payment be proposed until the next refresh. A send that has not yet passed its
  checks does not count as sending, so a balance read in those seconds waits for it like for any
  other holder.
- **A rename is seen in pieces for a moment.** The roster changes first and the proposals follow,
  so a read that arrives in between can show a proposal as less approved than it is until the
  rename ends. Before, that read waited for the rename.
- **The ledger and its CSV can lag a mined payment** while a write or a send holds the vault, or a
  balance read keeps the wallet busy: the read that would record the payment skips and the next
  one that finds both free records it. A send records its own payment; this is for one whose
  answer was lost.

## [0.11.0] 2026-10-12

### Security

- **How the coordinator registers a member's device was hardened.** Before, a member who could read
  the vault, or on a vault with no read key anyone holding its id, could register another member's
  device key with their own write key, or move it to a free seat, and then vote, propose, rename and
  trigger a send as that seat; on a vault that needs two approvals, one member could take a payment
  to ready alone. The attacker had to know the target's comms key. The swap has been in the code
  since 2026-09-06, when signed votes started to require a write key, and so has an unreadable
  device registry, which was read as 'no devices' so the vault accepted unsigned writes. A key the
  coordinator cannot seal to has been accepted since 2026-08-29, and once registered it made every
  sealed send fail until an operator removed it. We did not check whether any of these was used. A
  swap made earlier would look like a normal record, so a census of the vaults we could inspect
  cannot show it. A seat that nobody has claimed yet is still open (#577). What a member or operator
  can notice is under Known limits. Takes effect when this build is deployed.

- **The coordinator's handling of a send that does not finish cleanly was hardened.** Before, a send
  broadcast first and wrote its record afterwards, ignoring write errors. A crash or a failed write
  between the two left the proposal ready with no transaction id, and the next Send built a second
  transaction for the same approved lines. It needed no attacker. In the code since 2026-07-31. We
  did not look for it in chain history. The record is now written before anything is broadcast.
  Rolling back to v0.10.0 is not safe once records exist (docs/RECOVERY.md, procedure E). What a
  member or operator can notice is under Known limits. Takes effect when this build is deployed.

- **How the coordinator publishes a signing request was hardened.** Before, the signing request
  published on the relay included more than a device reads, and it was published in clear text when
  not every member had registered a device. An unsigned send from such a vault is now refused. A
  signed send from a vault whose members have not all registered still travels unsealed (see Known
  limits). In the code since 2026-07-31; until 2026-08-29 the request was always in clear text, and
  since then it is sealed once every member has registered a device. We did not check whether any
  request was read. What a member or operator can notice is under Known limits. Takes effect when
  this build is deployed.

- **How the coordinator saves a vault's own files was hardened.** Before, some small files of a
  vault were written in place, so a write cut by a crash or a full disk could leave a file that no
  longer read as it should; for the key file that meant 'no key', which opened the vault's private
  reads. No remote trigger was found. The key file and the device registry are now written through a
  temporary file and a rename, and refuse to be read as empty when unreadable. In the code since
  2026-07-31 for most of them (2026-08-29 for the key file). We did not check logs. Takes effect
  when this build is deployed.

- **Defects in the coordinator's write checks were fixed.** Before, a send request carried the
  address of the relay the coordinator would call, and the coordinator called it; it now calls only
  the relays it is configured with, over https (#270, in the code since 2026-07-31; the issue has
  been public since 2026-08-23). Two requests for the same vault could run at the same time when the
  query string of one named another vault, so a vote and a rename sent together could approve under
  two names (#576, in the code since 2026-08-28; the issue has been public since 2026-09-29).
  Approvals were counted as text, not as members, so a name recorded while a vault took unsigned
  actions kept counting (#575, since 2026-09-06; narrowed, still open: see Known limits). We did not
  check whether any of these was used. These are the changes for #575 (narrowed, still open), #576
  and #270, shipped in v0.10.0 on 2026-10-04. The disclosure has what each one was and since when:
  https://forum.zcashcommunity.com/t/konclave-a-group-vault-on-zcash-frost/57218/21. What a member
  or operator can notice: a request the coordinator now refuses gets a plain error, and **the
  coordinator needs `KONCLAVE_RELAY_BASES` set, to the relays the apps use, or it refuses every
  send** (see `DEPLOY.md`). Takes effect when this build is deployed.

- **A member could approve a payment in another member's name.** Once a vault requires signed
  actions, every vote carries a signature that proves which seat sent it. The coordinator checked
  that signature and then recorded the vote under the name written in the request, which the
  signature does not cover. So a member signing correctly for their own seat could send a second
  vote carrying a colleague's name, and it was recorded as that colleague's approval. On a vault
  that needs two approvals, one person could make a payment show as approved by both. Creating a
  payment or a payroll had the same fault: it could be recorded as proposed by someone else. A
  forged approval could not produce a signature by itself: signing a payment needs the members' key
  shares. What it broke is what a member's confirmation rests on: the screen said the group had
  approved something it had not. A vote, a payment, a payroll and a rename are now recorded under
  the name the member list gives the seat that signed them, never under the name the request
  carried. A request under another member's name is refused; one that differs from the list only by
  a space at its edge is accepted and recorded as the list spells it. Signed votes were merged on
  2026-09-06 and signed payments and payrolls on 2026-09-07, and this was open from the start. On
  2026-09-28 signed actions were on in two vaults on the production service, both of them the
  project's own test vaults. Takes effect when this build is deployed. **It closes this route and
  not every route to the same result: see Known limits.** Fixed 2026-09-29 and live that day, before
  v0.10.0. It appears under 0.11.0 because this file was not cut at v0.10.0, so the entries held
  back then moved under this heading together. Open from 2026-09-06 (votes) and 2026-09-07 (payments
  and payrolls). We did not check whether it was used: a proposal file does not record which seat
  signed.

- **Anyone holding a vault's link could lock its own members out of their books.** The key that
  proves a device may read a vault could be REPLACED by whoever had the vault's id, on any vault,
  including a protected one. Whoever replaced it chose the new key, so from then on they could read
  what that key protects and, on a vault with no device registered for sealing, its viewing key. It
  gave no part in signing, and it shut the members out: balance, ledger, proposals, members and
  history all refused, for everyone, on their own vault. And it would not have healed on its own,
  because nothing in the app ever re-registers that key after a vault is created; recovery would
  have been a hand-made request by someone who knew. Changing the key now requires the current one.
  Setting the FIRST one still requires nothing, which is what lets a new vault be protected at all.
  Open since the read protection shipped on 2026-08-28; no vault was affected.

- **Anyone holding a vault's link could take over a seat nobody had claimed yet.** Registering a
  device with the coordinator asked for no proof at all, so whoever had the vault id could claim any
  seat whose own member had not yet unlocked on a device - and from then on could vote as that
  member, while the real member's own device was refused with "that seat is taken". A seat taken
  this way could act on the coordinator as that member (propose, approve, refuse, rename, ask for a
  send). It could not sign: a signature needs that member's key share, which stays on the member's
  device. What it broke is the part that matters most, which is that an approval on screen is that
  member's approval. Claiming a seat now requires the key only a seated member's device can derive,
  the same one the private reads already ask for. A vault that has never been protected still
  registers devices as before. Checked on the live vaults: none was in the state where this could
  have been used - every one either had all its seats claimed or had none - but the window opens
  whenever members join at different times, and on one vault it had been open for two weeks.

- **The coordinator had no limit on how fast, or how often, anyone could ask it for things.** The
  relay has refused floods since August; the coordinator never did, because the limit lived in the
  relay's own code. Two things were open. Anyone could send requests as fast as they liked. And
  creating a vault the coordinator had never seen ran its heaviest work and wrote to its disk every
  time, with no ceiling. What this exposed is the service itself, which one source could slow down
  for everyone. Both now have a limit per source address: 300 requests every 10 seconds, and 5 new
  vaults an hour. What is counted is the vault, not the request, because every member's device
  registers the vault at the same moment when it is created: a group of any size creating a vault
  counts once, however many devices take part. The health check is never limited. A ceiling on the
  disk as a whole is still open. Open since the coordinator was first hosted. Takes effect when this
  build is deployed.

### Known limits

- **A device's registration, once it holds a seat, no longer changes by itself.** Unlocking again on
  the same device sends the same registration and changes nothing. A member whose seat is registered
  with a key that is not their device's cannot put it right by unlocking any more: it takes the
  operator at the desk, and `docs/RECOVERY.md`, procedure F, says how (by **replacing** the record,
  never by removing it first). A device that registered for sealing before seats existed can still
  gain its seat once, and whoever registers it first keeps it (#577).
- **A vault whose device registry cannot be read refuses governance writes.** A vote, a proposal, a
  rename or a send answers 503 with "this vault's device list cannot be read, so nothing can be
  changed until the operator restores it"; the viewing key and a sealed send are held back too, and
  the file is never rewritten from empty. Reading the vault's balance, proposals and ledger keeps
  working. The coordinator lists such vaults in its boot log (`device registries: ... UNREADABLE`).
  Before this change the same file was read as "no devices" and the vault accepted unsigned writes.
  `docs/RECOVERY.md`, procedure G.
- **A device key must now be one the coordinator can use.** A comms key it cannot seal to (a
  small-order point) and a write key that is not a canonical, non-weak Ed25519 point are refused with a
  400, as is a seat outside `1..total`. Registrations already on the volume are not re-checked. This
  does **not** stop a member from registering many keys of their own, which can still push a signing
  request past the relay's size limit or turn sealing on early: that needs a proof of the share, which
  is #577.
- **A send from a vault whose members' devices are not all registered needs a seat's signature.**
  A vault where every device record is in place sends as before (what is counted is device
  records, not seats). A vault where some are missing still sends when a seat signs the send, which
  every vault with a registered write key already requires. A vault with no registered write key
  and an incomplete set of device keys answers a send with 409, "this vault still has members whose
  devices are not registered; open it on a current build so a seat can sign the send". Until every
  device is registered, a signing request still reaches the relay unsealed.
- **A send waits for the quorum for at most 600 polls of about a second each** (the default is
  unchanged, 300). The build, the proof and each call to the relay are not time-limited, so this is
  not a promise about how long a send holds its vault.
- **A vault whose read key file cannot be read refuses every private read until the operator restores it**
  (`docs/RECOVERY.md`, procedure H), and the boot log lists such vaults.
- **A signed write's nonce is limited to 64 bytes.** The app sends 36.
- **Do not remove `read-key.json` to replace it.** Removing it for an instant lets the viewing-key
  route answer without a token (the route reads the file twice). Replace it with `mv -T`; the same
  goes for `device-keys.json` (`docs/RECOVERY.md`, F and H).

- **A payment can be held as "not settled", and a hold has no button.** After a send that did not
  finish cleanly the coordinator keeps a record of it on its volume (`send-attempts/`, public data
  only) and answers a new Send for that payment with "an earlier attempt to send this payment is not
  settled; it may already be on the network, do not retry yet". The hold ends by itself: when its
  transaction is mined the payment shows as sent (the next Send records it, and so does a read of the
  vault's proposals or ledger once the coordinator's wallet has synced past it, which a balance read
  does), and when the transaction can no longer be mined - its own expiry
  plus 10 blocks has passed - the next Send goes on. How long that takes depends on the transaction:
  about an hour for most payments, and for a single payment of a round amount (0.01, 0.02, 0.05,
  0.1 ZEC and the like, from a vault that still spends Orchard-pool funds) roughly one to two months.
  That figure is read from the engine's code and has not been measured on mainnet.
  **Do not make a replacement payment while one is held**: the held one may still be mined, and both
  would be paid. In a vault with a single note the wallet already counts that note as spent for the
  same time, so nothing else can be funded meanwhile.
- **Some holds have no way out of their own.** A transaction with no expiry; a wallet the coordinator
  cannot sync or read; a record it cannot read; a payment held past its own 72-hour deadline that is
  never mined (it reads expired). These need a founder at the desk, and `docs/RECOVERY.md`, procedure
  E, says what to check first.
- **The record needs a volume that can hard-link and sync a directory.** The coordinator says at boot
  whether its volume can, and how many payments are held. A volume that cannot refuses every real send,
  before any device is asked to sign.
- **Reading a vault can now write.** Reading its proposals, ledger or ledger CSV records a payment that
  is found mined (in `proposals/` and `ceremonies.jsonl`), and only while a payment is held. It
  looks at most once every 15 seconds per vault (it keeps the time in `last_promote`). Anyone who backs the volume up or reads it by hand as
  "read-only" should know.
- **The other members' devices can still say "Nothing was broadcast. You can sign again."** after a
  send that errored, because their screens decide that wording from the kind of error, and the error
  texts this coordinator now sends are not among the kinds they know. The coordinator refuses the
  repeat either way. Fixing the wording is the web app's.

- **One member can still make a payment read as approved by the group, by two other routes.** Found
  while reviewing the fix for a vote recorded under another member's name. While a vault still takes
  unsigned actions, anyone holding its id can record an approval under a member's name, and it keeps
  counting as that member's once the vault requires signatures, until that member votes on the
  payment. Their device shows it as theirs to sign, and a payment recorded that way can be given no
  deadline. Every vault takes unsigned actions from its creation until its first device registers
  (#575, narrowed in this release and not closed by it). And a member can register a device for
  a colleague's seat if that colleague has not opened the app since signed actions began, and then
  approve as them (#577). What is not yet trustworthy on its own is
  the line that says who approved. A third route, a vote and a rename sent at the same instant
  (#576), is closed in this release.

- **Two members with the same name count as one.** A vote replaces the earlier one recorded under
  the same name, so when two seats share a name, or names that differ only by spaces at the edges,
  their approvals leave one, and a vault that needs both of them cannot reach approval. Renaming one
  of two members whose names differ only at the edges clears both their approvals on payments not
  yet sent or expired, so both approve again, and where the two names are identical it renames both
  seats. Names that differ by more than that, chosen when the vault is created, avoid all of it, and
  a rename can no longer make two seats share one. Recording the seat with each vote would tell them
  apart; that is not built.

- **A name recorded on a payment under no member is reserved.** A rename to it is refused with
  "that name is already recorded on a payment", and since payments are never deleted it stays
  reserved; another spelling works. Such a name reaches a payment only while a vault takes unsigned
  actions, or as an old spelling of a member's own name.

- **A send refused for the relay shows the coordinator's own words.** A coordinator deployed without
  its relay setting, or with the relay spelled differently from what the app sends, refuses every
  send with an English message that the app shows as it comes, untranslated, and with nothing a
  member can act on. The apps send the relay the coordinator is configured with, so a member meets
  this only when the deploy step was missed or mistyped; `DEPLOY.md` has the check for both.

- **The app counts recorded names, not members.** A payment can show "2 of 2" and its quorum
  reached while the coordinator counts one approval and refuses to start its signing, and the
  ledger and its export list every recorded name as an approver. The coordinator's count is the one
  that decides.

- **A vault that requires signatures but never recorded a member list counts every name on a
  payment.** Its votes are refused, since there is no list to bind a signature to, but names
  recorded before it required signatures still count, and a signed send can start the signing for
  them.

- **If a limit is ever reached, the app does not say so.** It treats the refusal like a missing
  answer, so a screen can come up empty or name the wrong problem until it is reloaded. Nobody
  reaches either limit by using the product: one member sends about 4 requests every 10 seconds
  and an office of five with two tabs each about 42, against a limit of 300.

### Changed

- **The coordinator's boot log now reports its send records.** One line says whether the volume can
  hold them, one how many payments are held and how many of those have a record it cannot read, and
  one each (vault prefix and proposal id, up to 20; an unreadable record is marked).

- **Changing a vault's member list now needs the key that proves you can read the vault.** The list
  was already set once and never replaceable, which is what protected it; this closes the remaining
  sliver - the moments during a vault's creation before it is protected at all. Creating a vault is
  unaffected, because the list is claimed before the protection exists and the coordinator knows to
  allow that.
