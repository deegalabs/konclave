# Proof - Konclave's mainnet transactions are real

This document lets a judge independently confirm, from public block explorers,
that the Zcash mainnet transactions Konclave claims are genuine. It also states
plainly what on-chain data can and cannot prove, so nothing here is overclaimed.

## What the proof shows

Konclave claims 26 real Zcash **mainnet** transactions, one for each row of the table below.
The table is the record. Every other count in this repository is a description of it.

Each row below is a **first for Konclave**: the first time Konclave proved one capability on the
live network. The NU8 row is the one exception: it is the first payment after NU8 that this table
lists, not the first one made, and the row says so. None of the rows claims to be the first on Zcash.
It is not a log of every send. The vaults have made more transactions than this, and the ones
that only repeat a capability already listed are deliberately left out - a row here is meant to
be a claim you can check, not evidence of volume.

| Role | Transaction ID | Block |
|---|---|---|
| Application-driven 2-of-3 quorum payment (FROST-signed, broadcast through the app) | `43433a109d3f2a078c0a9269ccb156392ade7a1f7ac1532981611eda1e59a572` | mined |
| Gate-1 CLI-driven vertical-slice payment | `f63ee64d7bc086a8286631d03936ec2ca2ca57f4e4c63712fc95c1f02c522360` | 3,396,616 |
| 2-of-3 FROST payment from a freshly created and funded vault (reproduced end to end) | `6c898239e05fdd1ccce5d650fa25eeabb10d1645a3fdbc36ab5fd3ac8d4fd35f` | 3,413,636 |
| Private multi-output payroll (3 outputs, one encrypted memo each), 2-of-3 FROST | `b1e24c07fcd629e6e6ea6809ffeb5d2e311054781740c6a5db73dabc94d0e1b4` | 3,413,648 |
| 2-of-3 FROST send from a **real DKG-generated vault** (key never reconstituted) | `aab00f903b65e32d1adac317820a85fc97d15c2dcd788b3657ce36773e230ff3` | 3,413,792 |
| Post-Ironwood (NU6.3) **V6** tx: 2-of-3 FROST **Orchard→Ironwood migration** (seeds the Ironwood pool) | `54266f478505160adfb039c7c76f5615f1536a34059ab30e9f24781ec2e5c494` | 3,428,205 |
| Konclave's first **Ironwood-pool spend** on mainnet: 2-of-3 FROST spend **from** the Ironwood pool (V6/NU6.3) | `36c60f1e3f602c2ac13c9f5b0687f248522499fc5a8b69311605336457226c95` | 3,428,246 |
| Konclave's first **browser-signed** mainnet broadcast: browser-DKG 2-of-2 vault, each **tab** signing **in the browser** with only its own share over the blind relay (Architecture B), Ironwood pool. *Two tabs on one machine*; the cross-device milestone was closed later (`aec83baf…`, below). | `3022420a8bcf17ffd5511163c18ee9b5996a3ba44747e4eff6794bdd3f04ccee` | 3,429,922 |
| Browser-signed send under the **everyone-signs / last-signer-sends** model: 2-of-2 browser-DKG vault, each device signing its own share, the device that closed the quorum broadcasting | `64f94d290f409f0e80b7985213bf0089a82b5c8de13e587d096ad57be7ae7f32` | 3,460,108 |
| **3-of-4** browser-DKG vault, browser-signed, operated by someone other than the maintainer - the largest quorum proven | `b496fc3ce0b728f840b5346127a7757c670b4e38f55f0f7198b4a2e43a902898` | 3,460,538 |
| **Private payroll on the web path, post-Ironwood**: 2 beneficiaries in ONE V6 transaction, browser-DKG 2-of-2 vault, approved once and signed by both devices under the everyone-signs / last-signer-sends model | `7c4c1dd5d8522dc14a77b4a37ebb0846d5a3b7ed0c507c9cede2de09480490ea` | 3,461,704 |
| **Across separate physical machines, over the internet**: 2-of-2 browser-DKG vault, proposed and approved by Michael, co-signed by Daniel on a different computer in a different place, each browser holding only its own share. This closes the cross-device milestone the README carried as open | `aec83baf22ee9eaab1281d43a7efb4abed619154980a935bf37ddc00171a938a` | 3,460,285 |
| **Signed from a phone**, via the installed PWA: 2-of-2 browser-DKG vault, everyone-signs / last-signer-sends, the closing signature made on an **Android phone in a mobile browser**, its share sealed on that phone. The chain cannot prove the device (for the same reason it cannot prove a signature was a threshold one), so this rests on the operator and the ceremony trail, not the block. | `2d861b8f6fe6e1959b15364f484a532aad6cd4d30066850360a72206ece5d06b` | 3,463,297 |
| **Survived a live bogus-response injection** (#394): an outsider holding only the public vault id posted a structurally-valid but cryptographically-bogus `net-sign-response` into a running 2-of-2 ceremony; the helper skipped it and collected the real signatures. The chain shows a normal send, not the attack - the injection is attested by the captured room trace (`docs/proof/2026-08-28-injection-resilience.md`), not the block. | `ef80a1812275eccb58a032cdeeb1769e4890949257578c45e78348bcc07040c6` | 3,463,857 |
| **The relay blind to the payment** (#63): a 2-of-2 browser-DKG vault send with the SignRequest sealed to the devices' share-derived keys and the ceremony carrying no cleartext PCZT, so a relay operator sees only ciphertext. The chain shows a normal send; the relay's blindness is attested by the captured room trace - a sealed request that fit the relay cap and an `sreq` with no PCZT (`docs/proof/2026-08-29-relay-blind.md`), not the block. | `047fe6cafe792f72c38eb6cd379e7c43be9c79cf20801288cab342580e896db3` | 3,464,505 |
| **Opaque from the outside, with a live payment inside** (#476): a 2-of-3 vault proposed, approved, signed and sent while an observer holding only the vault id polled the helper throughout. Every private read answered `401` and `/api/vault` returned a byte-identical 253-byte response before, during and after - a vault mid-payment was indistinguishable from an idle one. The chain shows only a **V6** (Ironwood) transaction with nothing transparent; the observation is attested by the probe, not the block. **This row cited "the probe log" for three weeks while no such log was in the repository** - it rested on the operator's word while appearing to rest on evidence. The gate itself is now checkable by anyone, against their own vault, with `scripts/probe-opacity.mjs` (`docs/proof/2026-09-21-id-buys-metadata.md`). What that script cannot repeat is the *mid-payment* half recorded here, which still rests on the run described above. | `3fa08dceaa1d0a8f553ee68f6ddcf879b90f3cc7a19c370ace023ef5b2ecf81e` | 3,473,869 |
| **Every governance write authenticated** (#288): a 2-of-3 vault where the proposal, the approval and the send were each signed by an Ed25519 key derived from the seat's FROST share, and refused without one. The chain shows an ordinary shielded V6 transaction and cannot show this: what attests it is the same helper answering `401 this vault requires a signed proposal` and `401 ... signed send` to the identical request made without a signature, verified on staging and again in production the same day. | `47e4e5dddedf08f6e92e25a69c17f7198a652e25e458107ffce2313a347ef291` | 3,475,607 |
| **A 2-of-3 vault signed with one seat deliberately absent, after the seat-poisoning fix landed** (#399/#515): made on the deployed web app at 12:19 UTC on 2026-09-15, three hours after the fix merged. That is the shape the fix is about: a vault that signs with fewer members than it has, where a seat nobody vouched for could previously be chosen for the threshold set and produce an aggregate no share had made. **What attests each half is different, and the difference is the point.** The chain shows a shielded V6 transaction and can show neither. The 2-of-3 shape IS publicly checkable, from the coordinator's open vault endpoint, which reports the threshold and the member count without any credential. That a seat was left absent is attested by the operator who ran it and by nothing else; an earlier version of this row asserted it with no attestation at all, which is why the distinction is now written down. | `7d6b3dec5a39ebca1c8228304d5c347ab36b7f4283910b7acccd333aed7fc346` | 3,484,231 |
| **The device recognised the vault's own change before signing** (#281): a 2-of-2 vault sending 0.0001 ZEC, built so the transaction carries change. The chain cannot show the check: what attests it is that the change output goes to the vault's own internal receiver, which differs from its receive address, and the device recognised it as its own rather than refusing a legitimate payment. That send was signed before devices read the payment from the transaction itself and checked it against the approved one (#610), and an approval is not yet tied to the exact content of the proposal (#567). | `075ecfe9f8664634ee906ac1cd1949edf60f77b81dc51afebf1203ddd662f685` | 3,484,695 |
| **First transaction on the released engine in production** (#608, #120): a private payroll of one line, one V6 transaction, made by an operator who describes the vault as a 2-of-3 vault created in the web app (not checked against the chain, which cannot show it), approved and signed on the production app and broadcast by the production coordinator right after the 2026-10-04 release went live. The chain shows an ordinary shielded V6 transaction and cannot show which engine built it: that the production coordinator ran the released engine at that moment is attested by the deploy record in `engine/versions.lock` (sha256 checked on the deploy host, sizes checked in the container, and the commit the coordinator reports), not by the block. | `1c53fe50c3179754b622b3a96efb43bd3ab0073b38c32bbccbec6d752c361ff4` | 3,506,220 |
| **First production send on the redeployed coordinator** (commit `404a8bb`, deployed for the 0.14.0 release): a vault its operator describes as 2-of-2, signed on two devices in the 0.13.2 web app about three hours after the new coordinator went live. The chain shows an ordinary shielded V6 transaction with nothing transparent and cannot show which coordinator built it, nor the 2-of-2 shape. That rests on the commit the coordinator reports, the build recorded in `engine/versions.lock` and the operator, not on the block. | `ac696b9f5e261cf7c38e017a5651a57705360d0756e803b8199cc81f1ad75c58` | 3,527,232 |
| **A send on the coordinator built at `c08c935`** (the 0.15.0 coordinator, deployed 2026-10-24 17:49 in Brasilia): a vault its operator describes as 2-of-2, signed on two devices in the web app about 45 minutes after that coordinator went live. The chain shows an ordinary shielded V6 transaction with nothing transparent and cannot show which coordinator built it. That rests on the commit the coordinator reports and on the operator, not on the block. | `8d198b019078abce564dfdfa3cb8588089a413733b41e549b8222599bc810c8e` | 3,529,405 |
| **First send in production after NU7 that we recorded** (NU7 activated at block 3,543,405; this one is 16 blocks later): a shielded payment from a vault its operator describes as 2-of-2, approved and signed on two devices in the production web app v0.16.0 and built by the production coordinator at commit `aa778cd`. What the chain shows was read from it, not assumed: a v6 transaction under consensus branch `0x77190ad9`, through lightwalletd (zec.rocks, `GetTransaction`) and `zcash-devtool inspect` (V6 / Nu7), with a fee of 0.00015 ZEC on the explorer. The chain cannot show the 2-of-2 shape, the two devices, nor which build made it: that rests on the commit the coordinator reports, the version the web app shows and the operator, not on the block. It is the first such send we recorded, not one checked to be the first Konclave payment after NU7 across every vault. | `b232f20c07e917c2c1fee67a31c5c06d72e30719b05cce6fe4ee0889f7ea341c` | 3,543,421 |
| **A private payroll of two lines on the coordinator code released as v0.17.0, on staging**: two payroll lines, both to the same address, in one v6 transaction, from a staging vault its operator describes as 2-of-2, built by the staging coordinator at commit `17bef799` (the coordinator code released as v0.17.0), with a fee of 0.00015 ZEC. Staging is a separate deployment that runs on mainnet, so this is a real mainnet transaction, but the production coordinator did not make it. The chain shows a shielded v6 transaction and cannot show that it pays two lines, the 2-of-2 shape, nor which coordinator built it: that rests on the commit the staging coordinator reports and on the operator, not on the block. | `3d60747c059dc966e86be3c1f71fd5e43304d920d5a8b1b7473cfdee4426167d` | 3,544,485 |
| **First production payment at the lower ZIP 2009 fee**: 1,000 zatoshis per logical action instead of 5,000, read from the chain as a v6 transaction with two Ironwood actions and nothing transparent, paying 0.00002 ZEC (ZIP 317: 1,000 times the larger of 2 grace actions and 2 logical actions), mined 637 blocks after block 3,590,000, the height from which ZIP 2009 says wallets should switch. A shielded payment from a vault its operator describes as 2-of-2, approved and signed on two devices in the production web app v0.21.0 and built by the production coordinator at commit `e5e581ee`, about 45 minutes after the operator set that coordinator to use each vault's own fee permission instead of 5,000 for every vault. The chain shows the fee and the two actions and cannot show the 2-of-2 shape, the two devices, which coordinator built it, nor when its fee setting changed: that rests on the commit the coordinator reports, the version the web app shows and the operator, not on the block. | `7ac245adabb92482300e0322488dd864230e143297380e8bbb387bdfd5b5c7a9` | 3,590,637 |
| **A production payment after the NU8 upgrade** (NU8 activated at block 3,685,000; this one is 2,557 blocks later): a shielded payment from a vault its operator describes as 2-of-3, signed, by the operator's account, in the browser by two members, and built by the production coordinator at commit `2b2082c1` (the v0.27.2 code). What the chain shows was read from it, not assumed: a v6 transaction under the NU8 consensus branch `0x42e13092` (the raw header, and `zcash-devtool inspect`: V6 / Nu8), with two Ironwood actions, nothing transparent and a fee of 0.00002 ZEC. The chain cannot show the 2-of-3 shape, the two signatures from the browser, nor which coordinator built it: that rests on the commit the coordinator reports and on the operator, not on the block. This is not the first production payment after NU8: by the operator's account, at least one other was mined earlier the same day (`92be74ee80bfc1fc70e54b89827ad8327098f00a1866aed59d5007e6b82717d9`, block 3,686,170), and it has no row here. | `30ca322cde7db015a0cc9ffd751b5019a57b132e8efe569780d7deac544b61bf` | 3,687,557 |

The verifier queries independent public explorers and confirms each transaction
exists and is mined on mainnet, reporting the block height, confirmations, and
whatever shielded/output metadata the explorer exposes.

## How to run

Requires Node 18 or newer (uses the built-in `fetch`, no dependencies, no
`npm install`).

```
node scripts/verify-proof.mjs
```

The script exits `0` only if every transaction is confirmed found and mined. It
exits `1` when at least one was not found or not mined, which is a statement about
the chain. It exits `2`, with an INCONCLUSIVE verdict, when an explorer could not be
reached, so a connectivity problem is never mistaken for a proof failure. It exits
`3` when it cannot read the table in this document.

## Explorer links

Verify by hand as well as by script. Every transaction in the table opens at any of
these addresses, with its id in place of `<txid>`:

- zcashexplorer: `https://mainnet.zcashexplorer.app/transactions/<txid>`
- Blockchair: `https://blockchair.com/zcash/transaction/<txid>`
- ZecBlock: `https://zecblock.com/tx/<txid>`

This section used to list the links one by one. It stopped at eight while the table grew to
nineteen, and one of the eight carried the short id of a different transaction. A pattern
cannot fall behind the table, so the pattern replaces the list. The `/proof` screen of the app
links every row, and a test holds that screen to this table.

The script uses Blockchair's API as its primary source
(`https://api.blockchair.com/zcash/dashboards/transaction/<txid>`) and
zcashexplorer.app and ZecBlock (`https://api.zecblock.com/v1/transactions/<txid>`)
as fallbacks, so a single explorer being down does not block verification.

## What on-chain verification CAN prove

- **Existence.** The transaction is a real object recorded on the Zcash mainnet
  chain, retrievable by any independent explorer.
- **Mined.** It is included in a block at a known height, with confirmations
  accumulating on top of it. It is not a local mock or a dry-run.
- **Shielded / indistinguishable.** Being a shielded transaction (Orchard for the
  first five rows, the Ironwood pool from the sixth on), it reveals nothing on-chain
  about amounts, senders, or recipients. That absence of
  detail is the privacy guarantee working as intended, not missing data.

## What on-chain verification CANNOT prove alone

On-chain data does **not**, by itself, prove that the payment was authorized by a
**threshold (FROST)** signature rather than by an ordinary single signer. Nor does it
prove *where* the signers were: the cross-machine ceremony above is attested by the two
operators and by the ceremony trail, not by the chain, for the same structural reason.

The reason is structural, not a gap in the tooling. FROST produces a single
aggregated signature that is valid under the group's public key. For Orchard
(rerandomized FROST / redpallas), that aggregated signature is
**cryptographically indistinguishable** from a signature produced by one person
holding one key. The chain sees one valid Orchard signature either way. Orchard and
Ironwood use the same spend-authorization signature, so the same holds for every row.
This indistinguishability is itself a privacy property: an observer cannot tell that
funds are under shared custody, how many participants exist, or what the threshold
is.

Because of that, the threshold nature is attested by artifacts **off-chain**, and so is
the way each vault's key was made:

- six of them came from vaults split by a **trusted dealer**, stated plainly: the
  application-driven payment, the Gate-1 slice, the fresh-vault payment, the payroll with
  three outputs, and both sends of the Ironwood cycle (`43433a10…`, `f63ee64d…`,
  `6c898239…`, `b1e24c07…`, `54266f47…`, `36c60f1e…`). In those vaults the whole key
  existed on one machine at creation and was split afterwards;
- the others came from vaults created by **Distributed Key Generation**, where the key was
  never whole on any machine. One is the dedicated DKG-vault send `aab00f90…`, whose 2-of-3
  group key was produced by a live DKG ceremony among three participants with the
  command-line tools, then funded and spent by a FROST ceremony. The rest are the sends from
  `3022420a…` onward, from vaults created in the browser. Twelve of those rows (`ef80a181…`,
  `3fa08dce…`, `47e4e5dd…`, `7d6b3dec…`, `075ecfe9…`, `1c53fe50…`, `ac696b9f…`, `8d198b01…`,
  `b232f20c…`, `3d60747c…`, `7ac245ad…`, `30ca322c…`) do not name the key origin in the
  table: they were made through the web app, which creates a vault by DKG and in no other
  way;
- the signature was assembled by a FROST ceremony among members of the vault (the first seven
  through `frostd` on one machine, the rest over the blind relay, which since #63 carries the
  signing request sealed once every seat has registered its device key). Through the web app a
  payment is signed only once its proposal reached its quorum, and the signers need not be the
  members who approved it;
- the build and ceremony paths are covered by the repository's test suite.

One honest note on the evidence, stated plainly. The first **seven** mainnet sends were
signed on a **single machine**: the participants' shares were co-located as separate
processes at signing time. The ceremony was real; its distribution across independent
devices was not part of those broadcasts. The **eighth** send (`3022420a…`) was signed in
the browser over a blind relay (the `/net` page), each tab contributing only its own share,
and then broadcast. It was still one machine: two tabs, as its row says. An earlier version
of this note called them two independent devices, which the row never claimed. A ceremony
across **separate physical machines** came later, with `aec83baf…` (two people in two
places) and `2d861b8f…` (the closing signature made on a phone), and where the signers were
rests on the operators and the ceremony trail, not on the chain. The honest remaining edge
is that the live browser-signed broadcast is proven **single-spend**; multi-spend over the
live relay is still test-only.

The honest claim is therefore layered: the **chain** proves these are real, mined,
shielded mainnet transactions; the **build and ceremony** establish that they were
produced by FROST quorums of 2-of-2, 2-of-3 and 3-of-4, that six of them came from vaults
a trusted dealer split, and that the others came from vaults whose key was generated by
DKG and never existed whole. This document does not ask a judge to take the threshold
nature on faith from the chain, because the chain cannot show it, by design.
