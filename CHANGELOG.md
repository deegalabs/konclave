# Changelog

Written for the person who has to live with it: a treasurer holding real ZEC, not a reader of commit
messages. If an entry does not answer "what is different for me now", it does not belong here.

Format: [Keep a Changelog](https://keepachangelog.com/). Versions: [SemVer](https://semver.org/).
Dates are UTC.

## This file covers the desktop shell and the shared crates

Since 2026-09-20 each of the other parts keeps its own, because they ship on different clocks and a
single `Unreleased` section cannot say which of them an entry has actually reached:

- [ui/CHANGELOG.md](ui/CHANGELOG.md) - the app, which the web and the desktop BOTH ship
- [helper-server/CHANGELOG.md](helper-server/CHANGELOG.md) - the coordinator
- [relay-server/CHANGELOG.md](relay-server/CHANGELOG.md) - the blind relay

A desktop release body is ASSEMBLED from this file and `ui/CHANGELOG.md`, because a desktop release
ships both, followed by the list of commits since the previous release (git-cliff, `cliff.toml`).
`scripts/release.mjs --notes` does that, and cuts both sections when a version is cut.

Neither carries a version number; both report a build identity instead, and their files say why.
Entries from before that date were NOT moved out of this file - rewriting history to tidy it is how
context gets lost. `scripts/changelog-gate.mjs` decides which file a given change must touch, and
has tests.

## The categories decide what gets announced

This is the reason the file is categorised rather than written as prose. Without the categories,
nobody can tell a closed security hole from a polished button, and both end up in the same post or
neither does.

| Category | What goes in it | Announced |
|---|---|---|
| `Security` | A hole that was open, closed. Always says what was exposed and for how long. | Always. Forum post, and a MINOR release at minimum. |
| `Added` | Something a member can now do that they could not before. | Yes, in the release post. |
| `Changed` | Same capability, different behaviour a member will notice. | Only if it changes a habit. |
| `Fixed` | It was broken, now it is not. | Only if a member hit it, or could have. |
| `Known limits` | What is still not done. Survives the release, never a draft note. | Always. |

Anything a member cannot notice (refactor, test, CI, dependency bump) does not go in at all. CI
enforces the reverse: a PR touching source a member meets must update this file or carry the
`no-changelog` label.

At release time `node scripts/release.mjs <version>` renames `Unreleased` to the version, and
`--notes` prints that section as the desktop release body, so the tag, the installer and the in-app
version badge agree.

### Versioning while pre-1.0

`0.MINOR.PATCH`. Anything under `Security` or `Added` takes a MINOR. A release with only `Fixed`
takes a PATCH. There is no 1.0 while items remain under `Known limits` that have not been closed or
explicitly accepted.

---

## [Unreleased]

## [0.28.1] 2026-12-28

> **Services deployed when this was cut (2026-12-28):** coordinator `1cd9cb41`, relay `831d7896324dda41`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.


## [0.28.0] 2026-12-28

> **Services deployed when this was cut (2026-12-28):** coordinator `2b2082c1`, relay `245cfd461bec2828`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.


### Security

- **The local bridge's send is more careful.** The full account is published with the disclosure of this fix.
- **The record the coordinator keeps of each payment it sends is kept more durably.** Nothing changes for members in ordinary use. The hosted coordinator has run this since 2026-12-28. The full account is published with the disclosure of this fix.

### Added

- **The local bridge (`konclave serve`) can check the network for a held send: `POST /api/proposals/{id}/settle`.**
  It runs the same settling step a send runs before it builds anything, and nothing else: it never
  builds, proves or broadcasts. It sits behind the same session and request-token checks as Send. A send
  found mined is recorded as sent; one that can no longer be mined is archived, after which Send is offered
  again, with its own preview and confirmation, if the payment is still within its deadline; one that may still be mined stays held.
  When it keeps a send held it says why (it can still be mined until a block height, its record cannot
  be read, the network could not be read, or the dead send's record could not be closed), and the
  screen words each differently, in English and Portuguese. When a send is found dead the screen
  says so in a line before Send comes back, and announces it.

### Changed

- **`orchestrator::AddressKind` no longer classifies by prefix.** `AddressKind::classify` reads the
  one destination verdict, and the new `orchestrator::validation::destination` is the gate that
  refuses. Only the demo bridge, with no wallet, still lets an undecodable placeholder through by its
  prefix (#1187).
- **The device reads a destination through the seal.** `konclave-wasm` exports `destinationVerdict`,
  which answers the seal's code for an address, and its receiver reader now calls the seal's instead of
  its own copy, so the app, the coordinator and the local bridge have one reader of an address (#1187).
- **The sealing library has an adapter for a second box format, switched off.** `konclave-seal`
  gains a `hybrid` build feature that wraps the box in `crates/xwing-box` with Konclave's own label,
  family names and body encryption, with known-answer vectors and a second reader in another
  language that recomputes them. No shipped build turns the feature on, so nothing a member sends,
  stores or opens changes. The shared body encryption now takes associated data; the existing
  sealing is the empty case and its bytes are unchanged.

### Fixed

- **On the local bridge (`konclave serve`), a payment whose send is on record and not settled no longer reads as ready to send.**
  After a send whose answer was lost, the proposal came back as ready, and the screen did not say that a
  send was on record. The bridge now says on the proposal itself that a send is on record (with its txid when it has one, or that the record
  cannot be read), and the screen shows "May be on the network" with a "Check the network" button
  in place of Send. The payment keeps reserving its funds until it is settled. This is the local bridge
  only; the hosted coordinator is unchanged.
  A held payment is never expired by the device's clock either: it stays held, reserving its funds,
  past its deadline until the network is checked.
- **On the local bridge (`konclave serve`), reconciling the vault no longer marks a payment that went out as superseded.**
  Reconciling the vault took a payment whose broadcast answer was lost, still showing as
  ready, for a reservation the chain could not fund, because the balance had dropped by that very
  payment, and marked it superseded. It now reads the record each send leaves, leaves such a payment
  alone while its transaction is not mined, and records it as sent, then confirmed, once the wallet
  the send used shows it mined. The app does not run this on its own: it happens when the vault is
  reconciled.
- **On the local bridge (`konclave serve`), a payment that reached quorum and is past its deadline reads as expired, as on the screen.**
  A payment whose send is on record and not settled stays held, reserving its funds, until the network is checked.
- **The local bridge (`konclave serve`) names the record error in every answer to a send.** When the broadcast succeeded but the bridge could not mark the proposal sent, its answer left out the error whenever the old proposal could still be read, so nothing after it could tell that the record was missing.
- **On the local bridge (`konclave serve`), "Check the network" answers more exactly.** When the proposal could not
  be read back after a check that closed a send, the answer was an empty success; it now tells the
  screen to read the payment again, and the screen says so. A refusal because the records cannot
  be listed names the proposal's real state, not always "ready", and a held payment with no known
  expiry no longer reports a block 0. The notes on the reconcile route no longer say it reads
  fresh chain state: it reads each wallet as of its last sync.
- **The local bridge (`konclave serve`) refuses a request whose body could not be read.** When the connection failed
  while the bridge was reading a request's body, it handled the request as if it
  had no body. Every handler then refused it, so a member would not have noticed. Now the bridge
  answers with a clear error, as the hosted services already did, and the handler is not reached.
- **An expired address is refused by name.** When the wallet library refuses a destination for its
  ZIP 316 expiry (expired, or expiring before the transaction could be mined), the signer now says
  so in a form the coordinator and the local bridge (`konclave serve`) read, and both answer with reason
  `destination_expired` and, for a payroll, the line. Before, the send failed with the library's
  debug text. The rule stays in the library; nothing here re-checks an expiry (#1053).
  The refusal names a line only if the request sent it and it is still on screen. Before, a line
  number the request did not have, or a row since removed, was shown as the coordinator gave it.
- **A valid address the vault cannot pay is refused by name, never as "invalid".** The coordinator and
  the local bridge (`konclave serve`) now read one verdict on a destination. A newer unified address (`zu1`,
  `tu1`) with an Orchard receiver is accepted; the bridge used to call it unrecognized. A TEX address
  is refused as a TEX address; the bridge used to count it as payable. A Sapling-only address,
  an address of another network and a Sprout address are each refused with their own reason, and the
  refusal carries a stable `reason` code beside its text (#1187, #1292). A refusal now asks for a
  shielded address that accepts Orchard instead of one that starts with `u1`, since a payable `zu1`
  address does not start with it; the app no longer words an address of another network as a testnet address.
- **A proposal's deadline is read the same way by the hosted coordinator and the local bridge.**
  Both now agree on the deadline second: a proposal is still open during the second its deadline
  names and expired after it. A payment whose approval has run out is not sent, and can be proposed
  again.
- **A send-record folder that could not be listed no longer counts as "nothing held".**
  When the vault was reconciled or the helper started, any error listing a vault's send records other
  than "it does not exist" was read as an empty folder, and so was a record folder entry or a vault
  entry that could not be looked at, and the start-up line said nothing was held. A send itself was never affected: it reads its own record and
  refuses on any error. Now only a missing folder means nothing is held, and the screen says that the
  device could not read its records, rather than that a send of the payment is on record. It needed a
  fault on the host's own disk, not anyone's request.

### Known limits

- **On the local bridge (`konclave serve`), a payment that went out but whose record could not be saved reads "May be on the network", not "Sent", until the network is checked.** The Proposal screen no longer offers Send for it: it offers "Check the network", which reads the wallet and either records the payment as sent (once it is mined) or, when the send can no longer be mined, closes the record so Send returns. While the transaction can still be mined the proposal stays held and keeps reserving its funds, and you check again later. A record the device cannot read at all holds the payment with no txid to show; it stays held until the record is resolved by hand. Reconciling the vault leaves such a payment alone while its transaction is not mined. Local bridge only: the hosted coordinator is unchanged. Check the txid in the vault's history before proposing the payment again.
- **Max does not empty a vault that holds three or more notes, and a send at the lower fee leaves a remainder.** Max reserves the fee of a payment that spends two notes, so for a vault of three or more notes the proposal is refused as short by 5,000 zatoshis for each note after the second. The refusal names what the vault holds and what the payment needs: lower the amount by the difference and propose again. The send is checked at the old fee of 5,000 per action, and where it is built at the lower fee of ZIP 2009 the difference stays in the vault as change: 4,000 zatoshis for each action, so 8,000 for one or two notes and 20,000 for five. A later send is checked at the old fee too, which needs the amount plus at least 10,000 zatoshis, so 8,000 zatoshis of that remainder cannot be moved out; a larger remainder can be sent out down to those 8,000. An action that moves everything out, at the fee the send is built at, is planned and not built ([#1355](https://github.com/deegalabs/konclave/issues/1355)).
- **No Konclave vault should be expected to be recoverable under ZIP 2005 (quantum recoverability).** Move a vault's funds out now, with normal payments that its members approve and sign, to a regular Ironwood account (an ordinary single-signature shielded wallet). Moving them to another Konclave vault does not help. The app refuses to sign a payment out of a vault marked Open, so do not add funds to one. If your vault is marked Open and holds funds, or if for any other reason the app does not let you move your vault's funds out, write to security@deegalabs.com. Do not send your backup file or your passphrase. On 23 December 2026 the Zcash Foundation asked anyone who holds ZEC in a FROST multisig to move it out now ([announcement](https://forum.zcashcommunity.com/t/frost-on-zcash-stop-new-deployments-and-move-funds-out-of-frost-multisigs/60479)). On 20 December 2026 Daira-Emma Hopwood, a co-owner of ZIP 2005, strongly recommended against any further deployment of FROST, and wrote that ZEC still in FROST multisigs when the interim post-quantum protocol is deployed, or when the Ironwood pool is frozen in an emergency, "will likely be frozen". No vault uses the `use_qsk = true` derivation that ZIP 2005 specifies for FROST, and a later edit of the same comment says that even if it is present in that protocol, "it will not work with FROST" ([pqzcash#49](https://github.com/zcash/pqzcash/issues/49#issuecomment-7879162707)). The 0.27.0 entry said that moving funds to a vault created with that derivation would make them recoverable; that is withdrawn.

## [0.27.3] 2026-12-23

> **Services deployed when this was cut (2026-12-23):** coordinator `2b2082c1`, relay `245cfd461bec2828`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.


## [0.27.2] 2026-12-16

> **Services deployed when this was cut (2026-12-16):** coordinator `0fe26198`, relay `245cfd461bec2828`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.


### Changed

- **The shared crates link the backport of NU8 to the Zcash crates they already use, from git.** The
  pinned Zcash crates of v0.27.1 did not know NU8 (ZIP 280, mainnet block 3,685,000), so every
  transaction built with them past the upgrade was for NU7, which the network refuses. No crates.io
  release of these versions carries NU8, so the 14 crates come from zcash/librustzcash at the head
  commit of its PR 3676 (its merge into the branch, bfb6f9e, has the same tree), pinned by the full
  commit id, at the same version numbers. The build check
  on the signing crates' dependencies now admits a git source only when it is that exact source, and
  the test that compares our upgrade table with the crates' no longer exempts NU8. See
  `helper-server/CHANGELOG.md` and `ui/CHANGELOG.md` for what members see.

### Known limits

- The desktop app's local bridge builds a payment with no pause around an upgrade and no check of the
  upgrade it is built for. Past the NU8 block it builds for NU8 only when the `konclave-signer` and `zcash-devtool` it is pointed at come from this release; a
  payment it builds in the last blocks before an upgrade can be refused by the network, and nothing
  moves.

## [0.27.1] 2026-12-15

> **Services deployed when this was cut (2026-12-15):** coordinator `f063376f`, relay `245cfd461bec2828`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.


### Changed

- **The mainnet upgrade table has the NU8 row (ZIP 280: block 3,685,000, branch 0x42E13092).** The coordinator and the app read it to pause payments around the upgrade and to refuse a transaction made for the old rules past it; see `ui/CHANGELOG.md` and `helper-server/CHANGELOG.md` for what members see. The pinned Zcash crates do not know NU8 yet. The row is scheduled, not seen: until a release whose reference block was measured on NU8, it pauses payments and drives the transaction checks but does not shorten how long an earlier transaction counts as able to be mined, so the app keeps warning before a payment is signed again until that transaction's own expiry.

### Known limits

- The desktop app's local bridge builds a payment with no pause around the upgrade and no check of the upgrade it is built for; a payment it makes past the NU8 block is refused by the network, nothing moves.

## [0.27.0] 2026-12-14

> **Services deployed when this was cut (2026-12-14):** coordinator `1d51a21b`, relay `e5a3e83ea511b6d5`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.
> The coordinator changes below take effect when the coordinator is redeployed from this release;
> until then it answers as `1d51a21b` does.


### Security

- **The shared vault module gains a check that a backup uses before a restore relies on it** (#1224). The full account is published with the disclosure of this fix.

### Changed

- **The coordinator says plainly when a registration carries a key that cannot be a vault's key
  (#590).** Such a registration is refused with an error that says so. Since v0.18.0 it was already
  refused, with a general message.
- **The coordinator answers a vault with a quorum of 1 with a clear error (#589).** It says a vault
  needs at least 2 approvals. Both create screens have offered 2 as the lowest choice since v0.17.0.
  Since v0.18.0 the coordinator already refused such a registration, with a general message. A vault
  registered with a quorum of 1 before that could not have signed a payment, because the signing
  library needs at least 2 signers.
- **A backup written by a newer Konclave is reported as that.** The format registry in konclave-seal now answers, by family name, whether this build opens a version (`formatSupport`, exposed through the WASM, which answers unknown for anything that is not a whole number in the version range) and which versions a family's writers produce (`formatProduces`); the vault export reads both. The unused `DeviceKey.openEnvelope` binding is removed from the WASM; the signing-request and viewing-key readers cover what it was used for.
- **A signing request from a newer Konclave is now told apart from a message that is not a request.** The device reader decides it from the request's label before anything is opened, and the app records only the category `update` in its log. The shared envelope reader in konclave-seal refuses a newer envelope the same way; no screen reads that refusal yet.
- **The viewing-key answer has one reader in konclave-seal.** It decides from the answer's label whether it is the plaintext of a vault not yet migrated, the sealed envelope, or a newer version (told apart as `update`), and the WASM module offers it to the app. The app's two copies of that reading are gone. A well-formed answer reads as before; an answer labelled sealed is no longer read from a viewing key in the clear beside it.
- **A refused signing request says why, in one word.** The device reader in `konclave-seal` now reports the category of a refusal (no box for this device, tampered, malformed, not a signing request) beside its error, so the app logs the category without reading the error text.
- **The vault key check has one home.** The coordinator and the seat certificate check now ask the same function whether a vault key is one a vault can have.
- **The browser signer wipes its own signing nonces and DKG secrets.** A device's signing nonce is now wiped in place with volatile writes as soon as it has made its share. The vault-creation secrets the module holds (the round-1 and round-2 secret packages, the round-2 shares other seats send, and the serialized key package) are wiped the same way when the module drops them. Before, the nonce and the round-2 secret rested on frost-core's own zeroization, which uses plain stores ([ZcashFoundation/frost#1110](https://github.com/ZcashFoundation/frost/issues/1110)). It is a best effort: it does not reach a nonce that never made a share once the page frees its handle, copies made while signing, frost-core values decoded along the way and copies frost-core makes inside its own functions, or bytes already handed to the page. The README's line on zeroization now says what the local build wipes, and that it is a best effort.

### Fixed

- **The local bridge no longer makes an id, a session token or a ceremony directory without
  randomness** (#1044). Each was made by ignoring an error from the operating system's random
  generator, so a failed generator gave an all-zero value: every new proposal and beneficiary got
  the same id, and the session token that guards the bridge's writes was a known value. Now a
  create answers 500 and writes nothing, the bridge does not start without a session token, and a
  ceremony stops when it cannot draw its directory's name.
- **The local bridge never replaces a stored proposal or beneficiary when it creates one** (#1044).
  Creating wrote through an insert-or-update, so a new record that reused a stored id overwrote it.
  Creating now refuses an id already stored, and changing a proposal updates only one already
  stored for the same vault, so neither path can do the other's job. The coordinator's store is not
  changed here.
- **The local bridge's key ceremony makes its working directories by the same rule as its other
  private files.** The ceremony's temporary directory and the new vault's directory are now always
  fresh and private to the user who runs the bridge, and the sealed files are written only as new
  files. A vaults directory other users can write to is now refused, with the command that fixes
  it. The rule lives once, in `orchestrator/src/secrets.rs`.
- **The coordinator keeps its fallback server for a send when only two servers answer.** With two
  servers answering, the coordinator took the point halfway between their heights as the network's
  height and left out of a send any server more than three blocks from it, so two servers seven or
  more blocks apart could leave a send with only the server it started on. The three-block limit
  now applies only when at least three servers answer; with fewer, every server that answers on the
  right network and branch stays a fallback.
- **A tie between servers reporting different network branches no longer moves the coordinator off
  a server that answers.** When as many servers reported one branch as another, the coordinator went
  with the branch of the first server in its list and treated the server it was using as failed, so
  with two servers the first one could take over from a healthy second one on its word alone. A tie
  now goes to the branch of the server in use when it answers on the right network, and a new
  vault's birthday is read from that same branch. Nothing else reads a tie as a verdict: a send now
  also falls back to the servers of every tied branch it would have left out, after every server it
  would have tried without the tie, and `/api/health` reports the `ok` of every server on a tied
  branch as `null`. A strict majority still
  decides.
- **A send handles every light-client server's answer the same way.** The same signed transaction
  goes through the configured servers, within three minutes in all. If no server
  takes it, the app still says the payment may or may not have reached the network, keeps the
  attempt on record, and the coordinator's log names what each server answered.
- **The signing crates place mainnet's clock on the NU7 block (#918).** A device turns its clock into
  a block height to judge a transaction's expiry. It counted from the NU6.3 activation, so since NU7
  shortened blocks to 25 seconds its figure has drifted from the chain. It now counts from block 3,543,405, read on
  2026-12-02 from three lightwalletd servers and a block explorer. A payment from one note is now
  estimated at two actions, the count such payments have on mainnet. The estimate is still priced at
  5,000 zatoshis an action, the higher of the two rates a device accepts, so a single payment shows
  10,000 zatoshis where it showed 15,000.
- **The local bridge (`konclave serve`) sends a payment only when the request says whether it is a
  dry run.** A send request that is empty, does not read, or leaves that out is refused with an
  error, and nothing is sent. Before, such a request was handled as a real send. The app's own screens
  always say it, so they were not affected; only a request written by hand or by a script could be.

### Known limits

- **With a list of light-client servers, the coordinator can stay on, or move to, a server that still answers but has stopped following the chain.** It leaves such a server only when at least three others answer within 20 blocks of the median of the answers. In a list of five, three such servers that stop together move it onto one of them, and fewer are enough while other servers do not answer: two stopped and one down, or one stopped and two down, keep it on a stopped server it is using. In a list of four, two that stop together already keep it on the server it is on, even when that is one of them. The coordinator still leaves a server that stops answering altogether, but not always for a live one: if the server in use stops answering while two others have stopped and at most one other still answers, it moves to one that stopped (in a list of five, two stopped and one more down; in a list of four, two stopped). Until the stopped servers catch up or are taken off the list (a restart of the coordinator), the vaults' balances and histories stop advancing, and a payment sent in that time may not be mined. The health answer does not mark this as a failure, and may mark the live server as not ok: compare each server's `height_lag` instead. The more of the list one operator runs, the more one problem on that operator's side can do it.
- **Vaults created with the current key derivation are not recoverable under ZIP 2005 (quantum recoverability).** Amended on 24 December 2026: this entry said that new vaults would use the `use_qsk = true` derivation once two conditions were met, and that moving funds to such a vault would make them recoverable. Both statements are withdrawn: no Konclave vault should be expected to be recoverable, and moving funds to another one does not change that. No vault uses that derivation. On 20 December 2026 Daira-Emma Hopwood, a co-owner of ZIP 2005, wrote that ZEC still in FROST multisigs when the interim post-quantum protocol is deployed, or when the Ironwood pool is frozen in an emergency, "will likely be frozen" ([pqzcash#49](https://github.com/zcash/pqzcash/issues/49#issuecomment-7879162707)). Move a vault's funds out now, with normal payments that its members approve and sign, to a regular Ironwood account. The app refuses to sign a payment out of a vault marked Open, so do not add funds to one. If your vault is marked Open and holds funds, or if for any other reason the app does not let you move your vault's funds out, write to security@deegalabs.com. Do not send your backup file or your passphrase. (#737)

## [0.26.0] 2026-11-30

> **Services deployed when this was cut (2026-11-30):** coordinator `1d51a21b`, relay `e5a3e83ea511b6d5`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.


## [0.25.0] 2026-11-25

> **Services deployed when this was cut (2026-11-25):** coordinator `4466e34c`, relay `e5a3e83ea511b6d5`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.


### Security

- **`konclave-seal` holds the one rule for how many actions a payment may carry, and the device reads it.** The device counts the spends that await the vault's signature and carry a value it confirmed with the vault's viewing key, and the outputs that carry value (and the one zero-value change the wallet makes when a note is taken exactly), and refuses a bundle with more actions than those need. A spend the device cannot verify is refused. A bundle that moves nothing is refused. The rule is read against the upstream builder's own action count for up to eight spends and eight outputs, with and without a zero-value change, under both flag sets. `bundle_shape` takes the vault's viewing key, read in one place (`receivers::vault_fvk`). `readForSigning` takes the vault's own receivers, its viewing key and its group key, and refuses a key that does not derive the receivers the device recorded. The SDK exports `readForSigning`, the reading a device signs on; its `readPayment` is a preview that has no viewing key and does not apply the bound.

### Fixed

- **The saved-key check also reads the vault's whole public package.** It now refuses a package that
  is not one vault's (the seats it holds, its quorum and the public shares of every seat), not only
  the entry for the seat being checked.

## [0.24.0] 2026-11-23

> **Services deployed when this was cut (2026-11-23):** coordinator `4852aea7`, relay `d44db796681d0109`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.


### Security

- **The shared server code, and the rule for the actions members sign, are stricter.** These reach
  the coordinator and the relay. Nothing changes for members in ordinary use. The hosted services
  run this. The full account is published with the disclosure of this fix.

## [0.23.0] 2026-11-23

> **Services deployed when this was cut (2026-11-23):** coordinator `fcd2abbb`, relay `68c687b62bc3d547`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.


### Security

- **The copy of a transaction the coordinator shares for signing no longer carries what finishes
  it,** so whoever could read an unsealed signing request can no longer put the signed transaction
  together and broadcast it themselves (the shared `orchestrator` crate; the coordinator's entry is
  in [helper-server/CHANGELOG.md](helper-server/CHANGELOG.md)).
- **An approval counts once per member, and only if it was signed once the vault requires signatures
  (#575).** An approval used to be a name: one recorded under a member's exact name while a vault
  still took unsigned actions went on counting as theirs after the vault required signatures, and two
  members with the same name counted as one. Votes now record their seat and their signature; the
  coordinator counts seats (a vote recorded without a signature no longer counts on a payment still
  open once signatures are required). An approval given before a vault required signatures has to be given
  again.
- **A send's working files no longer touch the coordinator's volume, and no longer stay on the
  local bridge or the command line.** On the hosted coordinator, the proven and signed transaction of each
  send were written to its volume while the send ran; since 27 August 2026 they were removed when
  the send ended, whatever the outcome, and before that date they stayed. A backup or copy of the
  volume taken while a send was running, or a send interrupted before the coordinator restarted,
  held them. Whoever can read that volume or such a backup also holds each vault's viewing key and
  its proposals there, so these files showed no payment that reader could not already read. On the
  local bridge and the command line, a send left the proven transaction, the signatures and the
  signed transaction on the member's machine, and named where the signed one was; after a practice
  run, that file was a fully signed transaction that anyone with access to the machine could have
  broadcast, although the member had chosen not to. They are now kept in private temporary storage,
  readable only by the account that runs the send on Linux and macOS, and removed when the step
  ends, on every outcome; the coordinator also removes, when it starts, any that an interrupted send
  left, and the recovery backup leaves out each vault's send working directory. It never gave access
  to a share, and nothing could be broadcast but a transaction the quorum had signed. The
  coordinator's entry is in [helper-server/CHANGELOG.md](helper-server/CHANGELOG.md). Live on
  the hosted coordinator since 23 November 2026, and in the local bridge and the command line from this
  release, published on 23 November 2026; the files were kept on the coordinator's volume from
  31 July 2026 to 23 November 2026. On the member's machine, this release stops writing them, but it
  does not remove what an earlier version left in the directory the ceremony config names as
  `work_dir`: `tx2-proven.pczt`, `sig-*.raw` and `tx3-signed.pczt`, and `net-tx2-proven.pczt` and
  `net-tx3-signed.pczt` from `konclave net-send`, a practice run's signed transaction among them.
  Nothing in this release reads them: delete them once no send from an earlier version is running.

### Added

- **The coordinator's health answer lists the light-client servers it uses** and, for each, whether the last check found it
  answering on the right chain and how many blocks it is from the middle of the others. It reports what the last
  background check found and never checks on request. The boot log names each server.
- **The coordinator can be given several light-client servers** and keeps working when one stops answering: it uses
  the one it is on while that one answers and stays near the others, and moves to another only when it stops
  answering or falls well behind and at least three others agree. One configured server behaves as before.

### Fixed

- **The browser core can say whether a saved key belongs to a seat of a vault.** One check in the
  signing core compares a device's saved key with the vault's public keys (the seat, the vault key,
  the quorum and the public share recorded for the seat). The app uses it to refuse a backup, or a
  saved copy, that is not the seat's own; see the app's changelog.
- **The local bridge's API answers are not kept by the browser's cache.**
- **A body sent to the local bridge in chunks is held to the same 2 MiB limit as one that announces its length**
  (#1088). The limit read only the announced length, so a chunked body reached the bridge's handler whatever its
  size; now a larger one is refused with `413`. A request asking to upgrade the connection is refused, since the
  bridge has no use for one.
- **A send no longer fails because one light-client server stops answering.** When the server a send is broadcast through
  cannot be reached, or does not answer within its time limit, the coordinator sends the same signed transaction through
  the next server it has that is close to the others, within three minutes in all. A failure after the transaction was
  handed to a server is reported as it is and not tried elsewhere. If no server takes it after a time-out, the message says the transaction may have reached
  the network and not to send it again before checking, since a server that timed out may have received it.
- **The coordinator reads the devices' signing answer more reliably while it waits for it.** How it
  sorts the messages in the signing room was tightened, and an answer whose check could not run for a
  moment is read again a few times instead of being dropped. The signer now tells a refused
  signature apart from a check that could not run by its exit status, and the coordinator asks the
  signer whether it does before reading its exits that way.
- **A light-client server that stops answering no longer holds a vault.** Every call the coordinator and the local
  bridge make to that server (the broadcast, registering a vault's viewing key, reading the chain's tip, and the sync
  as before) now stops at a deadline, and the caller reports the failure. On the hosted coordinator a broadcast that is
  stopped keeps its attempt on record, as any broadcast error does there, so nothing signs again because of it.
- **A coordinator or relay that lost its request workers now stops with a failure code, so the platform can restart
  it.** Each server answers requests on a fixed set of worker threads. A worker that failed ended alone, the server
  went on with fewer, and when none were left it exited as if it had been stopped on purpose (code 0), which a
  restart-on-failure policy does not restart. Now the first worker to end takes the process with it, with code 70,
  and the log says which server stopped. Requests in flight on the other workers end too: a send that had reached
  its broadcast wrote its record to the volume first, and the coordinator reports it as held when it starts again; a
  send still collecting its signatures had broadcast nothing and is signed again. The local bridge exits the same way
  when its loop ends. A request whose handler fails at the relay is now answered with a 500 and costs only its own answer, as
  it already was at the coordinator.

### Known limits

- **The automatic check of Rust dependencies against published security advisories does not cover
  the two tools the coordinator runs that are built from other projects.** It checks the root lock
  (the coordinator, the signer, the browser's signing module and the desktop shell) and the relay's
  own lock, not the lock under `engine/patches/` that `zcash-devtool` is built from, nor the one
  `zcash-sign` is built with in the Zcash Foundation's `frost-tools`. Open advisories against the
  `zcash-devtool` lock are being triaged before it is added.
- **A coordinator taken back to a version before this release counts names again.** Each proposal
  keeps the names beside the votes, so an older coordinator reads every record, but it counts the
  names, with the limits the change to counting approvals (Security, above) removes. A proposal it
  writes keeps only the names, so if it is still open after the update, its members vote again.
- **A vault created before 8 November 2026 and restored on a coordinator without its device
  registry takes unsigned actions again,** and approvals recorded without a signature count again,
  until its members unlock and register. A vault created since then does not open: it refuses
  votes, proposals and sends instead. Whoever runs the coordinator restores the registry with the
  vault, from the backup (`docs/RECOVERY.md`, D and G), and tells the members when none exists.
- **Who holds a seat is not proven on vaults created before 8 November 2026 (#577).** An approval
  counts once per seat, but on an older vault the first device to register a seat's key holds that
  seat, and its approvals and refusals count as the seat's. A vault created since then proves each
  seat with its share.

## [0.22.0] 2026-11-20

> **Services deployed when this was cut (2026-11-20):** coordinator `e5e581ee`, relay `68c687b62bc3d547`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.


### Security

- **The coordinator builds a vault's payments from fewer of its notes.** A payment the vault's funds
  can pay is now built within the size the vault's devices can sign in cases where it was refused as
  too large. When the usual split of the change into several notes would make a transaction too
  large, its change is paid to one note instead. The hosted coordinator has run this since
  2026-11-18; details follow in a later entry.

### Added

- **Anyone can check that the web app is a published release.** From this release on, each release
  publishes `web-manifest.json`: the SHA-256 of every file of the web app it builds, with a build
  attestation, and its fingerprint in the release notes. `node scripts/verify-web.mjs` fetches every
  one of those files from www.konclave.xyz and compares it, file by file, with the manifest of the
  version the site claims; it also checks the security headers, and calls a site serving another
  commit "NOT A RELEASE". How to run it and what it does not prove: `docs/VERIFY-WEB.md`. It
  detects a modified app for whoever runs it, at that moment; it does not stop a compromised host,
  does not prove what another member received, and the installed app does not yet refuse an update
  that is not a release (#605).

### Changed

- **CI now checks the committed lockfile against the dependency supply-chain settings** (#820). A
  separate job runs pnpm 12, pinned by the integrity of its tarballs and only to verify, because it
  re-applies the minimum release age and the trust policy to every locked entry, which pnpm 10's
  `--frozen-lockfile` install does not. It first refuses settings weaker than the ones documented:
  the settings pnpm resolves must be on an allowlist (a shorter age, an exclude that is not one
  exact version, another registry or any other key is refused), `.npmrc` may set nothing but
  `engine-strict`, and no pnpmfile runs. Then it proves the check is live: with the trust
  excludes removed it must refuse `semver@6.3.1`, and with an absurd minimum age it must refuse on
  age. A registry it cannot reach is reported as "could not verify", never as a pass, and the jobs
  that install fail when the check did not pass. Its first run found a third locked package the
  trust policy refuses, which the 0.21.0 entry, counting two, had missed: `undici-types@6.21.0`
  (type definitions that `@types/node` requires, published without the provenance its earlier
  releases carried), now excluded by exact version with its reason in `pnpm-workspace.yaml`.
- **Correction to 0.21.0: the coordinator checks the fee of its own transaction before the devices
  are asked to sign it, not before anyone is asked to approve it.** The 0.21.0 entry on the
  builder's fee permission said the second; the check runs when the payment is built for signing,
  after the members have approved it. What it checks is unchanged.
- **The local MCP server runs on a patched MCP SDK.** `mcp-server` now requires
  `@modelcontextprotocol/sdk` 1.32.2, and the packages it pulls in (hono, `@hono/node-server`,
  express's body-parser, proxy-addr and qs, ip-address, fast-uri) move to their patched releases.
  The advisories concern HTTP server transports and the frameworks behind them, OAuth clients,
  proxy and IP-range checks, URI parsing and hono's HTML helpers. This server speaks only stdio to
  the assistant that starts it: the HTTP stack never loads, and fast-uri is loaded only by the SDK's
  schema validator, over the server's own tool schemas. Nothing here reaches the coordinator, the
  relay, the signer or the web app: the web build is byte-identical before and after (same commit id
  embedded).
- **A security report by email can be encrypted.** `SECURITY.md` now gives the PGP key for
  security@deegalabs.com (published at `www.deegalabs.com/.well-known/pgp-key.txt`, fingerprint
  `E266 E6A9 3F09 1314 EDFC AD07 B51B FE1A C8C2 B361`, expires 2028-11-13). The 0.21.0 entry said
  no key was published for that address; one is now. The GitHub advisory form stays a private
  channel too.

### Fixed

- **The local MCP server sends the amount the assistant meant, and says why one is refused.** A
  number written with an exponent (such as `1e-7`) or one that is not finite was sent to the app as
  `"1e-7"` or `"Infinity"`; the tool now refuses it and asks for a decimal string. When the app
  refuses an amount or a payroll line, the assistant now gets the reason and the line number, not
  only "invalid amount". The rule for what counts as an amount stays in the app (#973).

### Known limits

- **The lockfile check does not cover every install.** The desktop release workflow and the Vercel
  preview build install without it in front of them, and no control shows that `blockExoticSubdeps`
  is re-applied to entries already in the lockfile (the lockfile holds no git or tarball entry for
  it to refuse). This narrows the 0.21.0 limit "CI does not enforce the dependency supply-chain
  settings".
- **A vault that holds any of its funds in the older Orchard pool does not fully benefit from the
  change to how payments choose notes** (Security, above). Amended on 24 December 2026: this entry
  gave payments to a new vault as the remedy. That advice is withdrawn. Every Konclave vault is a FROST multisig, whichever pool its funds are in. On 20 December
  2026 Daira-Emma Hopwood, a co-owner of ZIP 2005, wrote that ZEC still in FROST multisigs when the
  interim post-quantum protocol is deployed, or when the Ironwood pool is frozen in an emergency,
  "will likely be frozen"
  ([pqzcash#49](https://github.com/zcash/pqzcash/issues/49#issuecomment-7879162707)).
  Move a vault's funds out now, with normal payments that its members approve and sign, to a regular Ironwood account.
  The app refuses to sign a payment out of a vault marked Open, so do not add funds to one. If your vault is marked Open and holds funds, or if for any other reason the app does not let you move your vault's funds out, write to security@deegalabs.com. Do not send your backup file or your passphrase.
- **A device's record of what it signed stays on that device.** A member who signs for the same seat
  on another device (a backup restored there included), in another browser or a private window, or
  after clearing the browser's storage is not warned there that the seat already signed that payment,
  and signing again could pay it twice. A device that reads the chain itself would narrow this (#516,
  not scheduled).

## [0.21.0] 2026-11-14

> **Services deployed when this was cut (2026-11-14):** coordinator `027c4a6c`, relay `68c687b62bc3d547`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.


### Added

- **Each seat's device reports the network fee era it accepts (#847).** One function in the era table
  (`fee_from`) answers the height from which this build accepts the lower fee, the wasm exposes it,
  and the coordinator stores it per seat. No behaviour change in what a payment pays.

### Changed

- **The builder of a payment or a payroll can take a permission into its network-fee decision, and a
  switch pins it.** The coordinator's builder reads the wallet's own block height and a permission,
  and the coordinator checks the fee of its own transaction before anyone is asked to approve it,
  refusing it unless it pays exactly the fee the builder's rule gives (a consistency check on its own
  build, not a defence: from block 3,590,000 the devices accept either fee). A
  vault can be given the permission only when every one of its seats has reported that its device
  accepts the lower fee, and only while the operator's switch is set to allow it. The switch is on by
  default: every payment pays what it paid before, 5,000 per action.
- **A payment is now built the same way as a payroll line.** The coordinator and the local bridge
  build a single payment with the same builder that builds a payroll, as a payroll of one line, so a
  payment and a payroll share one set of rules. Nothing changes in what a payment pays: the same
  recipient, amount and memo, the same network fee, and the same shielded pool for the change. The
  payee's address and the memo are no longer passed to a helper program on its command line, where
  another process on the same machine could read them.
- **The dependency supply-chain settings are now in force; until now they did nothing.**
  `pnpm-workspace.yaml` has carried `minimumReleaseAge` (refuse a package published less than 24
  hours ago), `trustPolicy: no-downgrade` (refuse a version with weaker trust evidence than an
  earlier one) and `blockExoticSubdeps` (refuse git and tarball sources below a direct dependency).
  pnpm reads them from 10.16, 10.21 and 10.26, and the workspace pinned pnpm 9.15.0, which ignores
  them without a warning. That was the hole: every dependency added or updated while they sat there
  got none of those checks. The workspace now pins pnpm 10.34.9, CI installs that version, and
  `engines` asks for pnpm 10.26 or later, so an older pnpm stops instead of skipping the checks.
  Measured on a copy of the repository: pnpm 9.15.0 accepted a TypeScript build published six hours
  earlier, and 10.34.9 refuses it. Two locked packages fail the trust check and are excluded by exact
  version, each with its reason in the file: `semver@6.3.1` (a backport, a false positive of the
  publish-date ordering) and `@trickfilm400/rollup-plugin-off-main-thread@3.0.0-pre1` (a fork that
  `workbox-build` requires, published without the provenance its previous release had).
  For contributors: Corepack switches to the pinned pnpm by itself; a pnpm older than 10.26 installed
  globally now stops with an engine error, and `pnpm add` or `pnpm update` can now be refused.
- **Security reports can also go to security@deegalabs.com.** `SECURITY.md` now lists the email
  address beside GitHub Security Advisories for reporting a vulnerability. No PGP key is published
  for it yet, so for exploit details the advisory form is still the better channel.

### Known limits

- **CI does not enforce the dependency supply-chain settings.** They act when pnpm resolves dependencies, and CI installs
  with `--frozen-lockfile`, which does not. A lockfile that already holds something they would have
  refused still installs in CI. They guard the moment a contributor changes the lockfile, not the
  lockfile itself.

## [0.20.0] 2026-11-11

> **Services deployed when this was cut (2026-11-11):** coordinator `39b5059a`, relay `68c687b62bc3d547`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.


### Changed

- Creating a vault needs the newest app; vaults that already exist keep working.

### Known limits

- **The coordinator still pays 5,000 zatoshis per action after block 3,590,000 (ZIP 2009), so vault
  transactions can be told apart until the fee release.** Building at 1,000 for vaults whose every device
  accepts it is planned for its own release.

## [0.19.0] 2026-11-10

> **Services deployed when this was cut (2026-11-10):** coordinator `670a1683`, relay `68c687b62bc3d547`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.


### Security

- **`konclave-seal` reads the spends of a transaction a device signs through the vault's own key.** Each spend is checked against that key before the device takes part, and one that is not under it refuses the whole transaction.
- **A new vault's first read key could be set by anyone who knew the vault's id, from 2026-08-30
  until 2026-11-08 00:06 UTC
  ([GHSA-42h7-6fcj-554w](https://github.com/deegalabs/konclave/security/advisories/GHSA-42h7-6fcj-554w)).**
  Before a member's device registered a vault's read key, the coordinator accepted the first one from
  any caller that knew the vault id: the relay, someone holding the invite, or a member could learn it
  during the creation. Whoever set it first could read that vault's books through the coordinator
  (balance, history, proposals with their destinations, amounts and memos, ledger, members), obtain
  the vault's viewing key, and register devices in the seats no member had registered yet; the
  members' own reads and registrations were refused. It never allowed spending: signing needs the
  members' shares. For a vault made by a current app the window was usually seconds; a vault that
  never registered a read key stayed exposed until it got one or until the fix. Since v0.18.0 a new vault stays closed
  until its members' seat certificates agree on one package and one read key (ADR-0012), and no vault
  takes a first read key any more. **How to tell:** if your vault's books open on every member's
  device, it was not affected; if not, see the advisory before funding it. We have no report that this
  was used. At the fix, none of the vaults we checked on the hosted coordinator was without a read
  key; one, belonging to a user outside the project, was not opened for the check. Vaults created
  before keep their rules.
- **The relay and the coordinator can be told how many proxies in front of them to trust
  ([GHSA-vjxm-73xh-mppm](https://github.com/deegalabs/konclave/security/advisories/GHSA-vjxm-73xh-mppm)).**
  Both counted a client by the first value of `X-Forwarded-For`, which a client writes wherever the
  header reaches the server as it was sent (behind a proxy that appends to it or passes it through,
  or with no proxy), so a client could choose the address its requests counted under and step around
  the per-address limits. `KONCLAVE_TRUSTED_PROXY_HOPS` (0 to 8, `DEPLOY.md`) now names the value to
  believe; unset, nothing changes, so a self-hosted server has to be measured and set. The hosted
  servers run with it unset: tested on 2026-11-10, their platform does not pass the client's value
  through (the coordinator's hosts were not tested before that date). It did not affect reading a
  vault or moving funds. Reported by hokvo.

### Added

- **A payroll's name has a home in the shared core (#296).** The coordinator's proposal record
  carries an optional `title`, and its one rule (`orchestrator::helper::payroll_title`: trimmed, at
  most 120 characters, no control or bidirectional characters) is applied by the coordinator. What a
  member sees is in [ui/CHANGELOG.md](ui/CHANGELOG.md) and
  [helper-server/CHANGELOG.md](helper-server/CHANGELOG.md). The desktop's local bridge names a
  payroll from its description, as before.

### Changed

- **The network fee rule has one home, and follows ZIP 2009 by the block height the device's clock allows (#847).** The fee per
  action (5,000 zatoshis, and 1,000 from mainnet block 3,590,000 under ZIP 2009, Proposed) lives in
  one table in the shared crate, beside the network-upgrade rows; the device's signing check and the
  app's fee estimate both read it. Source scans fail the build when the Rust crates or the app write
  the fee constants, a marginal fee or the switch height in the forms they know (the coordinator's
  two files are excused until it reads the table).
  The desktop app carries the same device check as the web app: see the app's changelog. The
  coordinator still builds at 5,000.
- **`extractRandomizers(pczt, groupVk)` in the SDK now takes the vault's 32-byte group key as its second argument.** A call with one argument is refused.

### Known limits

- **Until the coordinator switches, vault payments pay 5,000 zatoshis per action after block
  3,590,000 and can be told apart on the chain** from wallets that follow ZIP 2009. The plan is for
  the coordinator to build at 1,000 only for a vault whose every device accepts that rate; that is not
  built yet.
- **The desktop app has no updater (#606)**, so a desktop install that is not updated by hand keeps
  refusing 1,000-zatoshi payments, and under that plan its vault keeps paying 5,000.
- **A proposal's reservation holds its amount, not its fee.** So a proposal can fit in the free
  balance the vault shows and still not fit once the fee is added. When open proposals add up to
  more than the vault can spend, the dashboard says so.

## [0.18.0] 2026-11-08

> **Services deployed when this was cut (2026-11-08):** coordinator `a2818df5`, relay `ba546740f3d136f5`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.


### Security

- **The shared crates carry the checks of the new vault creation.** `konclave-seal` holds them
  once, and the app (through `konclave-wasm`) and the coordinator (through the orchestrator) both
  read that one definition. Nothing changes for how a vault that already exists is used.

### Changed

- Konclave now says it is built with AI assistance (Claude Code). From this change on, a commit made
  with an AI assistant carries a generic `Co-Authored-By: Claude <noreply@anthropic.com>` trailer
  and never a session link; earlier history is not rewritten. Contributions made with an AI
  assistant are welcome, and the person who sends them answers for every line (CONTRIBUTING.md).
- **A new vault has at most 16 seats, in the app's creation and in the local bridge.** The 0.17.0
  entry below says the app and the coordinator share 32. A new vault now has at most 16 (the create
  screen still offers up to 5); the coordinator keeps room for up to 32 devices only so that a vault
  an older app created keeps its devices.

## [0.17.0] 2026-11-06

> **Services deployed when this was cut (2026-11-06):** coordinator `aa778cd`, relay `f8dc88d0970337a3`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.


### Added

- **Every desktop release carries a `SHA256SUMS` file** listing the SHA-256 of each file attached to
  it, written once all three platforms have uploaded (a release where one platform failed gets none,
  rather than sums for part of its files). Check a download against the line for its file:
  `sha256sum -c SHA256SUMS --ignore-missing` on Linux, `shasum -a 256 <file>` on macOS,
  `Get-FileHash <file>` on Windows (#606).

### Changed

- **Upgrading from 0.16.0: do NOT tick 'Delete the application data'.** On Windows the v0.17.0
  installer finds 0.16.0 with "Uninstall before installing" already selected, and Next runs
  0.16.0's own uninstaller. That one shows the box and does not ask: ticked, it deletes the vaults
  stored on this computer. Leave it unticked and the upgraded app should find the same vaults: that
  is what the installer's source says, and it has not yet been seen on a Windows machine (Known
  limits). Export each vault first anyway (Settings, "Export this vault"). From v0.17.0 on the
  uninstaller asks (below).
- **Windows: the installer is the `.exe` only; the `.msi` is no longer built.** It installs for the
  current user, as the v0.16.0 `.exe` did. Installing v0.17.0 over a v0.16.0 `.msi` first runs the
  `.msi`'s own uninstaller (Windows asks for permission), which removes the program and leaves the
  vaults, then installs per user, where the same vaults should be found. That is read from the
  installer's source and not yet run on Windows (Known limits). One installer is one upgrade path to
  keep right.
- **Uninstalling on Windows asks before it deletes your vaults.** The uninstaller's "Delete the
  application data" box deletes the app's folder, and the sealed key share of every vault on this
  computer is in it; nothing said so. With the box ticked, the uninstaller now says that it deletes
  the vaults stored on this computer, that each one should be exported first (Settings, "Export this
  vault"), and asks. "No" uninstalls the app and keeps the vaults, and so does a silent uninstall.
  An uninstall run by an update never deletes them, as before.
- **New desktop icon: the app's current mark.** The 12-ray mark on a dark rounded square, as the
  web app's home-screen icon shows it, replaces the older 8-ray drawing, at every size Windows asks
  for, and on the installer and the uninstaller as well. At 16 pixels the rays are too thin to see
  (Known limits).

### Fixed

- Desktop release: the app was built without the coordinator and relay addresses, so "Konclave-hosted" never appeared when creating a vault and the app looked for its relay at its own address, where none answers. The release now builds with the production addresses (`https://helper.konclave.xyz`, `https://relay.konclave.xyz`), says so in its notes, and fails when the built app does not carry them (#664). The screen side is in [ui/CHANGELOG.md](https://github.com/deegalabs/konclave/blob/main/ui/CHANGELOG.md).
- **Windows: the desktop app could still open to a blank window after an upgrade.** A v0.15.0
  install left the web's offline copy (a service worker) in the app's WebView2 profile. After an
  upgrade that copy kept serving the old app, so the new page never ran, and the removal #834 put in
  that page never ran either: v0.17.0-rc.1, put over a restored v0.15.0 profile, still opened blank.
  Deleting only `EBWebView\Default\Service Worker` brought the window back with the vaults intact.
  The app now does that itself on Windows, once per version and before its window opens. It moves
  that one folder out of the profile and deletes it, and touches nothing else: IndexedDB, where the
  sealed shares are, and Local Storage are left as they are. If the folder is in use (another copy of
  the app open), it is left whole, the app opens anyway, and the next launch tries again. Checked on
  Windows with v0.17.0-rc.2: put over an old profile, the app opened. If you renamed `EBWebView` to
  get the window back, rename it back: the vaults stored on this computer are inside it.
- **A payment or payroll too large to be signed could be proposed and approved, and then fail at the
  send (#821).** The signing request crosses the relay as one message, capped at 128 KiB, and it grows
  with the number of actions the transaction carries (each payee, each note spent, the change, and
  padding) and with the number of devices it is sealed to. Past about six actions, estimated and not
  measured live, the relay refused the request after the quorum had approved and the transaction had
  been built and proved. Nothing moved, but the approved proposal could not complete. The shared core
  now counts a transaction's actions in both shielded pools, and asks the real sealing how many a
  vault of a given size can sign: 6 for every vault of up to 31 devices, 5 for a 32-seat vault, so
  nothing a vault of up to 31 devices could send before is refused now. The size it assumes per
  action is the largest of any PCZT in the repo, and the relay's cap is read from the same crate as
  the relay. A vault has at most 32 seats, the same number as the app, and at most 32 device records;
  device records no longer block a seat: a device registering for a seat always has room, and records
  without a seat are limited to the vault's seat count. The refusal when a proposal is created needs
  the coordinator of this release; until it is deployed, such a proposal is still accepted and fails
  at the send, as before. The repo holds no transaction above five actions, so the refusal is tested
  with a lowered cap; at send time, the request's exact size is the guard.

### Known limits

- **Export your vaults before you uninstall.** The vaults on this computer live in the app's data
  folder, and an export (Settings, "Export this vault") is the only copy of this computer's seat
  that survives the folder being deleted.
- **The question before deleting the vaults protects uninstalls from v0.17.0 on, not the upgrade
  from 0.16.0**, which runs 0.16.0's uninstaller (first entry under Changed).
- **`SHA256SUMS` shows that a download is the file the release workflow attached, not who built it.**
  The sums sit on the same release, under the same account, and the installers are still unsigned
  and carry no build attestation (#606).
- **The uninstall question is in English only**, as the rest of the Windows installer is.
- **At 16 pixels the icon's rays do not show.** The ring and the blue keyhole carry it; the rays
  reach about a fifth of their contrast at 16 px and about three quarters at 32 px.
- **The Windows changes are checked against the installer's source and compiled, not yet run on a
  Windows machine** (#212): the upgrade over a v0.16.0 `.msi`, the uninstall question, and that the
  vaults are still there afterwards.
- **A payroll is limited to a few lines (#821).** The signing request still crosses the relay as one
  message, so a transaction can carry at most 6 actions (5 in a 32-seat vault). That is a payroll of
  about 4 to 5 lines in a vault of up to 31 devices (5 when the vault pays from Ironwood notes, 4 when
  it pays from Orchard notes), about 3 to 4 in a 32-seat vault, and fewer when it pays from many small
  notes. Such a proposal is refused when it is created, with the numbers, instead of after approval,
  once the coordinator of this release is deployed. The limit stays until the signing request no longer
  travels inside one relay message.

## [0.16.0] 2026-10-30

> **Services deployed when this was cut (2026-10-30):** coordinator `e47215d`, relay `f8dc88d0970337a3`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.


### Security

These fixes reach a device when it runs this version. If the app says "New version available", press
Update once any signing in progress has finished. Your vault and your share stay on the device.

- **The seed-path signing call signed any package it was handed (#725).** The browser module has two
  calls that make a device's signature share. The one the app uses for a real payment (the randomizer
  call) already refused a signing package over any message other than the one the device had derived
  itself. The other (the seed call, used by the signing demonstration, the share-repair demonstration
  and the SDK's `participantRound2`) did not take the device's message and signed whatever message the
  package carried, so a caller of the SDK could be made to sign a package built over a different
  message than the one it believed it was signing. It concerned the SDK's call and the two demonstration
  pages, not a vault's money path in the app (a source scan, `round2-callers.test.ts`, pins that only
  the two demonstrations call the seed path). It existed since 2026-07-14. The seed call now takes the
  device's message and refuses a package over another one, the same rule as the money path; the SDK
  signature changes (a call with the old four arguments now fails).
- **One bad signature part could stop a payment from finishing (#729).** The device that puts a
  signature together counted any share from a seated sender, closed the count at the threshold and
  marked itself done before it had combined them. So one share that did not verify made the
  combination fail with nothing said, the honest share that followed was ignored, and the payment
  stayed in "signing". It also accepted a share from a seat the signing package did not name, took its
  own share from the room's copy instead of its own computation, and would read a package under its own
  tag that was not the one it had sent. It could stop a payment, not move money: the other devices
  still check the transaction they sign. Whoever could write into a vault's signing room under a seated
  member's tag could do it. A flood of the room can still stall a ceremony (#400); this fix does not touch
  that. It existed since the first browser signing ceremony, 2026-07-15. Each share is now checked on its own, for its
  signer, before it counts (`Coordinator.checkShare`), a share from a seat the package does not name is
  not counted, the assembling device uses its own computed share, and a failed combination is reported.
- **A signing request from a device other than the one assembling the signature could start a
  ceremony (#730).** A device accepted a signing request from any seated device, not only from the
  one assembling the signature, and a second request arriving while a ceremony ran could replace the
  one in hand. A request that carried a transaction also took the place of the copy the device held
  from the coordinator. This entry first said the device's own check of the content stopped any
  harm. That holds only from 2026-09-15 (#513), when the device began to refuse a transaction whose
  outputs did not match the lines the coordinator reports as approved, before any share moved; until
  early October (#610) what it read of the transaction was not bound to what the signature covers;
  those lines still come from the coordinator at signing (#567); and the /net lab screen does not
  make this check. The first problem existed since 2026-07-15. A request is now taken only from the
  device that is assembling the signature, a second request during a ceremony does not replace the
  first, and one from another device in the room is ignored. A device that holds the coordinator's
  request signs that transaction, and an incoming request has to name its sighash.
- **A signing nonce could be used for two shares (#731).** The module returned a round's nonces to the
  page as bytes (`Round1.nonces()`), and the signing calls took those bytes. Nothing in the module
  stopped a caller from making two shares from one nonce over two packages with different binding
  factors, and shares made that way can reveal the signer's secret share (RFC 9591, sections 5.2 and
  7.3). The app's
  signing machine guarded against it with a flag, so the app did not do it; an SDK caller or a
  demonstration page had no guard. It existed since 2026-07-14. The nonces now stay inside the module in a handle that the signing
  call spends when it makes a share; a second use is an error, and a package the module refuses
  leaves the handle usable. The accessor is removed: `participantRound1` returns a handle (`Round1`),
  and both round-2 calls take that handle in place of bytes. The module does not promise that no copy of the
  nonces is left in the runtime's memory from when they were made, and the device's key package still
  crosses into the module as bytes on each signing call.
- **The creation device key left the module and was stored for ever (#738).** During vault creation
  each device announces a key used to seal the round-2 packages of the key generation. The module
  returned that key's secret to the page (`DeviceKey.secretBytes()`), and the creation screen wrote it
  into every vault's sealed backup bundle, where nothing ever read it again. A holder of a backup who
  also knew its passphrase would find, besides the share, a key with no further use that could open
  the creation messages sealed to it. Vaults created since 2026-07-15 carry it. The accessor is
  removed and the key stays inside the module; a new vault's bundle no longer carries it. Backups of
  vaults created earlier still carry the field, which is ignored and not removed.
- **A device did not check its own name in the creation transcript (#739).** The code the members
  compare in vault creation covers every member's name, but a device checked only its own key and
  commitment in that transcript, not its own name. Whoever relays the creation hellos could show the
  other members a roster that names a device differently from what its owner typed, and the device
  would confirm a code over that roster. The vault's money is unaffected; the roster is. Since the
  names were bound into the code, v0.12.0. A device now refuses a transcript that gives its own seat a
  name other than the one its owner typed. `CreationSession` takes the name as a fifth constructor
  argument, and a call with four arguments now fails. The creation protocol number does not change, so
  devices on the old and the new build still create a vault together. The check runs on the devices that
  carry this build; a device on the previous build in the same creation does not make it. Not fixed here: the creator's name
  in the configuration is not checked against its seat's name, and nothing rejects two members with the
  same name.

### Added

- **The device and the browser module know the NU7 upgrade.** The device accepts transactions of
  the new branch. It stops accepting those of the old one about 27 hours after its own estimate of when the
  upgrade happens, a margin it keeps because its clock is not the chain's; counted from the real upgrade
  that is between about 15 and 39 hours, depending on how fast blocks come. A pool crossing's expiry is
  accepted only at the scale of the branch the transaction's header names. The browser module also tells
  the app the upgrade height, which the dashboard's new notice reads.
- **The coordinator knows the NU7 network upgrade (block 3,543,405, about 6 November 2026).** The epoch
  table in `konclave-seal` has its second row (consensus branch `0x77190AD9`, version 6, 25-second
  blocks, ordinary transactions expiring 120 blocks past their target). The coordinator pauses new
  payments shortly before the upgrade (about 80 minutes for an ordinary payment, about six hours for a
  payment that moves funds between pools), so that no transaction is built that the upgrade would catch
  before it is mined, and, after the upgrade, refuses to hand a device a transaction the previous engine
  built, before any signature is asked. A pool crossing's expiry (ZIP 318) is computed at the modulus
  of the upgrade its target is in (34,560 blocks before it, 103,680 from it), and the device applies the
  same rule (see the entry above).

### Changed

- **The Rust workspace moves to the stable NU7 crate line** (pczt 0.10.0, orchard 0.16.0,
  zcash_protocol 0.11.0, zcash_primitives 0.31.0, zcash_client_backend 0.25.0, zcash_client_sqlite
  0.23.0, zcash_keys 0.17.0, zcash_address 0.14.0, zip321 0.10.0, released 2026-10-21; under them
  `zcash_note_encryption` 0.5.1, `ff` 0.14 and `rand` 0.10, the signer's wallet randomness).
  A transaction signed under the previous branch cannot be mined after the upgrade, and an engine on
  the previous crates cannot build one for it. The device's own recompute of the signature hash still
  matches the signer byte for byte on the old fixtures and on a fixture rewritten to the new branch.
  **The engine moves with this release, as one set:** the Rust workspace here, and the `zcash-devtool`
  the coordinator runs, built from a recorded patch (`engine/patches`) that moves it to the same
  releases and pinned in `engine/versions.lock`. The wallet database
  migrations of `zcash_client_sqlite` 0.23 are not reversible. They run when the new `zcash-devtool`
  upgrades a wallet, which the coordinator does before the first read of each vault; the new signer
  opens a wallet without migrating it. The signer and the devtool ship as one set, and a copy of
  `/data/vaults/*/wallet` is taken first, because going back after the first read is not proven safe
  outside the wallet shape that was tried (`deploy/helper/README.md`).

### Known limits

- The module does not promise that no copy of a signing round's nonces is left in the runtime's
  memory from when they were made, and the device's key package still crosses into the module as
  bytes on each signing call.
- **The sighash of a transaction under the new branch is proved on a fixture whose branch was rewritten
  and on a real testnet transaction, not on one mined on mainnet.** The device and the signer agree on
  both, and a FROST signature over such a digest was mined on the testnet (`60fb3642…`, block 4,546,261). The first mainnet one is the
  proof that is left; it is made at the desk after the upgrade.
- **Around the upgrade, payments are paused and then built for the new branch; a coordinator that is
  not on the new engine refuses them.** This release carries the engine (see Changed) and the app's
  wording together. Before the upgrade block a member who tries to pay is told that payments are paused
  around it and that nothing was built; after it, a coordinator still on the previous engine answers
  "the coordinator has not been updated for the network upgrade yet", and nothing was signed or sent.
  Either way the member's vote on the proposal stays (until it expires, 72 hours), and each member is
  asked to sign again once the payment can be built: the refusal withdraws the signatures that were
  given.
- **This release is live before the upgrade, and the first send on the new branch happens after it.**
  The new branch has been exercised end to end only on the testnet (a transaction built by the new
  engine, signed with FROST and mined) and in tests; on mainnet the first send under it is made after
  the upgrade block.
- **The cap that would declare an earlier unmined transaction dead at the upgrade stays off.** It does
  not yet read the branch the chain reports (#638), so an earlier signed and unmined transaction is
  held until its own expiry plus ten blocks, as before.
- **A payment that moves funds between pools, built shortly before the upgrade, can keep its funds
  reserved by the network for weeks.**

## [0.15.0] 2026-10-26

> **Services deployed when this was cut (2026-10-26):** coordinator `c08c935`, relay `f8dc88d0970337a3`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.


### Security

- **The hosted send takes no practice run.** The coordinator used to accept a send request that
  asked for a practice run. It no longer does: a request that asks for one, or does not say which it
  wants, is answered 400 before anything is built or asked of a device, and only a request for the
  send itself goes on. The app's send always asks for the send itself, so a member sees no
  difference. This changes the hosted coordinator only. The hosted coordinator has run this since
  2026-10-24.
- **The coordinator reads hex in one place, and answers a request it cannot handle with an error.**
  Hex that arrives from outside is now read by one function that accepts hex digits and nothing
  else. A request the coordinator cannot handle is answered with an error and logged by file and
  line. Each device's sealed key is filed under one spelling of the device's key. A member sees no
  difference, unless a vault's device list holds a key that is not a key: a send is then refused
  with a message. The hosted coordinator has run this since 2026-10-24.

### Fixed

- **A send looked at one candidate answer per poll.** While a send waits for the devices, the
  coordinator and the operator's command line now look at more than one candidate message in a
  poll. The hosted coordinator has run this since 2026-10-24; the command line has it when next
  built.
- **A call to the relay that never answered could leave a send waiting indefinitely.** The operator's
  command line and the coordinator now give every call to the relay a time limit: 10 seconds to
  connect and 30 in all. A poll that runs past it counts as a failed poll, which ends the wait, as
  any failed poll already did. The hosted coordinator has run this since 2026-10-24; the command
  line has it when next built.

## [0.14.0] 2026-10-23

> **Services deployed when this was cut (2026-10-23):** coordinator `404a8bb`, relay `f8dc88d0970337a3`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.


### Security

- **A client could use up another client's request budget at the relay.** The relay refuses a
  sender that makes too many requests in a short window (`429`). That budget was counted under a key
  built from a string the requester supplied, and the per-address and per-sender budgets were kept
  in one table, so a supplied string could name someone else's budget. A request that named another
  address, or another member's tag, was counted against that other budget, and once it was used up
  the other party's own requests were refused for as long as this went on. Anyone who knew an
  address could do it to that address, and anyone who had a room's id could do it to a member's tag
  there. It affected whether requests were answered, not what the relay carries. The code keyed the
  per-sender budget this way from 2026-07-15 and the per-address one from 2026-08-22, the earliest
  dates it could have been exposed. We have no report that it was used; we did not check. What a
  member can notice: nothing, unless a ceremony stalled with no message to explain it. Every budget
  is now scoped to the address the relay attributes to the request, and a poll whose tag is longer
  than a post's limit is refused. The hosted relay has run this since 2026-10-19. The coordinator
  never had a per-sender budget, so the mechanism above did not exist there; it now counts under the
  same typed address, which the hosted coordinator has done since 2026-10-22.
- The relay had no limit on how many bytes it held, so one sender could fill its memory. The relay
  kept at most 512 messages per room and 512 rooms, with messages up to 128 KiB, and counted nothing
  in bytes. At those bounds that is 32 GiB. A single address at the per-address request limit could
  post about 37 MiB every ten seconds, so it could reach a few GiB in minutes (this is arithmetic
  from the limits, not a run against the hosted relay). When a process runs out of memory it is
  killed and restarted, and every room is lost, so a ceremony in progress would stop. Separately, a
  poll of a room full of large messages built its whole answer while holding the relay's one lock,
  so every other request waited behind it (measured at 2.1 seconds in a test build, not measured in
  a release build). It affected whether the relay answered, not what it carries: nothing in this
  gave access to the messages. The code had no byte bound from 2026-07-15, the day the relay was
  added, which is the earliest it could have been exposed. We have no report that it was used; we
  did not check. What a member can notice: nothing, unless a ceremony stopped with no message to
  explain it. The relay now holds at most 4 MiB per room and 256 MiB in all, drops the oldest
  messages first, and builds a poll's answer outside the lock. The hosted relay has run this since
  2026-10-19 22:48 BRT (2026-10-20 01:48 UTC).

### Changed

- **Groundwork for the next network upgrade (NU7): one table, one margin, and almost nothing different
  for you until the upgrade's height is known.** The device (the browser signer) and the coordinator each
  decided when an earlier transaction could no longer be mined from its expiry alone, each with its
  own copy of a ten-block margin, and the device picked the network upgrade it was in from its clock.
  Neither knew that a transaction signed for one upgrade cannot be mined once the next one is active,
  so across an upgrade a payment would have been held until its expiry (days or weeks for a
  cross-pool one) and the device would have warned "this pays twice" about a transaction the network
  already refuses. Both now read the same rules from `konclave-seal::epochs`: the table of upgrades,
  the margin (one copy), the height estimate and the header acceptance. A source scan fails the build
  if a second copy appears. The table has one row today (NU6.3), and the window of heights, the lapse
  times and the verdict on a sent payment are the numbers they were (pinned by tests written against
  the old code). The new rules act on an upgrade only once a row for NU7 is added, which is done when
  its activation height is decided. Three things are different today, and are named so that "nothing
  changed" is not read as more than it is: a device record with no expiry (none can be written, a
  header with no expiry is refused) used to count as dead at once and now never stops counting; the
  coordinator already refuses to sign a transaction its engine built on any branch but NU6.3 (it
  could not happen, and says "the coordinator has not been updated for the network upgrade"); and a
  header whose expiry is below the NU6.3 activation block, with the clock in the first days after
  it, is now refused as being for another upgrade (not reachable now). The device's record of what
  it signed keeps the consensus branch it read from the transaction; an older entry without one reads
  as NU6.3 (true of every one, an older bundle cannot sign a later upgrade), while the coordinator's
  record of a send with no branch is treated as UNKNOWN and is never ended by an upgrade.
  Confirmed by the maintainer: `K` (24 blocks: the 600 s ceremony ceiling plus 600 s to build and prove and
  600 s to be mined, at 75 s a block) and `K_c` (288 blocks, about six hours, for cross-pool
  payments). The wasm export `approvalLapsesAt` is gone: the time on the confirm now comes with the
  decision, from the same rule.
- **The commit list in the release notes reads `hash [scope] description`.** One line per commit,
  the short hash first and linked to the commit, then the scope in brackets and the summary as written,
  with the issue number when the summary ends with one. It used to put the scope in bold and the hash at the end.
  The grouping by type (Security, Added, Fixed, and so on) is unchanged (`cliff.toml`).

### Fixed

- **A refusal from the relay is shown in words.** When the relay refused a request the coordinator
  makes (it was full, it was limiting this server, the message was too large), the operator read
  "failed to parse relay: post resp: missing field `seq`". It now reads the relay's reason in a
  sentence after that prefix. The hosted coordinator has run this since 2026-10-22.

### Known limits

- **This change alone does not deliver the cap on a transaction's life.** It stays off until the
  engine move (the next commit) adds the `konclave-signer next-upgrade` command: the coordinator
  turns the cap on only when its table and the engine agree on the next upgrade's height, and the
  engine that runs today reports none (the boot log says so). Until then a cross-pool payment signed
  for NU6.3 and caught by the upgrade is held until its own expiry, as before. Turning it on also
  needs the PR that adds the NU7 row to make the verdict depend on the branch the chain reports, not
  only on the two copies of our own constant (#638).
- **For about a day after the upgrade the device and the coordinator disagree.** The device judges by
  its own clock with a margin that is about a day wide at that distance from its anchor, so it keeps
  asking "this could pay twice" while the coordinator, which sees the chain, already says the payment
  needs a new signature. The release that re-anchors the clock after the upgrade shortens this.
- **The local bridge sends without the upgrade rules.** The desktop's local bridge (`orchestrate_send`)
  builds a payment with no build hold, no check of the branch the engine built, and no record of the
  attempt, so the protections above cover the hosted coordinator only. It is a path an operator drives
  at a terminal, and it is on the list for the change that adds NU7's row (#638).
- **The rules are inert until NU7's row exists.** The wallet reports the tip it
  knows and not the height it scanned, so a transaction is called dead because of an upgrade only
  100 blocks after the margin. A cross-pool payment caught by the upgrade keeps its funds reserved
  in the wallet until its own expiry, which can be weeks away; the build hold exists to keep new
  ones out of that window.
- **The address the relay and the coordinator count a request under is only as good as the
  forwarding header they are given.** Both take it from the first hop of `X-Forwarded-For`. Where the
  platform in front of one of them keeps a value the client sent, a client can still choose which
  address its requests count under, and the fix under Security reaches no further than that. Tracked
  in #400.

## [0.13.2] 2026-10-17

> **Services deployed when this was cut (2026-10-17):** coordinator `4223028`, relay `42da05bf003afc41`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.

### Fixed

- **A signer took a spend that still carried a dummy spending key as its own.** A coordinator that
  wanted to could have asked a device to sign a transaction whose padding spend still carried
  `dummy_sk`, and both of our signers (the device's, in the browser, and the native one) would have
  counted that spend among the ones the vault signs. The effect was extra actions, a higher fee
  allowed for them, and a ceremony that fails when the signatures are applied, so nothing was sent;
  no key was exposed. The PCZT specification says a signer must refuse such a transaction, and both
  now do, with the same words, because the rule for which spends a vault signs lives once
  (`konclave-seal`). The coordinators we run do not build one (the builder clears the key before
  anyone signs); we have no report that it happened, and we did not check. The number of actions a
  builder may add to a payment is still not bounded on the device (Known limits).

- **A vault whose registration could not be written to disk was served anyway, and was no longer
  found after the next restart.** The coordinator answered with the address and served the vault from
  memory when its record could not be written (a full or read-only volume). It now refuses the
  registration with a 503 and serves nothing, and accepts a new registration of the same vault once
  the volume is healthy, with a new address, because the first one was never given out (the app has
  no retry button for it yet). A registration record that cannot be read is no longer written over
  with a new identity. Since 2026-07-31. We did not check whether it happened. The details are in
  [helper-server/CHANGELOG.md](helper-server/CHANGELOG.md).

- **A deposit shows on Add funds on the first read after it is mined, without the dashboard having
  run** (#637). The coordinator's history read now syncs the vault's wallet under the same 15 second
  window as the balance read, so a deposit can still take up to one window after its block. What it
  still does not do, and what it costs, is in [helper-server/CHANGELOG.md](helper-server/CHANGELOG.md).

### Known limits

- **The number of actions a builder may add to a payment is not bounded on the device.** Each extra
  action raises the fee by 5000 zatoshis, paid to the network from the vault's change; a real bound
  needs the device to know which notes a payment should spend.

## [0.13.1] 2026-10-15

> **Services deployed when this was cut (2026-10-15):** coordinator `4223028`, relay `42da05bf003afc41`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.

The notice for this release: https://forum.zcashcommunity.com/t/konclave-a-group-vault-on-zcash-frost/57218/23

### Changed

- **A vault's registration now records the creation protocol the app says it used, and when.** It is
  what the app declares, not proof of what it did, and a vault registered before this has no record.

## [0.13.0] 2026-10-15

> **Services deployed when this was cut (2026-10-15):** coordinator `4223028`, relay `42da05bf003afc41`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.

The notice for this release: https://forum.zcashcommunity.com/t/konclave-a-group-vault-on-zcash-frost/57218/23

### Security

- **The browser signer checks more of a transaction before it signs.** In earlier versions a device
  checked what a transaction pays (since 0.10.0) and not much else about it. A coordinator could build the
  approved payment with an expiry far in the future and keep the signed transaction to broadcast
  later; could set a fee above the network rule, within the ceiling the device allowed; and could ask
  the devices that approved a payment to sign a second, different transaction for it, so that both
  could go out. A device now refuses a transaction that expires outside the window its own clock
  allows, that is built for another network or transaction version, or whose fee is not exactly the
  network rule (ZIP 317). On this device, it refuses to sign a second transaction for the same
  approval without the explicit confirmation of the member who signs. We have no report that any of this
  was used; we did not check. What a member can notice: a device may refuse to sign with one of a
  few new messages, each saying what to check.

### Changed

- **A desktop release's notes now list its commits.** Under the changelog's own words, the notes on a
  GitHub release list the commits since the previous release, grouped by type (security, added,
  fixed, and so on, merges left out), each linked to the commit. The list comes from git-cliff, pinned to 2.14.2 in the
  release workflow and installed from crates.io with its lockfile.

### Known limits

- **The `/net` lab screen does not have the signer's newer checks**, and still signs with no content
  gate of its own (it has no approved payment to compare with).
- **The approved lines a device compares with still come from the coordinator at signing** (#567).

## [0.12.0] 2026-10-12

> **Services deployed when this was cut (2026-10-12):** coordinator `21db4dd`, relay `42da05bf003afc41`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.


### Security

- **The browser signer's vault-creation core is new.** Creating a vault now runs in `konclave-wasm`
  with a step every member confirms before anything secret is exchanged; the app's entry in
  [ui/CHANGELOG.md](ui/CHANGELOG.md) describes what members see. Vaults that already exist are
  unchanged.

## [0.11.0] 2026-10-12

> **Services deployed when this was cut (2026-10-12):** coordinator `21db4dd`, relay `42da05bf003afc41`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.


### Known limits

- **The command line (`konclave net-send`, `konclave send`) and the local desktop bridge do not use the
  hosted coordinator's record of a send.** They run on the operator's own machine, not on the
  coordinator. The coordinator's own behaviour is in [helper-server/CHANGELOG.md](helper-server/CHANGELOG.md).

## [0.10.0] 2026-10-04

> **Services deployed when this was cut (2026-10-04):** coordinator `b62a7f0`, relay `03bb736890c63e86`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.


### Security

- **Defects in the coordinator's write checks were fixed.** They were three: the relay address a
  send request could name (#270), two requests for one vault running at once (#576), and approvals
  counted as text, not as members (#575, narrowed, still open). These are the changes shipped in
  v0.10.0 on 2026-10-04, and the coordinator's own changelog says what each was and since when. The
  disclosure has the full account:
  https://forum.zcashcommunity.com/t/konclave-a-group-vault-on-zcash-frost/57218/21. What a member
  can notice is in [helper-server/CHANGELOG.md](helper-server/CHANGELOG.md). The command-line
  `konclave net-send` now requires an https `--relay-base` and a plain `--room` name. The desktop
  app is otherwise unchanged: it does not use the coordinator.

- **A device checks the payment it signs against the transaction itself, and bounds the fee.** The
  browser signer now reads each payment, its address label, its memo and the fee from the parts of
  the transaction its signature covers, refuses what disagrees with the approved payment, and
  refuses a fee above the ZIP 317 fee for the transaction's actions. The app's changelog lists the
  further changes on the same signing path. For anyone building on the SDK: `readPayment` returns
  that reading, and `describeOutputs` now carries the same checks and a `memo` field, and throws
  whenever `readPayment` refuses.

## [0.9.0] 2026-10-03

> **Services deployed when this was cut (2026-10-03):** coordinator `80e3a18`, relay `03bb736890c63e86`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.


### Changed

- **The engine is built on the published Zcash libraries, not a pinned snapshot.** The signing
  bridge and the coordinator's wallet code now use pczt 0.9.3, zcash_client_backend 0.24.0,
  zcash_primitives 0.30.1 and orchard 0.15.5, straight from crates.io, with no git pins left in the
  lockfile. Until now `main` described a July snapshot of those libraries, while the coordinator ran
  the released ones from 2026-08-24 and, since its deploy steps copied July builds back on
  2026-09-21, the July snapshot again (#120, #522). The coordinator's `zcash-sign` also moves from
  the July build (frost-tools #587) to the Ironwood one (#593); the coordinator only calls it when a
  vault registers. Nothing changes for a vault until the coordinator is redeployed from this.
- **Moving to a newer engine no longer takes every balance offline.** Before it reads a vault's
  balance, the coordinator migrates the vault's wallet database to the schema its engine expects,
  once per read, and logs a migration that fails instead of hiding it. In August a newer engine met
  databases written by an older one, and every balance failed until the engine was rolled back.

### Fixed

- **A vault created between 2026-08-24 and 2026-09-21 would stop syncing at its next
  transaction.** Those wallets were created by the released engine, and since 2026-09-21 the
  coordinator has run the July one again (#522). The July engine records every new transaction with
  an upsert that the newer database schema no longer accepts, so the first deposit or send would
  have left that vault's balance failing to load. Found by reading the code and comparing the
  engine builds, not observed: the coordinator's logs since 2026-09-29 show no failed balance read.
  Fixed for production when the coordinator is redeployed from this.

### Known limits

- **The wallet migration is one-way.** Once the coordinator has migrated a vault's wallet, an older
  engine cannot sync it. Going back needs the backup taken before the deploy
  (`deploy/helper/README.md`), or a rebuild from the vault's birthday with its balance offline until
  the rescan ends.
- **The local bridge does not migrate.** `konclave serve` reads its wallet without running the
  migration, so a wallet created by an older engine fails there until it is migrated by hand
  (`zcash-devtool wallet -w <dir> upgrade`). The desktop app does not use that path.

## [0.8.0] 2026-09-30

> **Services deployed when this was cut (2026-09-30):** coordinator `80e3a18`, relay `03bb736890c63e86`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.


### Fixed

- **The backup checker reported every backup's quorum as missing, and the last member's backup as
  damaged.** `scripts/open-export.mjs` opens a backup without Konclave and says whether it holds
  what a rebuild needs. It looked for the vault's quorum in a field that holds the vault's policy,
  not its numbers, so every backup read "the quorum it belongs to: NO", and the check that the
  share agrees with the rest of the file never ran. It also counted seats from 0, so the backup of
  whoever held the last seat was reported INCONSISTENT. The backups were complete; the checker was
  wrong about them. It now reads the quorum from the share, where a backup keeps it, checks the
  share's member count against the member list, and counts seats from 1.

## [0.7.0] 2026-09-29

> **Services deployed when this was cut (2026-09-29):** coordinator `80e3a18`, relay `03bb736890c63e86`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.


### Security

- **The signer refuses a package that signs anything but the payment the device worked out.**
  The second step of a signature used to sign whatever package it was given. The check that the
  package was the right one lived beside it, in the app, and compared the wrong thing (the app's
  changelog has the account). The message the device derived is now an argument of the function
  that signs, which refuses a package made over any other. For anyone building on the SDK:
  `participantRound2WithRandomizer` takes a fifth argument, the sighash your device computed,
  and a call without it is refused.

- **A member's name is tied to their seat in one place now.** The check that a signed action comes
  from the seat whose name it carries existed only in the coordinator's rename, in a copy of its
  own, so the vote and the proposal never asked it. It is part of the shared rule now, and every
  action that records a name goes through it. What that closed, and for whom, is in
  [helper-server/CHANGELOG.md](helper-server/CHANGELOG.md). The desktop app's own local service is
  unchanged: it serves the one device it runs on and takes no signed actions.

## [0.6.0] 2026-09-22

> **Services deployed when this was cut (2026-09-22):** coordinator `33968c4`, relay `03bb736890c63e86`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.


### Changed

- **The app is now allowed to reach the coordinator and relay at `konclave.xyz` addresses**, as well
  as the ones it already used. Nothing moves yet - this only makes the move possible without a break
  in the middle. A device keeps calling whatever address the copy of the app it is running was built
  with, and an installed app can keep its copy for hours, so both addresses have to work at once or
  the switch would cut off everyone who had not reloaded, with no error they could see.

## [0.5.0] 2026-09-21

> **Services deployed when this was cut (2026-09-21):** coordinator `9487cdc`, relay `03bb736890c63e86`.
> The web app is this release's own commit. The two services are deployed by hand and may be
> older than it - recording what they were ANSWERING is the point, not what they should have been.


### Security

- **On a transaction that spent from both shielded pools, a device signed half of it and said
  nothing.** A vault that still held funds in the older pool while receiving into the newer one
  could produce a payment that draws on both. The part of the app that decides which parts of such a
  payment need this device's signature answered that question on its own instead of asking the one
  place that knows, and its answer was to take the older pool and ignore the rest. The parts it
  ignored were never signed and no warning was raised; the payment then failed later, with a message
  about the wrong thing. This defect could not change what the payment paid: a transaction with a
  part left unsigned is not valid, so it could only fail, and the cost was a payment that failed for
  a reason nobody could see.

  There is now one answer to that question and every part of the app asks it. A payment drawing on
  both pools is refused before anything is signed, with the same wording everywhere, and the reason
  reaches the member instead of being swallowed. Vaults holding funds in a single pool, which is
  every vault in use today, are unaffected.

- **Anyone who could write to a vault's signing room could make a payment fail.** The second round
  of a signature is opened by one member handing the others a package to sign. Each device checked
  that the package was for the transaction it had approved, and that its own seat was listed - but
  never checked WHO sent it. The round is readable by design, so a single message assembled from
  what is already in it was enough: every device would sign that package, spend the one-time value
  it may only use once, and have nothing left when the real member's package arrived. The payment
  then failed and could not be retried in that attempt.

  For the payment itself, the outcome seen was that it did not go out. What the sender did obtain
  was the finished signature for the approved payment, without the deliberate confirm the send is
  built on.

  A device now refuses a package from a member that does not hold the seat that opens the round. A
  sender it has not placed YET is held rather than refused, because a device learns its peers'
  seats from their own announcements and one can legitimately arrive after the package; refusing
  those would have traded this hole for payments that silently stop. Nothing needs to be migrated
  and no vault is stranded. (#519)

- **Someone who took an empty seat could stall a payment.** In a vault that signs with fewer members
  than it has, a seat whose device was offline could be claimed by an outsider, who then sent a
  contribution nobody's share had made. The signature failed to verify and the payment did not go
  out; it had to be tried again, and succeeded once the real member was present. Such a contribution
  cannot change the transaction: one that no share made only makes the signature fail to verify.

  Devices now record which seats proved they hold their share, and the member that assembles the
  round waits until the whole batch of contributions has arrived before choosing whose to use, so a
  seat nobody vouched for is not picked while a real one is still on its way. A vault whose members
  all run an older version, where nothing can prove itself, still signs exactly as before. (#399)

- **A device signed whatever transaction it was handed, as long as its owner had some payment armed.**
  The check that was supposed to ask "is this the payment the group approved?" was wired to answer
  yes, always - the code said so in a comment - and the only other check compared a proposal's
  *name*, not what the transaction pays. So a helper that had been taken over could put a different
  destination inside the same proposal, and every device would have contributed its share to it. The
  one thing standing in the way was a member reading the address in the preview and noticing.

  Each device now decodes what the transaction actually pays and refuses unless it matches the
  approved payment exactly - the destination, the amount, and every beneficiary of a payroll. It
  compares the raw receiver the money is really bound to, not the address label shown beside it,
  because the label is written by the same party the check exists to distrust. A device that cannot
  read the transaction, or cannot tell what was approved, refuses instead of signing.

  Open for as long as the browser signer has existed. No evidence it was used; the exposure needed a
  compromised helper, and the vaults in use are the maintainer's and two others. (#281)

- **Creating a proposal and firing a send were unauthenticated.** A vault id was enough to fill a
  vault's desk with proposals its members then had to read and refuse, and to trigger the broadcast
  of a payment that had already reached quorum - the funds go where the members decided either way,
  but the deliberate human confirm the money gate is built on could be fired from outside the room.
  Both are signed writes now, by the same Ed25519 key derived from the seat's FROST share that the
  vote and the rename already used: the send bound to the proposal id, the proposal bound to the
  proposer's name, which was a free string until now. Per vault, turning on at the first device that
  unlocks, so existing vaults keep working. (#288)

- **A refused vote said there was a conflicting vote, and there was not.** Every failure to record a
  vote was reported as "the proposal already changed state, or there is a conflicting vote", so a
  device that could not prove it holds its seat - locked, or never registered a write key - sent its
  owner looking for a conflict that did not exist. Found live, on a real vault, mid-approval. The
  message now says what actually happened and what to do about it. (#288)

- **A vote could not be signed on a screen that had not loaded the WASM, and said nothing.**
  `signGovernanceWrite` calls into WASM; the vote path called it without ensuring the module was
  loaded. On a proposal screen nothing else had loaded it, so the call threw, a catch written to
  keep signing from ever blocking a vote swallowed it, the vote went out unsigned, and the helper
  refused with "this vault requires a signed vote". A member who had just typed their passphrase
  was told the server needed a signature their own browser had failed to make. Found on a live
  vault. (#288, #483)

- **The ceremony drawer called the other signers "member 1", "member 2".** It read the roster from
  the helper alone, so a read that failed - a 401 before the vault is unlocked, an offline moment -
  replaced everyone's name with a seat number, while the device held the names all along. Identity
  here IS the name, so a screen asking you to approve a payment had removed the only thing saying
  who is in the room.

### Added

- **The relay now says which sources it is running.** Like the coordinator, it had no way to tell
  whether the service answering was built from the code the repository holds. It cannot report a
  revision the way the coordinator does, because of how it is built, so it reports a fingerprint of
  its own sources instead, which answers the more useful question directly: is this the same code.
  Anyone can check by building it and comparing. This detects a stale deployment; it is not proof
  of anything to someone who could replace the service.

- **The coordinator now says which build is answering.** Until now there was no way to tell whether
  the service running in production was the one the source said it should be, except by trusting
  that whoever last deployed it followed every step. That has been wrong before, for a week, with
  nobody able to see it. Its status endpoint now reports the exact revision it was built from and
  when, and says so out loud when it was built from a working copy that had uncommitted changes,
  because a build made from a modified tree cannot be reproduced from the revision it names.

- **A device can now recognise its own vault's change, which is what the money gate needs to work
  at all.** Every real payment sends the leftover back to the vault on an internal address, and a
  signing device cannot work out what that address is - it is minted from a random key the tool
  throws away, so it is not derivable from anything the device holds. Without being told, a device
  reads the change of every honest payment as money going to a stranger. The helper publishes it,
  the device records it **once**, and the export carries it so a restored device does not have to
  ask again. Recording it once is the point: whoever tells you is trusted at that moment only, and a
  later answer - from a helper that has since been taken over - is refused rather than believed.
  (#281)

- **Proof that a governance write is authenticated, on mainnet.** A 2-of-3 vault where the
  proposal, the approval and the send were each signed by a key derived from the seat's FROST
  share. The chain cannot show that, and the entry says so: what attests it is the same helper
  refusing the identical request made without a signature. 17 verifiable txids now
  ([docs/PROOF.md](docs/PROOF.md)). (#288)

### Fixed

- **Importing a vault left the seat unable to sign or read it.** The import asked for the vault's
  passphrase, decrypted the backup with it and saved the vault - then behaved as though it had never
  been given. Until the member typed the same passphrase a second time, that seat could not
  contribute a signature and every private read of the vault was refused, while the vault itself
  looked present and fine in the list. Importing now leaves the vault open, which is what handing
  over the passphrase was for.

- **Creating a passkey asked for two prompts, and failed on the second.** Turning the shortcut on
  ran two device ceremonies back to back, because the key material was only read from the second.
  Browsers have returned it from the first since early 2026, so the common case now needs one
  prompt and the fragile second ceremony does not happen at all. When a device still needs it, it
  runs as before.

- **"That was not finished" stood for every refusal, including ones the member could act on.** The
  most useful is a passkey for this vault ALREADY on the device: nothing in Konclave can clear it,
  so the message now says to remove it in the device's own passkey settings. A device that refuses
  the request outright is reported as the permanent case instead of inviting another attempt.

- **Creating a passkey could wait forever, and never said why.** On Android the button sat on
  "Waiting for this device..." with no error and no passkey, however many times it was tried.
  Turning the shortcut on runs two device prompts back to back; when the second one never answered -
  which is what happens if the first is still closing - the app waited for a reply that was not
  coming. Nothing was stored and the passphrase was untouched, but the screen gave no way to tell
  that from a vault that had broken. It now stops waiting, and says which of four things happened:
  this device cannot offer the shortcut at all (permanent, so it no longer invites another attempt),
  it did not answer, it was cancelled, or it could not be set up. Unlocking with a passkey could
  wait the same way and now also stops. Reported from a real vault on 2026-09-20.

- **Three controls in the English app were written in Portuguese.** In Settings: "Create a passkey",
  "Remove passkey", and the row that now reads "passphrase or passkey".

- **A proposal that failed for any reason blamed the address.** Whatever actually went wrong, the
  screen said the destination was not recognized and told the member to check it. A device that
  could not prove it holds its seat, a vault that could not afford the amount, a coordinator that
  was restarting: all of them read as a bad address, next to a draft showing the recipient's saved
  name and the address resolved correctly. On a money screen a wrong reason is worse than none,
  because it sends someone to fix what is not broken and hides what is. Found by a member on a real
  vault, and it is the same fault that was fixed for approvals earlier this month, left standing in
  the other place it lives. The screen now says what the coordinator actually refused, and the
  reasons that used to look identical have their own sentences: an address on the wrong network, an
  address that cannot hold this kind of shielded money, and an amount that cannot be sent in one
  payment are three different problems with three different answers.

- **The relay could not be deployed at all, and had not been able to since 7 September.** Nothing
  about the running service was wrong, and nothing said anything was: the recipe for building a new
  one had been broken for ten days, and the only way to discover that was to attempt a deployment.
  Nobody had needed one. It would have surfaced the next time someone was shipping an urgent fix,
  which is the worst moment to learn it. The recipe is corrected and verified by building and
  running the result, not by reading it.

- **The payment screen announced one network fee and refused you with another.** It printed
  "Estimated fee 0.0001 ZEC" beside the amount, and then blocked the proposal using a figure half
  again as large. A vault holding exactly the announced fee was told it could not afford a payment
  that the arithmetic on the same screen said it could, so the reasonable conclusion was that the
  block was broken rather than the sentence. The fee shown is now the fee applied, from one place,
  and the copy can no longer carry a number of its own.

- **A payment that could never be signed was still put to a vote.** When the amount needed funds
  from both of the vault's internal pools, the transaction was built, the proposal was created, the
  quorum read it and approved it, and only then did the signing step refuse it, with a message
  about something else. Everyone's attention had already been spent, and the proposal could not be
  retried: it failed the same way every time.

  The question is now asked while the proposal is being composed, which is the moment it can still
  be answered cheaply, and the answer says what to do: send it as two payments, or consolidate the
  vault first. Nothing about signing changed, and vaults holding their funds in a single pool are
  unaffected.

- **The vault offered more than it could send in one payment.** The balance a member proposes
  against is the sum of two internal pools the funds can sit in, and a single payment draws on one
  of them. So an amount larger than the bigger pool but no larger than the total was accepted,
  collected approvals from the quorum, and then failed at the moment of signing, with a message
  about something else. The money was always there; it just was not reachable in one go.

  Such an amount is now refused while it is being typed, and the message says what to do about it:
  send it as two payments, or consolidate the vault first. Vaults holding their funds in a single
  pool, which is every vault in use today, see no change.

- **Every page load printed a deprecation warning to the console.** The cryptography module was
  started with a call shape its own loader marks as obsolete, so it warned on each load, in
  everyone's browser, sitting next to the diagnostics that actually mean something. Nothing
  misbehaved; the noise is the defect, because a console that always has a warning in it is a
  console nobody reads.

- **Every visit re-checked files that can never change.** The app's code and its WASM are served
  under names that already contain a hash of their contents, so a changed file gets a new name and
  the old one is never right to reuse. The browser was told to ask the server about them anyway, on
  every load. They are now marked as permanent, so a return visit uses what it already has.

- **A vault that already existed kept its blank address, even after 0.4.0 fixed the cause.** That
  release made the create screen record the vault's address; it did nothing for the vaults already
  on a device, because `saveVault` runs only at creation and nothing ever revisits a record. So
  every vault made before it went on reporting the address missing however many times its member
  re-exported. It is backfilled now from the helper, which is the only other place it exists, the
  first time any screen loads the vault. (#501)

- **The relay room a pinned ceremony lands in had no test.** Change that derivation's input by one
  byte and every device computes a different room, so the members simply never meet. It is covered
  by golden vectors now, taken from the code before the escaping change that prompted them, so they
  pin the behaviour across it.

- **The backup checker did not mention the one thing that lets a restore READ the vault.** It
  reported the share, the address, the viewing key and the scan floor, and said nothing about the
  per-vault read secret - so a backup that restores a device able to sign but not to see anything
  passed as complete. It is reported now, along with the quorum and the seat, and two consistency
  checks that catch a file whose share disagrees with its own metadata rather than one that is
  merely missing a field. (#484)

- **The quorum and signing panels broke their own sentences across four lines.** They reused the
  class name of the Dashboard's readiness card, a flex column, so every bold run became a flex item
  and "Quorum reached. The proposal is ready." rendered with the full stop stranded on a line of its
  own. Measured rather than guessed: the container computed to `display:flex`, the bold to
  `display:block`. Four occurrences across two screens.

## [0.4.0] 2026-09-07

### Security

- **The hosted helper read request bodies with no ceiling.** One POST could make it buffer without
  limit, on the service every vault's balance, proposal and send goes through, and which already had
  an outage from a related cause on 2026-08-27. Open since the helper existed; filed as #269 on
  2026-08-23. The relay has capped since #390.
  **The 0.3.0 notes said both servers had a bounded body read. That was true of the relay only.**
  The ceiling now lives in one crate, `konclave-http`, that both servers read, and a test refuses a
  body read that has none. The worker pool deliberately stays per-server: the two sizings look like
  one duplicated rule and are not, and sharing them would have shrunk the helper's pool. (#269)

- **The backup handed to you when a vault is created did not carry the viewing key.** It is the copy
  most members keep, and it restored the seat and not the vault: real spend authority over money the
  rebuilt device could not detect. `exportVault` has taken the viewing key and the scan floor since
  #447 and #480, and the create screen was the one caller passing neither, so
  **the 0.3.0 notes saying the export carried both were true of the Settings export alone.**
  It now fetches them the same way Settings does, and when it cannot - registration and the read key
  land asynchronously, so this copy can be written before there is a key to fetch - the screen
  **says the backup is incomplete** and sends you to Settings, instead of handing over a file that
  looks whole. A test refuses any `exportVault` call that omits them. (#447, #480)

- **A vault created on the web recorded a blank address, permanently.** `saveVault` was called with
  `address: ''`, literally, for both create and join, and nothing ever filled it in, so every backup
  reported the address missing. The device cannot re-derive it - `zcash-sign` mints it from a random
  `sk` it discards - so the record had no second source but the helper, which had already handed the
  address back at registration and was being ignored.

### Fixed

- **The recovery script printed a Node stack trace instead of an answer.** A missing file, a
  directory, an unreadable file or a truncated download all reached the reader as
  `Error: ENOENT ... at readFileSync`. That tool runs when the laptop is dead or the browser will
  not start, so a stack trace at that moment says the last resort is broken too. Every failure is a
  sentence now, and the exit code separates "could not start" (2) from "did not open" (1).

- **The recovery script could not open a v1 backup at all.** v1 keeps `salt`/`iv`/`cipher` under
  `vault` and encrypts only the share, so the script threw on hex it never found, before reaching
  the notice that would have explained the format. It reads both now, and tells a v1 holder the part
  that matters: their metadata was never encrypted, and anyone with the file can read the vault
  name, the members and the address without the passphrase. Legacy vaults still exist, so this was
  refusing exactly the backups most likely to be old. (#484)

## [0.3.0] 2026-09-07

### Security

- **The viewing key was served in plaintext to the browser.** It decrypts every payslip a vault has
  ever sent. TLS covered the wire, but any browser extension with host permissions, and any
  TLS-terminating proxy, could read it at the endpoint. The helper now seals that response to the
  vault's registered devices and refuses to serve it unsealed. The plaintext path stays open only
  for vaults with no registered device, so nobody is locked out of a key they already hold.
  (#476, #481)
- **Governance writes were unauthenticated.** A vote or a rename from anyone who could reach the
  helper was accepted. A write is now signed by an Ed25519 key derived from the seat's FROST share,
  and refused otherwise. Per vault, turning on at the first device that unlocks, so existing vaults
  keep working. (#288, #448, #450, #452, #453, #454, #455)
- **PBKDF2 ran at 210,000 iterations with SHA-256**, the count OWASP gives for SHA-512. Raised to
  600,000. Vaults and backups already sealed keep opening at their own count, which travels with the
  ciphertext; changing your passphrase re-seals at the new one. (#479)
- **A share export restored the seat but not the vault.** It omitted the viewing key, so a member
  rebuilding from their own backup held spend authority over money they could not detect. It now
  carries the viewing key and the wallet birthday, without which a rebuilt wallet scans from the
  current height and finds nothing. (#447, #480)
- **The passphrase could not be rotated.** The one credential with no way to change it, and the one
  whose compromise costs most. Local and per device. (#470, #471)

### Added

- **Open an export without Konclave.** `scripts/open-export.mjs` uses Node's own crypto, no packages
  and no network, and reports whether a backup is complete instead of printing its contents. The
  same procedure is in the app under Documentation > Recovery. (#484, #485)
- **A passkey can open the books.** Face ID, Windows Hello or Touch ID in place of the passphrase
  for reading a vault, enrolled per device from Settings. Sending money still requires the
  passphrase. The feature had shipped unreachable: nothing enrolled a passkey, so the unlock button
  could never render. (#468)
- **Unlock happens where you are.** A reload used to send you back to the vault list to pick the
  vault you were already inside. (#467)

### Changed

- Settings rebuilt: named sections, dialogs instead of forms that expand inline, long explanations
  behind a `?`. Theme and language moved to the app shell. (#473, #475, #487)
- The documentation menu on a phone is one scrolling row instead of five wrapped ones, about 60px
  instead of 500. (#488)

### Fixed

- **The helper served no private reads for part of 2026-09-06.** The CORS preflight did not name
  `X-Konclave-Read`, so browsers refused to send it and every balance, proposal and member list
  failed. The fix had reached the deployed binary in #403 and never the source, so rebuilding from
  `main` reintroduced it. (#466)
- Text and control edges did not meet WCAG AA in either theme. Muted text ran 4.07:1 to 4.43:1,
  passphrase placeholders 3.36:1, and no control had a perceptible edge at 1.31:1. The ratios are
  computed by a test from the tokens now. (#494)
- The wallet birthday and the change receiver are recorded at boot, and those migrations run before
  the registry is read, so the process serves the corrected values instead of healing on the next
  restart. (#445, #478, #482)
- The WASM module is loaded in one place. Five screens had their own initialiser, and the export was
  the sixth path that needed one and had none. (#483)
- Liveness is polled once by the shell instead of twice, and pauses with the tab. Six requests in 26
  seconds became three. (#477)

### Known limits

- The member list and the remaining private reads still reach the browser in plaintext. Sealing
  covers the viewing key only. ([#476](https://github.com/deegalabs/konclave/issues/476))
- `/api/vault` sits outside the read gate: a leaked vault id reveals the vault's address and quorum.
  The books stay closed ([#388](https://github.com/deegalabs/konclave/issues/388)).
- **A vault created before #388 cannot fetch its own viewing key**, so the export fix above does
  not reach it: the helper refuses that read outright for a vault with no read key, and the export
  falls back to whatever the device already had, which is nothing. Those exports still restore the
  seat and not the vault. It lands per vault, when the vault is protected
  ([#406](https://github.com/deegalabs/konclave/issues/406)).
- **Passkey enrolment says nothing when the authenticator has no PRF.** Every failure in that path
  is silent on purpose, because a shortcut that fails must cost nothing, and the price of that is a
  member whose authenticator lacks the extension watching the option quietly not work. Measured
  working on Windows 11 25H2 (build 26200.8457) and on Android through the installed PWA. Windows
  Hello did not support the extension as of Microsoft's own answer in April 2024; the build where
  that changed is NOT established (a vendor blog names the February 2026 cumulative update, whose
  own release notes mention neither WebAuthn nor Windows Hello), so no version boundary is claimed.
- The desktop build has never been validated on real per-platform hardware.
- The `/net` ceremony driver never received the replay mitigation
  ([#363](https://github.com/deegalabs/konclave/issues/363)).

---

## [0.2.0] 2026-08-02

### Added

- The desktop line: a Tauri shell over the orchestrator, with Windows, macOS and Linux installers.
  The web app stays the primary delivery (ADR-0005); desktop is the optional native shell.

### Known limits

- No live per-platform hardware validation.

## [0.1.0] 2026-08-02

### Added

- Browser-native FROST treasury on Zcash mainnet. Real DKG across devices over a blind relay,
  signing in WASM on the device, and a hosted helper that builds and broadcasts without ever seeing
  a share. Verifiable txids in [docs/PROOF.md](docs/PROOF.md).
