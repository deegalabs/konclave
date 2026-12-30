# Changelog: the app

Written for the person who has to live with it: a treasurer holding real ZEC, not a reader of commit
messages. If an entry does not answer "what is different for me now", it does not belong here.

## What this file covers, and what it does not

This is the app itself: screens, the ceremony, the money gate, everything a member touches. It is
**not** a product; it is what two products ship.

- **The web** publishes it on every merge to `main`. There is no waiting and no version to install.
- **The desktop** bundles the same app inside a native shell and publishes on a tag.

So an entry here reaches the web immediately and the desktop at its next release. Recording it once,
where the change lives, beats writing it in two files and letting them drift, which is the failure
this repo keeps meeting in other forms.

The desktop shell (`src-tauri/`) and the shared Rust crates stay in the root
[CHANGELOG.md](https://github.com/deegalabs/konclave/blob/main/CHANGELOG.md), and `scripts/release.mjs --notes` assembles a desktop release body
from both.

## Which build is live

The web has no version to check, because it changes whenever `main` does. The app frame (the rail on a
computer, the More menu on a phone) and the landing name the exact commit instead, which is the honest answer to "do I have the fix?". Compare it with `main`.

## Categories

Same meanings as the root [CHANGELOG.md](https://github.com/deegalabs/konclave/blob/main/CHANGELOG.md): `Security` always says what was exposed
and for how long; `Fixed` only if a member could have hit it; `Known limits` survives the release
rather than being a draft note. Anything a member cannot notice does not go in at all.

## Where the earlier entries are

This file starts on 2026-09-20. App changes before that date are in the root
[CHANGELOG.md](https://github.com/deegalabs/konclave/blob/main/CHANGELOG.md), which is where everything lived. They were not moved: rewriting
history to tidy it is how context gets lost.

---

## [Unreleased]

## [0.28.1] 2026-12-28

### Fixed

- **The vault history no longer calls a transaction "received" when the app cannot tell.** On **Add
  funds**, every transaction the vault had no record of sending read "received", and for a moment
  after the screen opened all of them did. A payment that reached the network without being recorded
  could therefore look like money coming in. Such a transaction now reads "in or out", with a line
  above the list that says what that means. The app cannot yet prove that a transaction is a
  deposit, so deposits read "in or out" too. The message shown when the app loses contact during a
  send now says not to send again yet, that a new transaction may be that payment even if it does
  not read as sent, and that finding none does not prove it stayed.
- **The home page names the 0.28.0 desktop release.** It named 0.27.3, the release before it; the README and the guide name 0.28.0 too. Its download buttons stay inactive until each platform is validated (#212).

## [0.28.0] 2026-12-28

### Security

- **A send whose answer does not arrive is reported more carefully.**
- **The session is more careful with a vault's material.** The full account is published with the disclosure of this fix.
- **The signing panel checks its owner's approval once more before a signature leaves the device.** The full account is published with the disclosure of this fix.

### Added

- **Receive says where you can send from (#310).** Under the address it now says what to do when the money comes from an exchange: send it to your own shielded wallet first, then from there to the vault, so the exchange never learns the vault's address. It links to a new docs page, "Where to send from", which lists the wallets that send to the vault today (Zodl, Zingo and Zkool) and says when the list was checked. The list in the issue was from August: Ywallet was never updated for the current network and Nighthawk no longer sends ZEC, and the page says so. The first-day guide no longer says any Zcash wallet works, nor that a deposit first shows as "pending": the coordinator's wallet sees a deposit only once it is in a block.
- **Receive says how far money coming in has got, above the QR.** Under the header it now says one of: nothing has arrived yet; money is confirming, with how many of the 10 confirmations a deposit needs it has, when that count is the reason for the wait; or everything that has arrived is confirmed. Receive now reads the vault's balance for this, every 12 seconds, alongside the history and the chain tip, and counts confirmations with the Dashboard's arithmetic. It does not say a deposit is on its way: the coordinator's wallet sees a deposit only once it is in a block, and a transaction with no block is almost always the vault's own payment (telling them apart is #125). A screen reader hears the state when it changes, not every new block. It gives no time estimate (#310).
- The in-app docs have a page, in English and Portuguese, that says what you can check about Konclave today (the mainnet transactions, the web app the site serves, the tools it builds on, what a device checks before it signs), what is still open, and what we do not claim. The trust and first-day pages link to it.

### Changed

- **Settings and the guide now say "Vault fingerprint" in full.** The Settings row and the guide said
  "Fingerprint" ("Impressão" in Portuguese). They now say **Vault fingerprint** ("Impressão do
  cofre"). The viewing code is a different code (#1286).
- **Settings names the governance mode for what it does (#1286).** The mode where any member can
  change names and beneficiaries was "No quorum", which reads as if funds could move without the
  quorum. It is now "Any member edits". Moving funds needs the quorum in both modes, as before.
- **The in-app guide says what reconciling does with a payment whose send is on record.** The
  lifecycle page now names the one exception to "every transition is guarded" (a payment found mined
  that read ready, superseded or expired is recorded as sent), and the reconciliation entry says
  that on the local bridge (`konclave serve`) such a payment is held rather than invalidated, and recorded as sent once the wallet shows it mined.
- **The proof page lists a production payment made after the NU8 upgrade** (block 3,687,557, a v6
  transaction under the NU8 consensus branch), with what the chain shows and what rests on the
  coordinator's report and the operator.
- **The viewing-code card on Add funds now says the vault's quorum.** It shows the quorum after the
  code and says that this code does not cover it (#1282).

### Fixed

- **The payment field and the payroll line name why an address cannot be paid, before you press Propose.**
  The app decided what an address was by its first characters, so it called a newer unified address
  (`zu1`, `tu1`) unrecognized, let a TEX address through to be refused by the coordinator after the
  click, and called a testnet address or one with no Orchard receiver "not an address". It now asks
  the same verdict the coordinator and the device use, and says which case it is: a TEX address, an
  address of another network, an address with no Orchard receiver, a transparent address (refused on
  the web), a Sapling address or a Sprout address. A valid address the vault cannot pay is never
  called invalid. While the app is still loading the check, the field says so and Propose waits
  (#1187, #1189, #1292).
- **A payment the local bridge (`konclave serve`) sent no longer looks unsent on the Proposal screen when its record could not be saved.** The screen kept such a payment on ready, without its txid, and ignored an answer with a txid and no proposal. Right after the send it now shows the payment as sent, with its txid, and warns that its record is missing; once the proposal is read again it shows "May be on the network" until the network is checked.
- **A payroll draft cleared after its proposal no longer comes back.** Where the draft is kept in this browser's storage (an open vault, or any vault on the local bridge `konclave serve`), a save of the draft still waiting when the draft was cleared could write it back; a save queued before a clear in the same tab now writes nothing.
- **An expired address gets its own message.** When the coordinator or the local bridge (`konclave serve`) refuses a payment
  because the address you are paying has expired, or expires before the payment could be confirmed,
  the screen now says so and asks you to get a current address from the recipient, in English and in
  Portuguese. A payroll names the line, by the number you see on screen and by the payee's name when
  the line has one. Before, the form and the signing panel showed the coordinator's own sentence, in
  English whatever the app's language (#1053).
- **The home page names the 0.27.3 desktop release.** It named 0.26.0 after later versions were published; it now names 0.27.3, and so do the README and the guide. Its download buttons stay inactive until each platform is validated (#212).
- **New payroll shows the name it saves, and says when it is too long as you type.** The summary card showed "Payroll · {period}" while the save also added the description, so the card a member checked before sending did not show the name the co-signers and the ledger got. One function now builds the name for both. A name over 120 characters, or with a character the coordinator refuses, is said under the card and closes Send as it is typed, instead of after Send is pressed (#1212).
- **New payroll's summary card reads whole sentences.** With an empty draft it read "0 in a single transaction, approved once", and its approval line ended at "Sending already counts as dan's". It now reads "0 payments in one transaction, approved once" (and "1 payment" for one line), and "Proposing already counts as dan's approval", the wording of the payment screen, in English and Portuguese (#1213).
- **New payroll says when it could not read the previous payrolls.** When the read of the vault's history failed, the list of previous payrolls was simply not shown, so a vault with past payrolls looked like one with none; and an answer from the server that the app could not read left the whole screen loading for good. The screen now says "The previous payrolls could not be read" with a Try again, and the rest of it loads and works (#1215).
- **The screen reads a proposal's deadline as the coordinator does.**
  A proposal stays open through the second its deadline names, and Send goes away the second after,
  on the list, the desk and the proposal's own screen alike.
- **The Receive history no longer says the block explorer shows the amounts.** For a shielded payment, which is how a vault pays by default, the explorer shows that the transaction exists and which block it is in, not the amounts, as the guide already said. A member who followed the note found no amount and could think the payment went wrong. The note now says what the explorer shows (#1303).
- **Receive shows the vault's history when the app runs against a local Konclave server too.** The history was drawn only for a vault on the browser path, although the app already read it on both, so a vault served by a local server showed no history at all. It now shows the same list, with the same links to the block explorer (#310).
- **Removing a vault from this device is no longer undone by work still in progress for it.** A change still queued for that vault, in this tab or in another tab of the same browser, a read of its balance or proposals still on its way, a passkey being set up for it, or the people from a backup of that vault being imported at that moment could write part of what the device kept for that vault back after the removal. Each of these now checks for a removal at the moment it writes, and what a removal stops is not saved. Opening or importing a vault, adding or removing a person, setting up a passkey and marking the activity as seen say that a vault was removed and can be tried again; the other stopped writes are not kept. In another tab, a removal of any vault can stop such a change, because the tabs are not told which vault was removed. Across tabs this is best effort, because a browser does not order storage between tabs. Anything written in that window is cleared the next time the app opens.
- **The Roadmap page follows the NU8 network upgrade.** Its network-upgrade track named NU7, which NU8 replaced on 17 December; it now says how payments paused around NU8 and resumed with 0.27.2, what a member on an older app does, and what the local bridge (`konclave serve`) still lacks (#1052), and its issue states are read again from GitHub.
- **The Roadmap page in the docs is brought up to 0.27.0.** It was last re-read on 20 November; it now says what 0.27.0 changed for the fee estimate (#918) and for a seat that did not register after an import (#588), and its issue states are read again from GitHub.
- **Unlocking seals the copy set aside even when the value in place cannot be written.** On a protected vault, when the browser's storage refused the write that seals a saved list (a full quota, for example), the copy of that list set aside was not sealed either and stayed in the clear. Each of the two is now sealed on its own.
- **A protected vault's saved lists are no longer left unencrypted when they look almost sealed.** A saved value that carried other fields beside the sealed ones, or a malformed one, was taken as already encrypted: it stayed readable on this device and Settings did not say so. It is now encrypted like any other value in the clear. A copy kept aside from a backup is kept as it is only when it opens with the backup's key, and is encrypted otherwise.
- **On the local bridge (`konclave serve`), a payment whose send may be on the network stays held past its deadline.**
  It keeps reserving its funds, and is shown as held rather than expired, until the network is
  checked. The hosted coordinator does not hold a payment this way.
  A check that closed a send but could not read the payment back now says to reload, instead of
  showing nothing.
  The send confirmation now closes if Send stops being available while it is open, and does not
  reopen by itself. With the hosted coordinator too, an approval that is past its deadline shows as
  expired with no Approve or Refuse.
- **On the local bridge (`konclave serve`), a payment whose send is on record is shown as "May be on the network", not as ready to sign and send.**
  The Dashboard, the proposals list, the proposal screen and the "since you last looked" list now agree:
  no "Sign and send" for it, a "Check the network" button instead, and its own group in the list. Send
  returns only after the record is settled, with its preview and confirmation. Local bridge only: with
  the hosted coordinator nothing changes.
- **After "Check the network" closes a send that never reached the network, a payment that is past its deadline says so.**
  The note names the deadline and does not offer Send.

## [0.27.3] 2026-12-23

### Changed

- **Creating new vaults is closed.** Funds in this kind of vault will likely be frozen when Zcash
  deploys its interim post-quantum protocol, or in an emergency freeze
  ([pqzcash#49](https://github.com/zcash/pqzcash/issues/49#issuecomment-7879162707)), so the app no
  longer starts or joins one: the vault list, an invite link, the standalone `/net` page and the
  desktop's own creation screen say so, with the reason, and the functions that start a vault refuse
  too. Vaults that already exist keep working: opening, paying, signing, moving the funds out,
  exporting, restoring a backup, and finishing the registration of a vault whose keys already exist.
  A vault marked Open is the exception: this version of the app cannot sign a payment from it.
  This closes the app's screens only. The coordinator has not changed, so an older copy of the app
  can still create a vault. The messages and the help that used to advise making a new vault now say
  what to do instead.
- **Every mainnet vault says it is for test amounts only.** One of the authors of the Zcash protocol
  specification strongly recommends against any further deployment of this kind of vault: funds
  still in one when Zcash deploys its interim post-quantum protocol, or when the Ironwood pool is
  frozen in an emergency, will likely be frozen
  ([pqzcash#49](https://github.com/zcash/pqzcash/issues/49#issuecomment-7879162707)). The Dashboard
  and the Receive page of a mainnet vault now carry a notice that cannot be closed, which also says
  how to keep funds: move them out now with a normal payment to an ordinary single-signature
  shielded wallet. It links to the reason in the help, and another Konclave vault does not help. A
  vault marked Open gets different words, because this version of the app cannot sign a payment from
  it. They ask its members not to add funds and to write to security@deegalabs.com if it holds any.
  On the web, when this device has no record of the vault or cannot read it, the notice says only the
  limit. The refusal to sign, the message for a vault that stays open and the help say the same. The
  warning on an open vault, and the help on open vaults, incomplete backups and members who leave,
  no longer tell you to make a new vault and move the funds to it.
- **The notice carries the Zcash Foundation's request to move the funds out.** On 23 December 2026
  the Foundation wrote that it "recommends against building anything new for Zcash on FROST, and asks
  anyone who holds ZEC in a FROST multisig to move it out now"
  ([its post](https://forum.zcashcommunity.com/t/frost-on-zcash-stop-new-deployments-and-move-funds-out-of-frost-multisigs/60479)).
  FROST is the signing method Konclave vaults use, so the notice on a Private mainnet vault now opens
  with that request and asks for everything to be moved out, and the help quotes the post. This
  release can still pay out of a Private vault, and so can the one before it: there is no need to wait
  for an update.

## [0.27.2] 2026-12-16

### Changed

- **The pause message around a network upgrade says when the pause ends and what to do then.** It
  said payments were paused "around the upgrade block" and that you would be asked to sign again once
  the coordinator was updated. Now it says payments are paused until just before the upgrade block,
  and that you send the payment again from the proposal when the pause ends; the message for a
  coordinator not yet updated ends the same way, once the coordinator is updated. Nothing asks you
  by itself: the proposal keeps its votes until it expires (72 hours), and the refusal withdrew the
  signatures given, so sending it again takes a quorum of members signing again; the last signature
  sends it.

### Fixed

- **This device signs payments made for NU8.** The app's signing module of v0.27.1 was built with
  Zcash crates that did not know NU8 (block 3,685,000), so it could not read a transaction made for
  it and refused to sign, with nothing signed. It now reads one and checks it as before: what it pays,
  the fee and what it signs. A member on an older version of the app refuses to sign such a payment
  until the app is updated: reload the page, or install this release of the desktop app. Together
  with the coordinator's update (`helper-server/CHANGELOG.md`), payments that paused at the upgrade
  can be sent again; votes stand until the proposal expires (72 hours).

## [0.27.1] 2026-12-15

### Changed

- **Payments pause around the NU8 network upgrade (block 3,685,000, about 17 December 2026) and resume once the coordinator is updated for it.** About 80 minutes before the upgrade block, a send or a payroll is refused before anything is built, with a message saying payments are paused. After the block, until the coordinator runs software that knows NU8, a send is refused before anyone is asked to sign, saying the coordinator has not been updated. Before this, the coordinator would have built a transaction for the old rules and members would have signed something the network refuses. Votes stand until the proposal expires (72 hours), and each member is asked to sign again once the coordinator is updated. This device also refuses to sign a transaction made for the old rules once its clock puts the chain past the upgrade block (it allows for clock drift, so about 11 hours after it; the coordinator, deployed first, refuses before that). When it decides whether to warn before signing a payment again, it counts an earlier attempt until that attempt's own expiry: the upgrade's height is scheduled in this release, not seen on the network, so it does not shorten that time.

## [0.27.0] 2026-12-14

### Security

- **A backup and the record a device keeps of a vault are checked further before a restore relies on them** (#1224). The full account is published with the disclosure of this fix.
- **A backup of a vault created before protocol 3 carries its viewing key only when the key is this vault's** (#1225). The backup checked the viewing key against the vault's recorded receivers only for vaults created under protocol 3 or later. For an older vault it took the key the coordinator served at that moment, preferred it over the key the device already held, and called the backup complete. A coordinator that served another vault's key would have produced a backup that restores a wallet showing none of this vault's funds or history, with nothing on screen to say so. Now a backup asks the same check a device makes before it signs a payment: the key must carry this vault's group key and derive the receivers the device recorded. The key the device holds comes first. An older vault whose record does not hold both receivers carries only the key the device already holds, never a served one, and only when that key carries this vault's group key and derives each receiver the record does hold. With no receiver recorded, it carries no key until the vault has been opened on that device. A recorded receiver that cannot be read leaves the backup without a key. A vault created under protocol 3 whose receivers the device has not verified yet carries no key until they are. A backup without a key that passes is reported incomplete. A viewing key cannot move funds, so what was at risk is what a restored backup shows, not what the vault can spend.
- **If this device cannot write down that it signed a payment, its owner has to sign that payment again.** Until then the device gives no signature for it.

### Added

- The People screen can now discard saved people this device cannot open and start a new list, after a confirmation that says what is removed (the names, addresses and default memos on this device) and what is not (payments already made, and a backup made before the list stopped opening). If the copy the device kept aside opens after all, the list comes back and nothing is discarded. A locked vault, or a read that only failed, offers no discard.
- The docs have a "Your first day" page, in English and Portuguese: what a group does before putting money in (compare the fingerprint and the viewing code, each member downloads their own backup, check the vault says Private, write down who holds which seat), how ZEC comes in, how a payment is proposed, approved and signed together, and what to do if a device is lost or the coordinator stops answering. It says what `docs/FIRST_DAY.md` says, which until now was only in the repository and only in English.
- The last screen of creating a vault, where you keep your backup file, links the "Your first day" page once the file is taken, and the docs menu lists it. The README and `docs/FIRST_DAY.md` point to the in-app page too.
- Settings has a "This app" section with the version and commit of the running build, a link to that version's release page (which carries web-manifest.json, the SHA-256 of every file of the build) and a link to the guide for checking the web app. The unlock screens carry the version and the guide link. The page asks no server for any of this, and it says what is true: a page's account of itself is not the check, which is made outside the page. The desktop app does not show them, because it is checked against its own SHA256SUMS.
- Settings shows this device's seat record (the seat, the comms key and the write key) once the vault is unlocked with its passphrase, so the people who run the vault's coordinator can compare it with what the coordinator has on file when a seat stops signing. The values are the ones the device registers, read from its share; none of them can move funds or open the books.

### Changed

- **A backup written by a newer Konclave is reported as that.** Pasting or choosing one on the Vaults screen now says the backup was made by a newer Konclave and to update or reload, instead of "does not look like a Konclave vault export"; no passphrase is asked and nothing is imported. A file whose version the registry cannot read at all (zero, text, missing) is reported as not a Konclave backup, not as a newer one. If the part of Konclave that reads backups could not load, the field says so and offers a Try again button that reads the same text again, rather than calling the backup unrecognised. The message now sits in a region a screen reader announces, the field has a name, and the file picker can be reached with the keyboard. The offline checker (`scripts/open-export.mjs`) says "made by a newer Konclave" for the same files. Backups that opened before open as before.
- **A signing request from a newer Konclave is logged as needing an update.** The app tells it apart from a damaged or foreign message and records the category `update` in its log; nothing on screen changes.
- **A device reads every signing request through one reader.** The app now reads a signing request (sealed or not) and the sealed viewing key with the same Rust code the signing formats are defined in, instead of parsing them again in the browser. What a device signs is still decided from the transaction it checks against the payment its owner approved. Nothing changes for members in ordinary use.
- **The vault key check has one home.** When the app opens a saved share or makes a seat certificate, its check of the vault key now asks the same function as the coordinator's registration. It refuses the same keys as before.
- **A viewing-key answer from a newer Konclave is logged as needing an update.** The app tells it apart from a missing answer and says in its log to update Konclave; for the export and the receiver check it still counts as no answer, so nothing on screen changes.
- **The browser signer wipes its own signing nonces and DKG secrets.** A device's signing nonce is now wiped in place with volatile writes as soon as it has made its share. The vault-creation secrets the module holds (the round-1 and round-2 secret packages, the round-2 shares other seats send, and the serialized key package) are wiped the same way when the module drops them. Before, the nonce and the round-2 secret rested on frost-core's own zeroization, which uses plain stores ([ZcashFoundation/frost#1110](https://github.com/ZcashFoundation/frost/issues/1110)). It is a best effort: it does not reach a nonce that never made a share once the page frees its handle, copies made while signing, frost-core values decoded along the way and copies frost-core makes inside its own functions, or bytes already handed to the page. The README's line on zeroization now says what the local build wipes, and that it is a best effort.

### Fixed

- **The signing panel and the proposal page notice funds that arrive while they are open.** Both read the spendable balance once. On the signing panel a short reading turned Sign off until the panel was closed and opened again, even after the funds arrived; on the proposal page the shortfall stayed on screen. Both now refresh the balance every 12 seconds, as the payment screens do.
- **A damaged vault record on this device now says it is damaged.** A saved record that names a setting Konclave never writes did not open and showed only the generic "did not open", while a damaged backup said it was damaged. Unlocking it now says the record is damaged and that nothing was changed (#1084).
- **A sent payment on the home page now moves to "confirmed" without a reload.** The home page read the vault's transactions once, so a read made while a send held the wallet, a read that failed, or one made before the payment's block left the row on "sent · awaiting a block" until the page was reloaded. It now reads them again every 15 seconds while a payment it shows waits for its block, retries a failed read after 3, 6 and 12 seconds, and stops once every shown payment is confirmed. Add funds reads the history through the same code.
- **The home page links to the 0.26.0 desktop installers.** It named 0.25.0 after 0.26.0 was published; it now names 0.26.0, and so do the README and the guide.
- **The help now says the web app can be checked, and credits each Zcash tool to its publisher (#1247).** Its trust model still said nothing let a member check that the app they load is the one published. That has not been true since 0.22.0: `node scripts/verify-web.mjs` compares the served web app with a release, file by file, and the help now says so, with its limits and a link to the guide on how to check it. The help and its system diagram also called zcash-devtool and librustzcash Zcash Foundation tools; they are published by the zcash organisation, and the Foundation's are the FROST tools.
- **Amounts can be hidden again from every screen, by keyboard and screen reader too.** Once an amount was revealed its bar left the keyboard and the screen reader, so on a screen with no Hide button of its own (a proposal, the proposals, Settings, the ceremonies, the payroll, the vault list) a keyboard or screen-reader member could not hide the amounts again. The app's frame now carries one Show amounts / Hide amounts button for every screen (in the More menu on a phone), the vault list has its own, and the tip on a vault card's free amount can still be reached once the amount is shown.
- **An open `?` explanation in Settings no longer gets in the way.** On a narrow screen it could run past the right edge, its text cut off and the page scrolling sideways; it now moves left as far as it needs to. It also stayed open over the next control, so moving on with Tab put the focus on a button nobody could see; it now closes on Escape and when focus moves elsewhere.
- **A private vault's saved lists are encrypted in more of the places this device keeps them.** The next unlock encrypts them, and the Settings notice about lists left unencrypted now counts those places too.
- **A single payment's fee estimate counts the actions mainnet charges for (#918).** The payment
  screen, the proposal and the signing panel estimated a payment from one note at three actions; such
  payments have two. The estimate now counts two, still priced at 5,000 zatoshis an action, the higher
  of the two rates a device accepts: 0.0001 ZEC where it showed 0.00015 (since 19 November a wallet
  following ZIP 2009 pays 2,000 zatoshis for such a payment). A payment that spends more than one note
  can need more actions than the estimate counts. The device's reading of the network's clock counts
  from the NU7 block instead of NU6.3.
- **A members read that never answers no longer blocks voting and proposing.** Before a device votes or proposes it reads the vault's member list from the coordinator, to know the name its seat goes under, and the screen asks no second time while that read is out. A read held open by the coordinator or the network kept the vote and refuse buttons unavailable, and the proposer's name unknown, until the member left the screen. The read now gives up after 8 seconds, and the screen asks again on its next poll.
- **The payment and payroll screens refuse the vault's own address before a proposal.** A payment to the vault's own receive address could be proposed and approved, and then every device declined to sign it. Both screens now say so on the field or the line, and keep the proposal button closed, using the same record of the vault's addresses the devices check at signing.
- **Saving a payee no longer undoes an address changed while the save is on its way (#1242).** In the recipient field, on the payment screen and on a payroll line, "Save and use" selected the saved payee when the save answered, even if the member had meanwhile corrected the address or picked another payee, so the field went back to the address of the click without a word. The saved payee is now selected only if the field still holds what it held at the click; otherwise the member's edit stays, and the payee is still saved in the list. A payment or payroll proposed after such a save carried the address of the click, shown in the review card and to the approvers; nothing was sent without the preview and the explicit confirm.
- **With amounts hidden, the proposal page no longer shows the fee, the total or the shortfall.** The payment amount was veiled, but the network fee, what leaves the vault and how much the vault is short were printed in plain text beside it. The total less the fee is the payment, and the total less the shortfall is the vault's balance, so the veil hid neither from anyone reading the page or from a screen reader. The three figures now stand behind the same veil as the amount and show when amounts are revealed (#1079).
- **In Portuguese, the refusal that says not to use a vault now says so.** Since 0.18.0, when the coordinator holds a vault with different details from this device, a member using the app in Portuguese read "No change" in place of the warning not to use the vault and to tell the other members. It now reads the Portuguese sentence, and a test fails when a Portuguese text is the same as the English one or uses common English words.
- **Changing the recipient no longer keeps the previous payee's name and memo.** On a payroll line, clearing a saved payee and pasting another address left the old payee's name beside the new address, on the composer and on the proposal approvers read, and kept the old memo; on a payment, a payee with no memo kept the previous payee's memo, which went with the new address. A new recipient now brings its own name and memo, or none. A memo typed by hand is cleared too when the address changes, including an edit to a pasted address; saving a pasted address under a name keeps it.
- **A change to a vault's saved people or recent addresses that is still waiting to be saved is dropped when the vault is removed from this device or locks.** Before, such a change could still be saved after the removal, leaving that vault's saved people or recent addresses on the device.
- **A device whose seat did not register now says so, with a Try again.** When a device unlocks a vault, including the unlock an import does, it registers its seat so it can sign payments and vote. A refusal was already shown on the vault's page. When the vault's server gave no usable answer, nothing was shown, and the member could not vote until a later unlock happened to work. The vault's page and its row in the vault list now say the seat is not registered yet and offer Try again. Each press runs one registration, followed by the same address check an unlock runs, and says what came of it. A copy of the part the server does not accept now has its own sentence too.
- **Settings now says when this device could not encrypt a private vault's lists.** A private vault's beneficiaries and recent payees saved before 0.23.0 are encrypted the next time the vault is unlocked on the device. When that step failed, most often because the browser had no room left for Konclave, it failed without a word and the lists stayed unencrypted. The vault's Settings now says so, even when the coordinator cannot be reached, and has a "Try again" button; if it keeps failing, export a backup of the vault, keep it to yourself and tell us at github.com/deegalabs/konclave/issues (a public page, so leave out addresses, names, and the vault's name and link). No one from Konclave will ever ask for your backup or its passphrase. Never clear Konclave's own data, because that deletes this device's part of the vault and only a backup brings it back.
- **Removing a vault with no name asks for the same word on every screen.** The vault list asked the member to type "Shared vault", the placeholder it shows on the card, and Settings asked for "Vault", the stand-in the vault read gives, while /net asked for the first 8 characters of the vault id. Every screen now asks for those 8 characters (#1083).
- **A vote goes out under your seat's current name.** The vote used the name this device stored when it joined. After a rename on another device that name was old, the coordinator refused the vote as not your seat's, and the message told you to use the device that holds your seat, while you were on it. A vote now takes its name from the seat this device has unlocked, as the coordinator lists it, the same way a proposal does. On the web app a device that is locked is asked to unlock before it votes, and the refusal message now says to open Signers and check your seat's name. On the desktop app a device with no record of the vault still cannot vote.

### Known limits

- **A backup made before this release does not carry the newer backup checks** (Security, #1224). Make a new backup of each vault after updating. A backup in the first format, from Konclave before 0.3.0, keeps part of what it records outside the passphrase's protection, so replace it with a new backup from Settings. A vault restored from such a backup is marked incomplete in every later backup made on that device; a backup made on another of the member's devices that still holds the vault from before does not carry the mark. The backup still restores the seat.
- **A backup of a vault created before protocol 3, made before this release, may carry a viewing key that is not the vault's.** The check (Security, above) runs when a backup is made, not when one is restored. Make a new backup of such a vault after updating.
- **After a member renames their seat in a vault created with 0.18.0 or later, the other devices keep saying the coordinator's list of members is not the one they hold.** A rename updates the list kept on the device that made it, and no other device that already holds the vault takes the new name into its own list (a device restored from a backup made on the renaming device after the rename starts with it), so on the others the warning stays for as long as the vault exists, including another device that holds the same seat. Votes and proposals are not affected: they go out under the coordinator's list, as the warning says. A member who sees the warning after a rename the group agreed on cannot tell it apart, on screen, from a list that is wrong; check the names with the other members each time.
- **What a protected vault saved on a device before 0.23.0 stays in plain text until the vault is next unlocked there and the browser has room to seal it.** If the browser's storage is full, the lists stay in plain text and the vault's Settings says so. This corrects the 0.23.0 Known limits entry, which said only "until the vault is next unlocked there". The rest of that entry stands.

## [0.26.0] 2026-11-30

### Security

- **A message in a vault's signing room that the app could not read could stop the devices reading that room from answering later signing requests (from 2 August 2026 until 0.26.0).**

  Since 2 August 2026 the code that signs in the background reads the messages of the vault's signing room one at a time. It first ran on a test page, and in the signing panel members use from 20 August 2026. A message that was not shaped like the ones it expects (the word null, for example) made it fail on that message and stop. Every device that read it with the panel open then stopped answering the requests behind it, until its panel was started again. Reloading the app does that, but before 27 August 2026 a reload read the same message again.

  It could hold up a payment the members had approved for as long as someone kept sending such messages, because a device that has stopped answering does not add its signature. It could not make a device sign anything, change what a payment pays, move funds or expose a key.

  A member of the vault, whoever runs the relay the vault uses, and the coordinator (it is given the room's name when it sends a payment) could do this. So could anyone who knew the id of a vault with no read key (every vault made before 30 August 2026 was one), because that vault's signing room is named from its id. For any other vault the room's name is derived from a secret the members hold. No vault in production was without a read key when we counted on 15 November 2026.

  The panel now reads every room message in one place and sets aside what it cannot use. The messages behind it keep being handled, and a seat whose contribution to a signing the device cannot read no longer stops the other seats from going on.

  To tell if you were affected, look for a signing panel that sat still with no error while other members' devices were open. Nothing in your data changed either way. Fixed in the web app on 30 November 2026. Reload the app. The desktop installers carry it from 0.26.0. Found by V12, an automated code review service, in its review of 0.25.0 on 25 November 2026; we have no report that it was used.

- **After a device could not keep its record of a payment, its screen said nothing was signed as if that were final, and the same payment could still be signed later (from 15 October 2026 until 0.26.0).**

  Before a device gives its signature for a payment from its signing panel, it keeps a record of the transaction it signs, and it gives none without that record. Since 15 October 2026, when that record could not be kept (the browser refusing to store data for the site, for example), the device showed "Not signed ... Nothing was signed" and stayed ready for that signing. If a request to sign that same payment reached it again within the ten minutes the member's signature lasts, and the record could be kept by then, it could still give its signature for that payment. It was the payment the device had already checked and the member had agreed to. No check was skipped, no funds could move beyond what the quorum approved, and no key was exposed. What was wrong was the screen. It showed the outcome as final while the device could still sign that transaction.

  A member, the coordinator or the relay could send that request to the device again. So could anyone who knew the id of a vault with no read key, because that vault's signing room is named from its id. A device that cannot keep its record, whatever the reason, now discards what it held to sign that request, and says so.

  To tell if it applied to you, you would have seen the message "Not signed: this device could not write down that it signed this payment ..." after a storage problem. Nothing in your data changed. Fixed on 30 November 2026. Reload the web app. The desktop installers carry it from 0.26.0. Found by V12, an automated code review service, in its review of 0.25.0 on 25 November 2026; we have no report that it was used.

- **A backup file that named a very large group could keep the device that opened it unresponsive for a long time (from 25 November 2026 until 0.26.0).**

  Since 0.25.0 (25 November 2026), opening a backup, or unlocking a vault already saved on the device, checks that the vault's public keys belong together. That check had no limit on how large a group the file could name. A file that named thousands of devices made the page stop responding for as long as the check ran, from seconds for a small file to much longer for a large one, until the tab was closed.

  It happened on the member's own device, to the member who opened that file. It could not open a backup, reveal a share or a secret, or move funds. Closing the tab and not opening the file again left everything as it was. If the file did finish opening and the vault was saved, the same wait came back each time that vault was unlocked, until it was removed from the list of vaults. The list itself still opens.

  Someone who could give a member a backup file and the passphrase it is sealed under could do this, such as a co-member or someone the member had told the passphrase to. Someone who knew the member's passphrase and could change what the browser stores for a saved vault could do the same at unlock. An outsider cannot do it from a distance.

  The check now refuses a file that names more than 32 devices, or whose public keys are longer than 32 devices need, before it reads the keys, and says the copy does not belong to this seat of the vault. So the check stays quick whatever group the file names. The create screen has never offered more than 5 devices. Before 12 October 2026 the ceremony took whatever count a hand-edited configuration gave it. From then until 8 November 2026 it accepted up to 32, and it accepts 16 since. The largest group we know of has 4 devices, so the backups of every group we know open as before.

  To tell if it applied to you, you would have seen the page freeze while opening a backup. Nothing in your data changed. Fixed on 30 November 2026. Reload the web app. The desktop installers carry it from 0.26.0. Found by V12, an automated code review service, in its review of 0.25.0 on 25 November 2026; we have no report that it was used.

- **A backup file whose member count was not the vault's could make the app run out of memory every time that vault was opened (from 12 October 2026 until 0.26.0).**

  Since 12 October 2026 a backup records how many members the vault has next to the keys that say it, and the app did not check the two against each other. A file edited to claim a very large number of members imported without complaint, and from then on the tab ran out of memory each time that vault was opened. It stayed that way until the vault was removed from the list of vaults. The list itself still opens.

  It needed the member to import the file with its passphrase, and it needed a coordinator that answers for the vault's id. Whoever made the file could register a vault of their own for it. It could not reveal a share or a secret or move funds, and nothing changed on the network.

  The app now refuses a backup whose member count is not the number of members its public keys describe. A backup that records no count still opens. The same change as the previous entry carries it.

  To tell if it applied to you, the app would have crashed every time you opened one particular vault. Nothing in your data changed. Fixed on 30 November 2026. Reload the web app. The desktop installers carry it from 0.26.0. Found by an internal review in November 2026; we have no report that it was used.

- **A payment could be built so that the vault's own books could not find it again on the chain (from 4 October 2026 until 0.26.0).**

  The device that signs reads each payment from the transaction itself and checks who it pays, how much and with what memo. Until 0.26.0 it did not check that the vault could read the payment back afterwards with its own viewing key. A payment written without the part the vault needs for that reads correctly to its recipient and to the device, and was signed. A record of the vault rebuilt from the chain then showed money leaving with no destination and no memo. That happens after a restore, or in any wallet that reads the vault's history with its viewing key.

  The payment itself went where the quorum approved. What was lost was the vault's ability to explain it, which is part of keeping its books honest. It moved no funds and exposed no key.

  The coordinator, which builds what the quorum signs, or someone who had taken control of it, could do this. It is not something a member alone or the relay could do. It stays inside the coordinator-trust boundary described under Known limits, and it narrows it.

  Before it signs, the device now requires every output that carries value to be one the vault finds again with its own viewing key. A reading that signs nothing is unchanged.

  If your vault's history shows a payment with no destination, tell us at security@deegalabs.com. Fixed on 30 November 2026. Reload the web app. The desktop installers carry it from 0.26.0. Found by an internal review on 25 November 2026; we have no report that it was used. We have not looked for evidence of use.

- **A transaction could carry text to an address outside the vault that the member was never shown (from 4 October 2026 until 0.26.0).**

  The device opened an output to read its memo only when the output carried value. An output that carries no value could hold a memo for an address outside the vault. A transaction with one was signed without the member, the approval or the screen ever seeing that text. Once the transaction was mined, whoever held that address could read it. The message could be up to 512 bytes, inside the vault's own transaction.

  It moved no funds and exposed no key. The amounts and recipients the quorum approved were the ones paid.

  The coordinator, which builds what the quorum signs, or someone who had taken control of it, could do this.

  The device now also opens the outputs that carry no value. One that carries a readable memo and is not addressed to one of the vault's own addresses is refused. So is one it cannot open, except where its own spend of the vault accounts for it (see Known limits). This does not change payments with a memo to a recipient, which are shown to the member as before.

  There is no way to tell from the app whether such a transaction was signed. We have not looked for evidence of use.

  Fixed on 30 November 2026. Reload the web app. The desktop installers carry it from 0.26.0. Found by an internal review on 25 November 2026; we have no report that it was used.

- **The signing screen could show an address written for another network as the address of a payment (from 4 October 2026 until 0.26.0).**

  A receiver carries no network, so the same bytes sit behind the address of every network. The device took any of them as the label of a payment, so a payment to a mainnet receiver could appear on the signing screen with a testnet address. The label is outside what the signature covers. The receiver actually paid was the one the quorum approved, so the money did not go anywhere else. No funds moved and no key was exposed. What was wrong was what the member was shown.

  The coordinator, which writes the label, or someone who had taken control of it, could do this.

  The device now takes only an address written for the network this build signs for. If you compared the address on the screen with the one you expected, a testnet address on a mainnet vault would have been the sign.

  Fixed on 30 November 2026. Reload the web app. The desktop installers carry it from 0.26.0. Found by an internal review on 25 November 2026; we have no report that it was used. We have not looked for evidence of use.

### Fixed

- **The home page links to the current desktop installers.** From 0.21.0 to 0.25.0 it still offered the 0.20.0 installers and named 0.20.0 in the help; it now names 0.25.0, the latest published desktop release, and so do the README and the guide.

### Known limits

- **A device accepts an output of no value that it cannot open only beside a spend of the vault's own that it signs, paying the same address that spend consumes.** Such an output carries no value (its commitment is checked), but its sealed text is not read, so it can hold an unreadable memo. A device refuses an output it cannot account for, and one that carries a readable memo for an address outside the vault. It does not refuse every output that pays an outside address.
- **A transaction can carry bytes of the coordinator's choosing that this device cannot tell from the random bytes the wallet writes in the same place.** Two of them are the sealed sender field of any output and, in an output of no value that pays back the note its own action spends, its encrypted text. A hostile coordinator can use them to put data it already holds on the chain for someone to read. They move no funds, and the device does not hold a secret that could leak through them.
- **A backup or a saved vault that names more than 32 devices is refused, with the message that the copy does not belong to this seat of the vault.** The create screen has never offered more than 5, and the largest vault we know of has 4. If you hold a vault that names more than 32 devices, do not delete it. Write to security@deegalabs.com and we will help you open it.
- **These checks tighten what a device verifies about a payment the coordinator built. They do not remove the need to trust the coordinator for it.** The coordinator still builds the transactions the quorum signs, and what the device checks is bounded by what it can read from them. The earlier Known limits on the fee and on the actions of a payment say what that leaves open. Closing that boundary is tracked as #567.

## [0.25.0] 2026-11-25

### Security

- **A backup file someone had changed could keep the device that opened it busy for a long time and then report a wrong passphrase (from September 2026 until 0.22.0, published on 20 November 2026).** Since September 2026 each backup, and each vault saved in the browser, records the key-derivation count it was sealed with, and the app derived the key with whatever count the file named. Someone who could change a member's backup before the member opened it (a copy kept in a shared folder or a cloud drive, or one sent over a chat), or swap it for a file of their own, could name a count far above anything Konclave writes. The device that opened it then worked for a long time on a key that could not open the file, and said the passphrase was wrong, so the member could believe the backup or the passphrase was lost. The same applied to a vault saved in the browser, for whoever could change that browser's storage, and to `scripts/open-export.mjs`. A changed file could not open a backup, reveal a share or a secret, or move funds. The app and the script now accept only the counts Konclave writes or may write later (210,000 to 5,000,000) and refuse any other as damaged before deriving a key; backups written by any release keep opening. Fixed in the web app and the desktop installers on 20 November 2026: reload the web app, install 0.22.0 or later on the desktop, and use the script from 0.22.0 or later. If a backup you trust said the passphrase was wrong before you updated, do not delete it: open it again on 0.22.0 or later. If it is now refused as damaged, the file was changed; make a new backup from a device that holds the vault. This is the later entry the 0.22.0 Security entry announced. Found by an internal review on 18 November 2026; we have no report that it was used.
- **Your device now bounds the number of actions a payment may carry to what its payments and change need.** Before it signs, the device counts the spends that wait for a signature and carry a value it confirms with the vault's viewing key, and the outputs that carry value, and refuses a transaction with more actions than those need, with the same message as a fee that is not the standard one. It runs after the exact-fee check and replaces a looser limit. Payments and payrolls built the way our coordinator builds them read as before (checked against the upstream builder's own action count and the repository's real transactions), including a payroll that takes a note exactly once the device has loaded the vault's own addresses. What it does not change is under Known limits.

### Fixed

- **A backup is also refused when the public keys it carries do not belong to one vault,** and a
  copy already on the device is checked the same way when it is opened. The check still cannot tell
  who made a file: restore only from a backup you made, under your own passphrase.

### Known limits

- **The device bounds the actions a payment carries to what its spends and outputs need, not how many spends and outputs there are.** Before it signs a payment from the vault's desk, your device checks that the fee is exactly the standard network fee (ZIP 317) for the transaction's actions, and that the actions are no more than the spends and outputs that move value need. It does not decide how many of those there are. The coordinator builds the transaction: it chooses which of the vault's notes are spent and how the change is split into outputs, and each valued output or spend it adds raises the standard fee. So a hostile or compromised coordinator can still make the vault pay a higher fee than the payment needs, by splitting the change into more outputs, and the amount it can make a vault overpay is not reduced by this bound. The extra goes to the network, not to the coordinator, and the recipient and the amount do not change. In a vault that needs t of n members to sign, the bound holds once n - t + 1 devices run a version that has it. Two earlier entries said this more firmly than the code supports: the 0.10.0 Known limits ("refuses padding the coordinator signed itself") and the 0.19.0 entry for the lower network fee ("and so is padding that raises it"). This entry corrects both, and it replaces the 0.21.0 Known limits entry "The device limits padding, but not how many actions a payment carries", which described the limit before the bound (#940).
- **A device that cannot get the vault's viewing key refuses to sign a payment whose spends it cannot verify, and says so; reopen the vault online and try again.** The key comes from the copy the device already holds, or else from the vault's server when the device signs. A device that is offline, or a vault whose server does not serve it, gets the refusal and signs nothing. A vault with no read key, one created before its members held one, never serves it: its devices say so in their own words (trying again will not help, the vault has to be protected first), and cannot sign a payment that spends a note, nor the transfer out of it, until it is. No vault in production is in that state today (counted 15 November 2026). A key the server serves that is not the vault's, or that does not derive the receivers the device recorded, is refused as well, with the advice not to try again and to tell the other members; a device that has not loaded its record of the vault's addresses says so and asks for a reload.
- **A payment or payroll that takes a note exactly is refused where the device does not have the vault's own addresses.** When a payment or payroll uses up a note to the last zatoshi, the wallet adds a change that carries no value, and the device can tell it from other outputs only by the vault's own addresses. On a device whose record of those addresses has not loaded yet, such a payment is refused with the message that the device could not load its own record of the vault, which asks for a reload. Nothing is signed. On the vault's desk, the member reloads once the vault is open and starts the signing again. The legacy `/net` page signs no payments.

## [0.24.0] 2026-11-23

## [0.23.0] 2026-11-23

### Security

- **A protected vault's saved people and recent addresses open only once the vault is unlocked on
  this device.** Until this release, a protected vault's saved people (names, addresses and default
  memos), the addresses recently paid from it and an unfinished payroll (its names, addresses,
  amounts and memos) were kept in the browser's storage as plain text, while the vault's share and
  secret were sealed under the passphrase. Anyone who could read that browser's storage on the
  device (another person using the same browser profile, an extension or program with access to it,
  or a copy of the profile's files) could read them without the passphrase. It never gave access to
  the share, to the vault's books on the coordinator or to its funds, and nothing was sent anywhere.
  The saved people and recent addresses are now sealed under a key derived from the vault's secret, which the vault's members hold
  and which this device opens only when the vault is unlocked. An unfinished payroll is kept in
  memory only while the vault stays unlocked, so a reload or a lock clears it: finish or propose it
  in one sitting. A list of saved people that cannot be opened is said so on the People screen
  instead of showing as empty, and a backup says what it left out and why. A list written before
  this version is sealed the next time the vault is unlocked on the device (see Known limits). An
  open vault is unchanged. Live in the web app since 23 November 2026, published on 23 November 2026;
  exposed from 30 August 2026, when the first protected vaults were created, to 23 November 2026.
- **The app no longer writes a vault's signing room or full id to the browser's console.** When a
  payment was sent, the app wrote to the browser's console the name of the vault's signing room. On
  a protected vault that name is derived from the vault's secret, so that someone who knows only the
  vault's id cannot find the room. Two messages written when something failed (a passkey that did
  not open the vault, a governance action that could not be signed) wrote the vault's full id, which
  lets anyone read the vault's quorum and receive address from the coordinator, and the books of a
  vault that has no read key. Anyone who read that console output (a member sharing it while
  reporting a problem, or a person or extension with access to the browser) could find the vault's
  signing room on the relay, see when its ceremonies run and try to disrupt them (#400). On a vault
  whose seats have all registered their device key, the request that crosses the room is sealed to
  the devices, so the payment was not exposed. On a vault created before 8 November 2026 with a seat
  that had not registered, the request crossed unsealed, and whoever found the room could also read
  what the payment paid. Nothing could be signed through it. The app's console messages now name the
  payment and how its send went, and a vault only by the first 8 characters of its id. Live in the
  web app since 23 November 2026, published on 23 November 2026; exposed from 30 August 2026 to 23 November 2026.

### Changed

- **A protected vault this device holds a record of is not named before it is unlocked.** When you
  open the app on such a vault, the app decides from that record that it must be unlocked, and asks
  for the passphrase without sending the vault's id to the coordinator first. The screens behind the
  unlock prompt are no longer loaded, so they make no reads of their own either, and the same holds
  when you leave the unlock prompt and when you switch to the vault from another one in the rail.
  After you unlock, the reads go out as before. The rail now says "Locked" under the vault's name
  while it waits, and the app behind the prompt can no longer be reached with the keyboard. The app
  still shows that it was opened (its liveness check and version check), and neither names a vault.
  A vault this device holds no record of is still read through the coordinator, as before.
- **The /net page shows less.** Joining a vault from the /net page no longer repeats
  the invite on the waiting screen, as the main join dialog never did. The "Sign with this vault"
  session on that page is removed: since 0.21.0 payments are signed from the proposal's signing
  panel, and that session could no longer sign. Open the vault from the Dashboard to sign.
- **The app shows who approved as the coordinator counts it (#575).** The approval count, the "your
  vote" marks and the book's approvers come from the coordinator's count of members, not from the
  names recorded on a payment. An approval given before the vault required signatures is shown apart,
  as not counted, and the member is asked to vote again. Two members with the same name are two
  people on the proposal screen.

### Fixed

- **Proposing, voting, saved people and Settings stay on the vault the screen shows.** When another
  tab of the same browser opens a different vault, or removes this one, a payment or payroll
  proposal, a vote, renaming your own seat, adding or removing a saved person, removing the vault
  from this device, a passkey change, a passphrase change or a backup started from a screen that
  still shows the first vault now does nothing and says why, instead of acting on the vault the
  other tab opened. Settings also stays on the vault it opened on while it loads, and does not claim
  this device keeps nothing of it.
- **A backup whose key does not match its own seat and vault is refused, instead of being
  restored.** Importing a vault backup now checks the saved key against the vault's public keys
  the backup carries (the seat, the vault key, the quorum and the seat's public share), and a copy
  already on the device is checked the same way when it is opened. A backup that holds one seat's
  key under another seat, or another vault's key, or a key that no longer matches its public share,
  used to import without a word and only fail later, when the seat tried to sign. It now says the
  backup does not belong to this seat and imports nothing; a device holding such a copy says so
  when it is unlocked. A backup of your own seat is unaffected. The check cannot tell who made a
  file: restore only from a backup you made, under your own passphrase.
- **The app asks the browser not to keep what it reads from the coordinator,** so a vault's reads do
  not stay in the browser's cache after the session ends or the vault is removed from the device.
- **The app asks the browser not to keep what it reads from the relay and from the local bridge,** as it already does
  for the coordinator.
- **A device keeps reading a room after the relay restarts.** A room that comes back numbers its messages from 1
  again; a device that kept its place now reads it again from the start instead of waiting, silent, until the room
  caught up with it.
- **A vote or proposal under a name two members share says what to do (#575).** When the coordinator cannot tell which seat a shared name belongs to, the app now says so and asks to unlock the vault on this device, instead of a generic error.
- **A device keeps the signing request it was given until the ceremony names one.** How a device
  holds the coordinator's request before signing was tightened, so an approved payment is more
  reliably signed.

### Known limits

- **What a protected vault saved on a device before this version stays in plain text until the
  vault is next unlocked there,** and the browser may keep older copies in its own files after
  that. The sealed lists open with the vault's secret, which every member of the vault holds, so a
  member who can read this browser's storage can still read them. The vault's record on the device
  still keeps its id, its name, its members' names, its quorum and its receive address in the
  clear, and so do when its balance and its proposals were last read, how many proposals were open
  and when the newest was made, what the "What changed" view last showed, and this device's record
  of which transactions it signed.
- **A screen still open in another tab can name a protected vault before that tab asks for its
  passphrase.** When you switch, in one tab, to a protected vault that is not unlocked on this
  device, a screen another tab of the same browser still shows can make a read that names the
  newly chosen vault to the coordinator, in the moment before that tab catches up and shows the
  unlock prompt. Keep the app open in one tab when you switch to a protected vault you have not
  unlocked.
- **With a coordinator older than this release, the app does not offer a vote.** The coordinator
  does not say who has voted, and a vote the app cannot tell from a first one could undo an approval.
  The proposal screen says the vault's server must be updated, and the desk, the list and the ledger
  show no per-member claim and no approval counts. Update the coordinator before the app.
- **A read the browser stored before this version stays in its cache** until the browser clears it; the change only
  stops new copies from being kept.
- **A device that polls a restarted room only after it has passed the device's old place misses the
  messages before that place.** The relay gives no sign that a room started over once it has caught up;
  a ceremony that loses them stops or times out, as it did before.

## [0.22.0] 2026-11-20

### Security

- **Opening a backup checks it more strictly.** A backup file, or a vault saved on the device, that
  asks for settings outside what Konclave writes is now refused as damaged before anything else is
  done with it. Backups written by any release keep opening. The details follow in a later entry.
- **After an earlier transaction's deadline, a device signed the same payment again with no warning
  (from 0.13.0 until 0.21.0).** Since 0.13.0 your device keeps a record of the transactions it
  signed, and warns you before it signs a second, different transaction for the same proposal. That
  warning stopped once, by the device's own clock and with a margin, the earlier transaction could no
  longer be mined: from then on a new transaction for the proposal got the ordinary Sign prompt, the
  one a first signature gets. But the device cannot see the chain, so it could not know whether the
  earlier transaction had been mined before its deadline. A hostile or compromised coordinator could
  send the first transaction, tell the members the send had failed, wait for the deadline and build
  the payment again. If enough members to sign pressed Sign once more, and the vault held enough for
  both, the payment went out twice. The record was also kept per proposal, so the same payment shown
  as a new proposal got the ordinary prompt too. The 0.13.0 entry said the device "refuses to sign a
  second transaction for the same approval without the explicit confirmation of the member who
  signs"; that held only while the earlier one could still be mined, and only under the same
  proposal. Since 0.21.0 the device asks in that case too: it says it cannot tell whether the
  earlier transaction went out, shows that transaction's id only when it can confirm it signed it,
  so you can look it up in a block explorer, and signs only after you confirm. It also recognises a
  payment with exactly the same recipients, amounts and memos that it signed under another proposal
  in the last seven days, and asks whether this is a separate payment. Proposals are signed only
  from their signing panel; the standalone `/net` page no longer signs payments. This narrows the
  risk of a payment going out twice; it does not close it. The device still cannot see the chain: it
  asks, and your check in a block explorer is the protection. And until approvals are bound to what
  a payment pays (#567), the coordinator still supplies the proposal and the lines the device
  compares. It applies only on a device running 0.21.0 or later: reload the web app, and on the desktop
  install this release or 0.21.0. This is the later entry the 0.21.0 Security entry announced. We found this in
  our own review while designing #567. We have no report that it was used.

### Changed

- **An invite link now always points to www.konclave.xyz, and the create, join, import and unlock
  screens show the address the app is running on.** Before, an invite made on any other address (a
  preview, an old alias, or an unmodified copy of the app) pointed to that address, so the person who
  opened it landed on that copy and sealed their seat there. The screens now say "You are on
  <address>. Konclave only lives at www.konclave.xyz.", and on any other address (localhost aside)
  say in words and in the warning colour that it is not the official one. The desktop app shows
  nothing, because it has no web address. A new question in the FAQ explains how to tell the real
  app. The app still runs on any address, so nothing stops a copy from being served, and a modified
  copy can remove the warning: the browser's address bar is the check that counts, and for the
  desktop app, where you downloaded it from. This only stops Konclave from handing out links to a
  copy. To test invites on a preview or staging, paste the code instead of opening the link.
- **The invite code and its QR stay hidden until you ask.** While creating a vault, the invite code
  and its QR were on screen for the whole wait, to anyone who could see the screen or a recording of
  it. They are now left out of the page until you press "show the invite code" or "show the invite
  QR", and the copy, share and link buttons work without showing either. The room PIN is unchanged:
  it is still masked, and it is never in the link, the QR or what you share (#625).
- **A member keeps one face, whatever their name.** The small picture beside a member was drawn from
  their name, so renaming changed it and two members with the same name looked alike. It is now drawn
  from the vault and the member's seat, the same wherever it is shown, so every face changes once
  with this release. It is a visual aid, not a proof of who is behind a seat. Where a name cannot be
  placed on one seat, or a screen does not read the member list, a neutral face is shown. On the
  web, the Members screen no longer shows an "id" line, which there only repeated the name (#315).
- **The proof page lists the first production payment at the lower network fee ZIP 2009 allows**
  (1,000 zatoshis per action instead of 5,000, block 3,590,637), with what the chain shows and what
  rests on the operator.
- **On a vault without signed actions, a device must unlock the vault before it proposes,
  and unlocking registers its key (#591).** A device that proposed there without unlocking used to be
  accepted, under the first member's name. Now the proposing screen asks for the passphrase first, right there, because the seat
  is known only from the unlocked share; the unlock registers the device's key, and from the first
  device that does, the vault begins to refuse writes from anyone without a seat. A device opened
  only with a passkey reads the vault but must type the passphrase to propose.
- **The roadmap says the GitHub state of each issue and pull request it cites.** In the help's
  roadmap, every number a step points at now says, in words, what GitHub showed: an issue open,
  closed or not planned, a pull request open, draft, merged or closed unmerged, and the day it was
  read. The states are a copy of what GitHub showed on that day, committed with the app, so reading
  the page still makes no request to GitHub. An issue closed or a pull request merged there does not
  mean the change is live; the page says so.
- **The roadmap's texts are re-read against their issues, and its top line says so.** The line at the
  top of the help's roadmap now says when the step texts were last reviewed. Step 0 says the first
  part of #605 comes with v0.22.0 (each release publishes the SHA-256 of every file of the web app);
  the network block says the lower fee is in use since block 3,590,000 (#847); step 1 gives the phone proving times per session and what the same test already measures;
  getting a lost seat back is said to need more members than the quorum; the test environment is
  said to run on mainnet with minimal amounts. The relay is said to pass messages between the members'
  devices and the coordinator, and the library list says what we plan to offer rather than what we
  have offered. `SECURITY.md` now limits #577 to vaults created before
  8 November 2026, as the roadmap does.

### Fixed

- **A refused copy of the creation word or a backup is said.** Copying the creation word, the backup file at
  the end of creating a vault on /net and the backup offered when resuming a vault said nothing when
  the browser refused the copy, so a member could leave believing the backup was on the clipboard.
  Each now says so, and points to the download where there is one. Every copy in the app now goes
  through one function, so they cannot drift apart again (#978).
- **The Dashboard no longer says "Cannot pay right now: 0 of 2 seats present" when nothing is wrong (#693).**
  The card counted seats in the signing room, which this device joins only while a payment is open
  in the signing panel, so with no payment open it read 0 even with every member present, and after
  a panel had been opened and closed it kept the last count, which could read "2 of 2" with nobody
  there. The card no longer counts anyone: it says whether the coordinator answers and whether
  there is free money, and states what a payment needs ("a payment needs 2 of 3 members to sign").
  Who is online is still not known outside a payment (#291).
- **A file the browser does not save is said.** The backup offered at the end of creating a vault
  was marked as taken even when the browser refused the download, and that download, the backup
  offered when resuming a vault and the Ledger's CSV and XLSX exports said nothing when it was
  refused. Each now says so (the backups point to Copy beside them), and the backup counts as taken
  only when the file was saved (#983).
- **An amount under the bar was still in the page, and a screen reader read it aloud.** The bar
  hid a figure from the eye only: the value stayed in the page as text, so a screen reader read it
  out (and offered "Reveal" after it), and selecting and copying the area around it, or anything
  that reads the page's text, returned it. While amounts are hidden, a hidden figure is no longer
  in the page at all: a placeholder of about its width stands in, a screen reader hears "amount hidden"
  and then the control, and the value arrives only when it is revealed. The Dashboard had three more ways in, closed with it: the balance
  composition's accessible label, the monthly spend chart (each bar's title and the table behind it)
  and the dollar estimate of what was paid. While hidden, the label carries no figures, the chart is
  replaced by a sentence, and the estimate sits under the bar; the "free" and "confirming" lines under
  the balance too. The control also keeps one name ("Reveal amounts") with its state in
  `aria-pressed`, and says "amount hidden" before it. Still not covered: the fee, the total and the
  remainder on a proposal's page, and the balance sentences that block a payment or a payroll on the
  forms, which show in the clear on screen today.
- **Screen readers name the app's navigation in the member's language.** The main navigation was
  labelled with the brand name, which says nothing about the region. It is now "Main" or
  "Principal", and the screen reader adds that it is a navigation (#318).
- **The "More" sheet and the vault switcher work from the keyboard.** They told screen readers they
  were menus but had none of a menu's keys, and the switcher could not be closed with Escape. They
  now behave as a button that shows a group of links: Escape closes either one and puts focus back
  on its button, moving focus away closes it, and choosing the page or vault already open closes it
  too (#317).
- **The /net page no longer copies in silence.** Its "Copy address" button for the vault's address
  and the signing-session code copied without waiting for the browser and said nothing either way,
  so a refused copy left the old clipboard in place unnoticed. The address button now says "Copied"
  only when the browser confirmed it, and says so when it did not; the session code has the app's
  copy button, which shows a check only when the copy worked (#313).
- **Delete on the /net page asks first.** On the saved-vault row, Delete removed the vault from this
  device without asking. If that member had no backup, it destroyed the only copy of their part of the
  key on this device. It now opens a confirmation that says the part is lost on this device unless a
  backup exists, offers to export it first, and asks for the vault's name before it deletes (a vault
  with no name asks for the first eight characters of its id). If the removal fails it says so and
  stays open. The Vaults screen and Settings now use this same confirmation, so the three can no
  longer differ: Settings' button now reads "Delete permanently", its name field no longer shows the
  name inside the box, and Vaults no longer shows it either.
- **The warning under a rule where every device signs no longer says one lost device locks the
  funds.** On the create screen, a rule like 2 of 2 warned "If one device is lost, the funds are
  locked", while a member's encrypted backup restores their seat on a new device. It now says what
  does lock them: losing a device and its backup too. The recommendation of one device more than
  signatures stays (#1049).
- **A screen reader read the offline status twice, and the vault switcher opened empty with no
  explanation when the saved vaults could not be read (#320).** The offline pill sat inside a live
  region and also carried its own status role, so it was announced twice; it now has one. The
  switcher listed vaults with a reader that answers an empty list when this browser has no storage or
  the database will not open, so it could not tell "none saved" from "could not read". It now reads
  with the one the Vaults list uses, and says "Could not read the vaults on this device" when that
  read fails; the line sits inside the switcher, read in order with it.
- **A coordinator address you type is checked by one rule, and one with a password is refused.** On the
  desktop, the address of your own coordinator was checked only for starting with `https://` and
  containing a dot, by a copy of the same check in two screens, and the functions that store it (and
  the relay's, which no screen offers yet) checked nothing. So an address with a name and password
  (`https://user:pass@host`), a query or a fragment was accepted and kept in the browser's storage in
  plain text. The browser refuses a request to an address with a name and password, so every request
  to it failed without saying why; a query was carried into every request. Now both screens, both
  stores and both reads use one rule: https only (http only for `localhost` and `127.0.0.1`), the
  server itself with no path, no name or password, query, fragment, spaces, invisible or control
  characters, and at most 256 characters. A refused address says why and nothing is stored. An
  address saved before this release that the rule refuses is no longer used: the device has no
  coordinator of its own until you enter one again (Settings says so), and a refused relay address
  falls back to the built-in relay. The saved value is removed when you save another address or pick
  a coordination mode. The question asked before finishing a vault's creation with another server
  shows the server the vault was started with by its host only, without a name or password the
  address may have been saved with (#1067).
- **The passphrase boxes of vault creation now have a visible name, and the rest of the screen reads
  better.** In the create dialog the two passphrase boxes were named only by a hint that vanished as soon
  as you typed; each now has a label that stays. The strength words (weak to strong) and bars were too
  faint to read on several backgrounds, the amber "fair" in particular; they now use the app's own text
  colours (the amber becomes a darker orange in the light theme). The edge of the create dialog's boxes, and of the
  app's standard text boxes (Settings among them), is now visible, and so is the edge of the payment boxes (recipient, amount) and of each payroll line (recipient, value, memo), which were still nearly invisible; the amount box now shows a clear ring when you are typing in it. A locked box (read-only) now has a dashed edge and dimmer text, so you can tell it is locked. While you change your passphrase in Settings the three boxes lock and "Cancel" is
  unavailable until the check ends, because the change goes through either way and used to report on a dialog you had
  closed (if you leave Settings while it runs, you now get a notice of how it ended). The warning that a backup came out incomplete now sits before the download and copy buttons.
  Not covered: the other password boxes (unlock, import, and the standalone /net protect form) still have no
  visible label.
- **After "Protect the vault" the passphrase boxes stayed editable and then showed up empty.** While the
  device was sealing your part they could still be typed in, and once it was saved they were blank, which
  read as a passphrase that had been erased. They are now locked while it saves, and replaced by a line
  saying the passphrase is set. What was saved was never affected: the passphrase that protects your part
  is the one you had typed when you pressed the button, and the backup file only opens with that same one.
  Before this fix the generator button also stayed clickable during the save, and could show a passphrase
  other than the one that had been sealed (#928).
- **A browser password manager could overwrite one vault's passphrase with another's (#929).** Every
  vault's passphrase field looked the same to the manager, so protecting a second vault, or changing a
  passphrase, made it offer to update the entry saved for the first, and accepting lost that saved
  copy. Where you choose a passphrase (protecting a vault, changing it) and in the export dialog, the
  field now carries a hidden username made of the vault's name and a 4-character tag, so each vault
  has its own entry, and says whether the passphrase is new or the current one. What your manager now
  learns: the vault's name (the one given when it was created, the same on every member's device) and
  that tag. The tag is a short value computed from the vault's id, not the id, a part of it or its
  fingerprint, and it is the same on every device and for every member of the vault. An entry saved before this has no
  username and can be deleted from the manager. The fields where you type the passphrase to open a
  vault follow in a later release.
- **"Worth a second look" appears sooner on the web.** Opening a proposal that can still be voted on
  or signed read the vault's whole proposal list twice: once for the proposal and again for the
  note. The note now compares against the list the proposal came from, so it reads the list once
  fewer (#970).
- **A member who was not seat 1 could be refused a proposal with a message that blamed the wrong thing,
  or have it recorded under the first member's name (#591).** When a device's record had no name for
  its member, the payment and payroll screens proposed under the name of the vault's first member.
  The proposal was still signed for the device's real seat, so a vault with signed actions refused
  every seat but the first with "this was sent under a name that is not this device's seat" and sent
  the member looking for a fault in a list that was right. A vault without signed actions accepted
  the proposal and recorded it, and its first approval, under the first member. The screens now take
  the name from the seat this device holds, as the coordinator serves it, and the same seat signs the
  proposal. When the device cannot say (the vault is locked, the member list could not be read, or
  the coordinator has no name for the seat) Propose stays closed and the screen says which, and it
  never falls back to another member's name or to a placeholder. If this device's own list of members
  names its seat differently from the coordinator's, the screen shows the same warning the members
  page does, without blocking. Voting and renaming still read the device's saved name, and are the
  next change.
- **The passphrase that protects your part of the vault is typed twice.** A typo in that one field
  locked a member out of their own part. Creating or joining a vault now asks for it again and does
  not save until the two match (#927).
- **A screen reader did not say which saved address was highlighted in the recipient list.** Arrowing
  through the list moved the highlight on screen only, so Enter could pick an address the member had
  not heard. The list now tells assistive technology which option is highlighted. The coordination
  choice when creating a vault and the offline notice now follow the chosen language through the
  same dictionaries as the rest of the app; a few other screens still carry their own bilingual text (#228).
- **"Reserved" and "Free" now count the network fee of open proposals (#1017).** The dashboard and
  the payment screens held back only the amount of each open proposal, so an open payroll of 0.0001
  ZEC reserved 0.0001 while about 0.00025 would leave the vault, and Free read higher than what could
  be paid. A proposal now reserves its amount plus an estimate of its fee, so on a vault with an open
  proposal Free is lower than before and a second proposal that only fit without that fee is refused.
  It is an estimate: the fee actually paid depends on the notes the wallet picks and can be higher.
  Where the proposals could not be read, or the fee could not be estimated, Reserved and Free show
  "-" instead of a figure that leaves the fee out. Only this app reserves: the coordinator does not
  reserve across proposals (see Known limits: the reservation is an estimate).
- **The /net page no longer shows a vault's whole id.** The restored-vault, vault-created and
  signing-session screens printed the vault's full id, which is what the coordinator looks a vault
  up by, so it showed on a call or a shared screen. They now show the short fingerprint members
  compare, and the list of saved vaults shows the id's first and last characters (#659).
- **One tab signs for a seat at a time.** With the same vault open for signing in two tabs or windows
  of one browser, both took the same seat in the signing room: one tab's part of the signature was
  refused, the other tab showed an error, and the payment could stall until it was signed again. The
  browser now lets one tab sign for the seat; the other says the vault is open for signing elsewhere
  and takes over when that tab closes, or closes its signing panel (#285).
- **"Worth a second look" names someone who left a payroll by the name the previous payroll gave
  them, and lists what matters first (#950).** In 0.21.0 a person dropped from a payroll could be
  named by a label from an older payroll, and the note listed its lines in the order the comparison
  produced them, so an amount above usual could end up counted in "and N more". An amount above
  usual and a person dropped from the payroll now come first, then an address with no earlier
  payment, and a changed amount last, so in a round of raises an address never paid before is still
  shown.
- **The bar that hides an amount can be seen in the dark theme, and the keyboard no longer stops on it
  once it is gone.** In the dark theme the bar was nearly the colour of the page (about 1.1:1), so the
  control that reveals a figure was close to invisible; it now has an edge that reaches at least 3:1
  on every surface (#903). After "Reveal", every bar stayed in the Tab order and focus landed on
  something nobody could see. A revealed bar now leaves the Tab order and what a screen reader finds,
  focus moves to the amount its bar uncovered, and the page's Hide button hides the amounts again, as
  it already did for the mouse (#904).

### Known limits

- **Since block 3,590,000 (mined on 19 November 2026), a vault pays the lower network fee only when
  three things hold (#847).** The operator of the vault's server has allowed the lower fee (by
  default it is not allowed, and every vault then pays 5,000 zatoshis per action; the hosted server
  has allowed it since 19 November 2026); every seat of the vault has reported that its device accepts the
  lower fee, which a device does when it unlocks on 0.21.0 or later; and the server's own view of the
  chain has reached that block. Otherwise the vault pays 5,000 per action, which stays valid and can
  be told apart on chain from wallets that pay 1,000. So a vault whose seats have not all reported
  stays at 5,000 per action. The device that unlocked a seat last speaks for it: a seat that has
  never unlocked on 0.21.0 or later, or that unlocks again on an app older than 0.21.0, puts the
  whole vault back on 5,000. To move a vault to the lower fee, each member unlocks it once on 0.21.0
  or later, on the device they sign with.
- **A device on an app older than 0.21.0 does not have the checks on signing a payment again.** It
  signs a payment again after the earlier transaction's deadline with no warning, and its `/net`
  page still signs. A payment needs enough devices to sign, so a vault is protected by the devices
  that were updated, not by the release.
- **A repeated payment is recognised only within limits.** Under another proposal, your device
  recognises a payment only when the recipients, amounts and memos are exactly the same, only for
  seven days, and only against signatures it made on 0.21.0 or later. A payment changed in any
  detail, or repeated after seven days, gets the ordinary Sign prompt. Two honest payments with
  identical lines inside seven days get the question as well: answer that it is a separate payment.
- **A proposal's reservation holds its amount plus a fee estimate, and only this app applies it.**
  The fee actually paid depends on the notes the wallet picks and can be higher than the estimate,
  so two open proposals can still add up to more than the vault can pay. The coordinator does not
  reserve across proposals: two members proposing at the same moment, or a client that does not
  apply the reservation, can each create a proposal the vault cannot fund once both are sent. When
  open proposals add up to more than the vault can spend, the dashboard says so.
- **A coordinator address saved before this release can read back differently, and old vault records
  keep the address they stored (#1067).** An address saved in a spelling other than its normal form
  (mixed case, `:443`, a non-ASCII name, a numeric IPv4 form) now reads back normalised, so a vault
  whose creation was started against the old spelling shows the "this vault was created while this
  device used another server" question when you finish it, although it is the same server. Answer it
  only if you recognise the server. And a vault record written before this release keeps whatever
  coordinator address it stored, a password included if the address had one: it is no longer shown
  with the password, but it is not removed from the record. An address saved before this release
  with a name and password stays in this device's storage until you save another address or pick a
  coordination mode; it is no longer used or shown.
- **The one-tab rule holds within one browser profile and one address of the app.** It uses the
  browser's own lock, which tabs on another address of the app or in another profile do not share
  (they also keep their own copy of the vault, so they act as separate devices). A browser without
  that lock falls back to the rule inside each tab alone, as before, and a tab still running an
  earlier version of the app does not take the lock until it reloads.

## [0.21.0] 2026-11-14

### Security

- **Your device is more careful with a payment it already signed.** It asks before signing a payment
  again in more cases than before, recognises the same payment when it comes back under another
  proposal, and shows an earlier transaction only when it can confirm it signed it. Proposals are now
  signed only from their signing panel; the standalone `/net` page no longer signs them. This narrows
  the risk of a payment going out twice; it does not close it until approvals are bound to what a
  payment pays. The details follow in a later entry.

### Added

- **Each device tells the vault's server which network fees it accepts (#847).** When a device
  unlocks, it now also reports from which block it accepts the lower network fee. Nothing changes in
  what a payment pays yet; it only lets the server know, for each seat, which fees the device that
  last unlocked it accepts.
- **A proposal says what is out of the ordinary, while it can still be voted on or signed.** Under
  "Worth a second look" it names, once per person and at most five lines before "and N more": an
  address the book shows no earlier payment to, an amount more than twice what the vault usually
  pays that address, and who a payroll adds, drops or pays differently against the previous one,
  each by the name a payroll gave them. It is a reading aid, not a check: what the device reads from
  the transaction before signing is what counts, and the comparison uses the vault's history as the
  coordinator reports it. While it reads, and when the history cannot be read, the note says so, so
  its absence only means nothing stood out.

### Changed

- **Your device reads a payment's network fee with the same reader the coordinator checks its own
  transaction with.** Before signing, the device reads the fee and the number of actions from the
  transaction, and that reading now comes from one shared function instead of the device's own copy,
  so the two sides cannot drift apart. What the device accepts does not change (#847).
- **The public roadmap gives the order of step 0.** "Fix our own defects" lists its four items in the
  order we intend to take them (#575, #577, #567, #605), says #577 concerns vaults created before
  8 November 2026, and says the step can move at the same time as step 1.

### Fixed

- **The in-app documentation and a few screen texts match the app.** The Portuguese pages and
  messages name the screens as they are called (Livro, Signatários, Ajustes, Painel), the
  network-fee answer says what a device accepts from around block 3,590,000, the page for `/net` and
  its hint describe what it does today, the trust panel no longer mentions it, and the desktop
  version it names is 0.20.0.
- **The book fills in faster on a vault with many payrolls.** On the web, opening the book by
  beneficiary and exporting the book read the vault's whole proposal list again for each payroll. Each
  now reads it once, however many payrolls the vault has made (#949).
- **A release page opens the files it cites, and speaks the app's language.** A file the notes
  name (`helper-server/CHANGELOG.md`, `docs/PROOF.md`) used to open a page of this site that does
  not exist; it now opens on GitHub as it was at that release. The page's own words follow the
  app's language; the notes stay in English, as the changelog is.

### Known limits

- **The device limits padding, but not how many actions a payment carries.** Before it signs a
  payment from the vault's desk, your device checks that the fee is exactly ZIP 317's fee for the transaction's actions at a rate its
  clock allows (5,000 zatoshis per action, and also 1,000 under ZIP 2009 once its clock says block
  3,590,000 may have been reached), and it limits padding. But that limit grows with the
  transaction, and the coordinator builds the transaction: it chooses how many spends the vault is
  asked to sign, which of the vault's notes are spent and how the change is split. So a hostile or
  compromised coordinator can make the vault pay a higher fee than the payment needs. The extra goes
  to the network, not to the coordinator, and the recipient and the amount do not change. Two
  earlier entries said this more firmly than the code supports: the 0.10.0 Known limits ("refuses
  padding the coordinator signed itself") and the 0.19.0 entry for the lower network fee ("and so is
  padding that raises it"). This entry corrects both (#940).
- **What a device remembers about its own signatures stays on that device.** A second device of the
  same seat, a restored device, or a browser whose site data was cleared does not know what was
  signed before, and asks as for a first signature. A backup does not carry this record.

## [0.20.0] 2026-11-11

### Added

- **The analyses as a spreadsheet or a web page.** Analyses can be saved as a spreadsheet or as a
  page that opens in any browser without Konclave; print the page for a PDF. Both carry the same
  figures, each with a line saying where it came from, and the same sentence about the limits as
  the screen. Below three months of history the file says so and carries no pace or projection.
- **Each release has its own page in the docs.** It opens at `/#/docs/releases/<version>` and says
  what the GitHub release says, because both are written from the changelog by the same function:
  the app's part and the desktop shell's, each under its categories, dated in UTC, with every issue
  it cites linked to GitHub. The pages are in English, as the changelog is. They load when one is
  opened and are not kept for offline use.

### Changed

- **The app now makes the room PIN when you create a vault.** It shows 13 digits in groups
  (`1234 5678 9012 3`), the last one a check digit, with a Copy button and a "New PIN" button. Say
  it to each member on a call, apart from the invite; the spaces do not matter when they type it.
  A member who mistypes a digit or swaps two neighbours is told "Check the PIN: a digit looks
  wrong." before anything happens, and a PIN of 10 to 16 digits that is not 13 says how many digits
  it has. The PIN is typed in plain digits: digits in another script, or split by hyphens or dots,
  are asked to be retyped. You can still choose your own PIN ("Choose my own PIN instead"): it needs
  at least six characters, a PIN of 13 digits must end in its check digit, and a PIN you make up is
  easier to guess than the one the app made.

### Fixed

- **Two vaults finishing at the same time on one device could leave one without its member list.**
  When two vaults finished their setup together, one of them could read the other's "already there"
  answer as its own and finish without the coordinator having its member list, so its proposals were
  refused afterwards. Each setup now reads only the answer to its own request, and stays unfinished
  when its own answer is missing.
- The month labels under the Dashboard's spending bars follow the app's language rather than the browser's, lose the trailing period some languages add ("nov." now reads "nov"), and January carries its year ("jan '27").
- **A vault finished on the server is no longer called unfinished after an update.** A member who had
  not finished a vault that the others had already registered, and then updated the app, was told not
  to fund it and to make a new one. The app now reads the vault from the server and finishes it when it
  is registered to this member's part of the key.

### Known limits

- **Creating a vault moves to a new creation version.** A creation still in progress when this
  version arrives has to start again, and a member on an older app is asked to update before they
  can create or join. The app moves first and the vault's server right after; in the short time
  between the two, an updated app says creation is not available and opens no room. An invite made
  before the update leads to an empty room: the creator makes a new one.
- **The coordinator still pays 5,000 zatoshis per action after block 3,590,000, so vault payments can
  be told apart until the fee release.** Wallets that follow ZIP 2009 pay 1,000 from that block (expected
  around 19 November 2026); the fee is public, so a vault transaction paying five times that stands out.
  Building at 1,000, only for a vault whose every device accepts it, is planned for its own release and
  is not in this one.

## [0.19.0] 2026-11-10

### Security

- **What the browser still kept for vaults removed before v0.18.0 is now cleared.** Since
  2026-08-21, removing a vault deleted only its record; v0.18.0 made removal take everything else,
  but only for vaults removed from then on. A vault removed earlier left in the browser's storage the
  people saved for it (names, addresses and memos) and, if it was removed from Settings or from the
  create and join screen, its passkey shortcut (encrypted, of no use without that passkey), readable
  by anyone with access to the device or to that browser profile. The app now clears them when it
  opens, for every vault this device no longer holds. It keeps the device's record of the payments it
  signed, for the same reason a removal keeps it. When it cannot read which vaults the device holds
  (or, on a local bridge, when the bridge does not list them), it clears nothing and tries again the
  next time the app opens; with a hosted coordinator it leaves alone the traces of vaults that live
  on a local bridge.
- **Each spend is now checked against the vault's key before the device takes part.** A transaction with a spend that is not under this vault's key is refused whole, with a message that says the transaction was not built for the vault's key.
- **A new vault's first read key could be set by anyone who knew the vault's id, until 2026-11-08**
  ([GHSA-42h7-6fcj-554w](https://github.com/deegalabs/konclave/security/advisories/GHSA-42h7-6fcj-554w)).
  The full entry, with who was exposed and how to tell, is in the root CHANGELOG. If your vault's books
  open on every member's device, it was not affected.

### Added

- **Pace of spending and runway, under Analyses.** Once the vault has three complete months in its
  book, the screen shows how much leaves it per month on average, how many months the free funds last
  at that pace, and a six-month line of what would be left. It is arithmetic over the book, a
  projection and not a promise, and says so: a payment counts in the month it was proposed, the
  network fee is not included, and incoming money is not read, so the line only goes down. Below
  three months it says there is not enough history and draws nothing. With amounts hidden it shows
  the runway in months and the month the free funds run out, and no chart. When nothing is free to
  spend, it says so rather than naming next month.
- **Analyses, a new screen opened from the Ledger.** It shows the vault's balance in its parts: what
  is in the vault, what is free, what open proposals hold and what is still confirming, split the way
  the payment screen splits it, and it warns when open proposals hold more than the vault can spend.
  It is computed on this device from the book and the balance the vault reports, and moves no money.
  A balance that could not be read draws no figure and says why: the vault busy with a send, no
  wallet connected, or a failed read.
- **A payroll has a name on the web (#296).** The period and description typed on the payroll
  screen were dropped on the web, so every payroll showed as "Payroll" on the desk, the proposal,
  the ledger and the exported book. They now travel as the payroll's own name and are shown in all
  of those places, including the Document column of the CSV and XLSX export. It is never put in a
  memo: on a single payment the memo is the one written on the chain, and the desk no longer calls
  the name of the proposal it leads with a memo. A name longer than 120 characters, or with a tab,
  a line break or a text-direction mark (often carried in from a spreadsheet), is refused on the
  screen before anything is sent, with words saying which. The name is a label, and no
  signature covers it yet (#567), so read the lines, not the name, before you approve. A payroll
  created before this version, or on a coordinator that does not accept the name yet, still shows
  "Payroll".

### Changed

- **The dashboard no longer shows the network-upgrade notice.** It told of the pause around NU7
  ("The Zcash network has upgraded. If a payment is refused for a while..."). NU7 activated at block
  3,543,405 and payments after it are proven on mainnet, so the notice is gone with its text. The
  rule that decides when such a notice applies stays in the code for the next upgrade, and a payment
  refused during an upgrade pause still says why.
- On a proposal, the vote block says "Enough approvals." ("Aprovações suficientes.") where it said "Quorum reached." ("Quórum atingido."), in plain words rather than the term (#309).
- **A device accepts the lower network fee from block 3,590,000 (ZIP 2009, #847).** ZIP 2009
  (Proposed) lowers the fee per action from 5,000 to 1,000 zatoshis at mainnet block 3,590,000. A
  device on this version accepts a payment at either rate once its clock says the chain may have
  reached that block, and only at 5,000 before it. Any other fee is still refused, and so is padding
  that raises it. A payment at 1,000 that reaches a device whose clock is behind is refused with a
  message to check the date and time, not one about tampering. Nothing changes for a payment today:
  the coordinator still builds at 5,000, which stays valid after the switch.
- **One network fee estimate on every screen (#692).** The payment screen reserved 0.00015 ZEC for a
  payment while the proposal page and the signing panel showed 0.0001 for the same payment. The four
  screens now read one estimate from the rule the device signs by: 0.00015 ZEC for a payment to one
  person, and one more action for each payroll line beyond two. If the device cannot work it out (the
  app did not finish loading, or the device's clock is set before July 2026), Propose stays closed
  and says why.
- Settings is easier to read: the section index beside the page is gone, and the table of who sees what, with its known limits, now opens under one line ("Who sees what, and the known limits") instead of filling the screen. The status badge, a one-line summary and the link to the security page stay in view. The note that the passkey shortcut works only on this device is no longer repeated under the synced-passkey notice, which already says it.
- The signing screen and the proposal page now show proposals through one shared reading, and the confirmation lists every
  line of a payroll.
- A vault saved on this device under an older, weaker key setting is re-saved at the current one the next time its
  passphrase is typed. The first unlock after this takes a moment longer. A passkey unlock does not do it.
- **A new passphrase has to be harder to guess.** Creating or joining a vault, and changing a passphrase, now ask for at
  least 12 characters and refuse common passwords and repetition. Below 20 characters they also refuse the most common
  patterns of a word with numbers or a year. The generator and random passwords from a password manager pass: all of them from 20 characters, and most shorter ones that mix upper and lower case. A passphrase you
  already have still opens your vault and your backups, and you can change it at any time. The check reads the shape of the
  text and knows only a short list of seasons, months and common names, so a passphrase it accepts is not proof
  of a strong one.
- A vault card on the list now shows what this device last read as three short badges, always in the same order: open proposals, last proposal, and ZEC free, then one line saying when it was read on this device ("over a day ago" when it is). Each badge explains itself on hover, on keyboard focus and on a tap. A vault never read here says "not read here". The Private and Open tags explain themselves the same way, and "Enter" is the card's button, named for the vault.

### Fixed

- On a phone, the "We compared it. Show the address" button on the viewing-code card no longer runs past the card's edge: its label wraps inside the card.
- **The dashboard shows amounts exactly, not rounded to four decimals.** Every figure on it rounded
  to four decimals, so a payment of 0.00015 ZEC was listed as 0.0001, an amount the vault never paid.
  The balance, its free, reserved and confirming parts, the readiness line, the desk, the movements,
  the reserved and paid figures and the monthly spend now all show the exact figure, as the book and
  the proposal do since #777: four decimals when that is all the figure has (0.0120), more only when
  it has them (0.00015). One amount reads the same everywhere on the screen. A balance or figure with
  more than four decimals is set smaller so it stays inside its card on a computer.
- **The signing sheet now behaves like the dialog it says it is.** It announced itself as modal but
  left focus on the button behind it, let Tab walk the page underneath, and had no Escape or focus
  return. Focus now moves into the sheet, Tab stays inside, and closing returns you to the button that
  opened it. Escape closes it only while this device is not signing or waiting on a signature: closing stops the signer.
- **The confirm can no longer change from "Sign" to "Send" in silence.** If another member signed while
  the confirm was open, its wording became "Send" without a word to a screen reader. It now closes and
  says the signatures changed, so you read it again.
- **Waiting, ready and "checking whether the payment went out" are now announced** by a screen reader.
- **The monthly spend on the dashboard can be read without a mouse.** Each month's amount was only
  in a tooltip, which never shows on a keyboard or a phone. A "Show figures" button under the chart
  now opens the same amounts as a table, and a screen reader no longer hears the month labels read
  twice. On a narrow phone the bars now shrink to fit the panel instead of running past its edge.
- The viewing code on a vault card no longer breaks in the middle of a group of five on a narrow screen: a line breaks only between groups, so the code reads out the way it is compared.

### Known limits

- **Until the coordinator switches, every vault payment pays 5,000 zatoshis per action, and can be
  told apart.** After block 3,590,000 (expected around 19 November 2026), wallets that follow ZIP 2009
  pay 1,000; the fee is public, so a vault transaction paying five times that stands out from theirs.
  The plan is for the coordinator to build at 1,000 in a later release, only for a vault whose every
  device accepts that rate; that is not built yet. A vault with one device that is never updated (a
  desktop install has no updater, #606) would keep paying 5,000.
- **The estimate stays at 5,000 per action after the switch**, because a device still accepts 5,000.
  Once the coordinator pays 1,000, the screens reserve more than a payment costs.
- **5,000 per action stays accepted with no end date**, so a coordinator can still choose the higher
  fee after the switch: the fee every vault pays today.
- **A device starts accepting 1,000 about 30 hours before its clock expects block 3,590,000.** It
  judges the height by its own clock, which cannot place the chain closer than that.
- **A proposal's reservation holds its amount, not its fee.** So a proposal can fit in the free
  balance the vault shows and still not fit once the fee is added. When open proposals add up to
  more than the vault can spend, the dashboard says so.

## [0.18.0] 2026-11-08

### Security

- **Removing a vault left its personal data in this browser (#813).** Since 2026-08-21, removing a
  vault from a device deleted only its record (the one holding your part of the key). The people
  saved for the vault (names, addresses and memos) and the last addresses it paid stayed in the
  browser's storage, readable afterwards by anyone with access to the device or to that browser
  profile. Removing from Settings, or from the saved vaults listed on the create and join screen,
  also left the passkey shortcut (since 2026-09-06; encrypted, of no use without that passkey) and
  the vault's read key in memory until the tab was reloaded. The payroll draft had the same problem
  until v0.17.0, which clears it. The recent addresses were also one list for every vault on the
  device, so one vault offered another vault's payees. Removing a vault now takes all of this, the
  same from Settings, from the vault list and from the create and join screen, and for a vault on a
  local bridge as on the web (there it cleared only the payroll draft). The confirm in Settings and
  on the vault list says what goes and what stays: the device's record of the payments it signed, kept on purpose because it stops the
  device signing a second, different transaction for the same payment. That record is not harmless:
  anyone who can read the browser's storage can tell from it which vault it was and which of its
  payments the device signed. The recent addresses are now kept per vault, and the shared list of earlier
  versions is dropped the first time the app reads it. **Not covered:** the saved people of a vault
  removed before this version, and its passkey shortcut if it was removed from Settings or from the
  create and join screen, stay in that browser; this change clears them only for vaults removed from
  now on.
- **Creating a vault is hardened.** New vaults are created under a new creation protocol, and
  before a new vault's address is shown the app gives each member a viewing code to compare with
  the others outside the app, and shows the address once the member confirms they compared it. An
  app older than this one cannot create or join a new vault: from 0.13.0 it says to update before
  it starts; an older one fails when it registers the vault. Vaults that already exist keep working
  as before.

### Added

- **"What changed", a tab under Approvals.** What changed state since this device last looked:
  what arrived for you, became ready, was sent, confirmed, rejected, cancelled, invalidated or
  expired (by this device's clock, as on the desk), most pressing first, each named with the word the proposal list
  uses and opening its proposal. The comparison is local, against the list as it was when you last
  pressed "Mark as seen" on this device; a first look takes that snapshot and says there is nothing
  to compare yet, and a change that arrives while the tab is open is shown before it can be marked.
  Nothing new is asked of the coordinator and nothing leaves the device; removing the vault removes
  what this tab kept for it (#151, #125).
- **Settings says who sees what, and who can do what.** A new section, for the vault on
  screen: what you and the members, the vault's server, the messages service and anyone with the
  vault's link can read or do, from the balance and the memos to moving money and voting, with
  the Private or Open badge, from the one fact this device holds (private or open). What it
  cannot see is said as such: whether the write gate is on, whether every member's device has
  registered. The limits are listed as limits: the server builds what the quorum signs and holds
  the viewing key, the metadata a link still reads on a private vault, the product's own rules,
  and that Konclave is not audited, and the list says these are the main limits, not all of them.
  The whole trust model stays in the docs (#244, #308).
- **Each vault on the list says how it stands.** Under its members: what is free, with the time
  of the reads it comes from, how many proposals are open (by this device's clock, as on the desk),
  with the time of that read, and when the last proposal was made. The list reads nothing itself (a
  balance read makes the coordinator sync the wallet); it shows what this device's last reads of
  that vault saw, greys the free figure after a day, and says "nothing read on this device yet"
  until a first read. Removing the vault removes what the list kept for it (#779).
- **The spreadsheet export has a summary and a sheet by beneficiary.** The Summary shows settled
  outflows by kind and entries by state as live formulas over Movements, and the vault's position:
  what the whole book's open proposals hold, what is confirming, and what is available, as a visible
  subtraction (negative, and said so, when the open proposals exceed what can be spent), dated at the
  export, with a line saying so when the balance could not be read. A third sheet, By beneficiary,
  follows the same rule as the book by beneficiary on screen: one row per address with settled and
  open sums as live SUMIFS over Movements, refused and expired entries left out, a total row and a
  "Difference vs Summary" row the accountant can re-run in the spreadsheet; a payroll whose lines
  could not be read is not a row, it is in that difference and its count is said. Every new formula
  carries the value it computes, summed in whole zatoshi, so the figures show in a viewer that does
  not recalculate, as the totals do since #812 (#302; a sheet by category waits for the field on
  the proposal).
- **The book by beneficiary.** Under the ledger's table, "By beneficiary" opens a pivot of the
  rows in view: settled so far and still open per beneficiary, in the band's own words, over the
  same period and kind as the totals above, named from the registry or the payroll line. It checks
  itself against the book: the sums match, or the difference is named with the number of payrolls
  whose lines could not be read, also when no payroll in view could be read at all. Every figure,
  the difference included, is exact to the zatoshi and hidden under the bar like the book's totals
  (#778; by category waits for the field on the proposal).

### Changed

- **In the ledger, colour now means one thing: the state's group.** Blue is a state that needs
  someone, grey is on its way or closed, green is settled, and the word is always beside the
  colour, and a proposal past its deadline on this device's clock is closed, as on the desk. The
  band's figures lead and the labels step back; the labels, the table's head and the filters are
  plain text; the rows have room. All of it is for the screen: the printed book keeps its own
  layout (#780).
- **The book has one name in Portuguese: "Livro".** The side menu said "Registro", the screen it
  opens was titled "Razão", the activity tab said "Razão" and the dashboard card "Razão / contas": one
  book, three names, and the member had to work out that they were the same thing. Everything now
  says "Livro" (the menu, the title, the tab, the dashboard card, the links from Proposals, the
  caption "Livro ao vivo", the crash screen's "confira o livro" and the in-app docs), the plain word
  over the accounting term. English already used one word, "Ledger". A test keeps the menu entry,
  the screen title and the activity tab equal in every language, and fails if any Portuguese text or
  in-app doc says "razão" again.
- **Approving is not paying, said where the buttons are.** Above "Approve": approving is your
  yes to this payment, it moves no money, once enough members approve, any member can sign, and
  the last signature sends. Under "Sign this payment": signing is your part of the key at work, and before the last
  signature nothing has left the vault; the local build's "Sign and send" says instead that one
  confirm gathers the parts and sends in one step. In Settings, the removal gate offers the
  cheaper fix first ("export this vault first if you might want it back: the backup file and the
  passphrase are what bring your part back") and links the page that says what to do if the device is lost (#309).

- **Creating a passkey in Settings now says when that passkey can sync.** The unlock
  shortcut is made for one device: nothing guarantees a passkey keeps opening it after it syncs to
  another device, and on some phones it has stopped working even without a sync. Until now Settings
  created the passkey and said nothing about which kind it was. It now reads, from the data the
  device returns, whether the passkey is eligible for backup (one your passkey manager can sync),
  and if so says that the shortcut still works only on this device, that a sync may stop it working
  here too, and that your passphrase stays the way in. Nothing is blocked: the shortcut is still turned
  on. A passkey that stays on the device, or a browser that does not give that data, shows no notice.
- **The largest vault a creation accepts is now 16 devices** (it was 32). The create screen still
  offers up to 5, as before, and vaults created before keep all their members.

### Fixed

- **On the payroll screen, deleting a line could leave the next line showing the deleted line's
  address.** Lines were tracked by their position, so after a delete the line below kept the text
  typed or pasted into the one above (an address never picked from the list). The screen showed that
  address while the line held its own, and the shielded or public hint beside it, read from the
  line's own address, could contradict what was on screen; saving the line's recipient stored the
  name against the address that was not on screen. And a recipient saved just as a line above was
  deleted could land on the line that took its place, replacing that line's address. Each line now
  has its own identity, whether typed, restored from the draft, imported from CSV, copied from a
  previous payroll or added from the registry, and every edit finds its line by that identity. The
  delete alone sent nothing to the wrong address, since the proposal was built from the line's own
  data; the late save did change a line's data, and is closed by the same fix.
- **The landing and the help say less than they did, and say what is true.** The landing no longer
  says the vault "runs entirely in the browser" or that, on the desktop, "nothing runs in the cloud":
  both the web app and the desktop app use our hosted coordinator and relay, and the page now says
  so. The hero line no longer says a payment "leaves only when your quorum approves it" (a payment
  needs the quorum's signatures; the approval vote is a product rule). The help, the vault's desk and the
  signing panel said a payment is signed by the members who approved it: any member can sign a
  payment once its proposal reached the quorum, including one who did not vote for it, and they now
  say that. It no
  longer lists "your part of the key never leaves your device" among the cryptographic guarantees:
  that is how the app is built, and the part leaves inside the encrypted backup you export. It no
  longer says a leaked backup "reveals nothing": it says the backup does not open the vault without
  the passphrase. The device's reading of a payment is described as shown while the ceremony runs,
  with no pause to read it first. The roadmap says NU7 is active (since 6 November 2026) and no
  longer lists work that is done, the desktop links point at v0.17.0, the date of the first
  cross-machine send is corrected to 2026-08-25, and the fee example says it is today's.
- **The XLSX ledger's totals show without "Enable Editing".** The Summary's "Settled out" and
  "Open" and the Movements "TOTAL" were formulas with no value stored beside them, so Excel's
  Protected View (any downloaded file), a phone previewer, or any viewer that does not recalculate
  showed them blank. Each now carries the figure it computes, summed in whole zatoshi, and stays a
  live formula (#812).
- **The book's PDF is a document, the same from a phone and from a computer (#811).** The "PDF"
  button prints the page, and the page printed as laid out: from a phone that was the stacked cards
  with the menu and the filter buttons, and a table that broke across pages. Printed, the book now
  has a full-width table whose header repeats on each page, rows that never split across a page, the
  totals and rows the screen shows, the active filter written out, and no menu or buttons. Amounts
  hidden on screen are not in the PDF at all, from any page: until now the figure was drawn under
  its bar, so even with the bar printed it could be selected and copied out of the file, and a
  browser that drops backgrounds printed it in plain sight. The page says to show the amounts before
  printing. The XLSX export does not change.
- **Creating a vault, the warning under 5 of 5 recommended "5 of 6".** When every device has to
  sign, the screen recommends a rule that leaves a margin, and it always added one device; at 5 of 5
  that is a rule the screen cannot create, since it stops at 5 devices. At 5 of 5 it now recommends
  4 of 5, and the recommendation reads the same cap as the device control. Below 5 devices nothing
  changes (#839).
- **The tabs under Approvals work from the keyboard as tabs do.** Before, each tab was its own Tab
  stop and the arrow keys did nothing. Now the selected tab is the one Tab stop, the arrows move
  between tabs, Home and End go to the first and the last, and the panel is named by its tab.

### Known limits

- **"What changed" does not alert you.** It shows what moved only once the tab is opened (#151
  stays open for that).
- **The vault list shows what this device saw.** Another device shows what it saw, and the free
  figure can come from a balance read and a proposals read made at different times (it carries the
  older time).
- **On a private vault, the list shows the free amount only while the vault is unlocked.** What it
  keeps on this device for a private vault is the count of open proposals and the times, no
  amounts; after a reload the amount comes back once the vault is unlocked and read again. An open
  vault keeps its figures on the device, as the rest of its data.

## [0.17.0] 2026-11-06

### Security

- **A restored vault kept its viewing key readable on the device (#599).** From 2026-09-06 (#447), a
  device that imported a backup carrying the viewing key stored that key unencrypted in the app's local
  storage, next to the encrypted share and read secret. Anyone able to read that storage could read
  it without the passphrase: malware or another user on the computer, an extension with access to the site, or a copy of the browser profile. It cannot move funds, but it reads the vault's whole history,
  memos and payslips included. It is now encrypted under the passphrase, and a record that holds it
  in the clear is rewritten the next time the passphrase is typed on that device. Devices that never
  imported a backup, and the backup files themselves, were not affected.

### Added

- **A proposal states its facts.** Under the amount, the screen now says when the proposal was
  created, until when it can be approved (or that it has no deadline), the whole destination address
  with a copy button, and, once sent, how many confirmations the payment has, counted from the
  chain, or that it is not in a block yet. The address used to be shortened everywhere, the deadline
  appeared only in the list, and confirmations were nowhere on this screen. The deadline is given
  as a date and hour with the time left beside it; while the chain has not answered the screen says
  nothing rather than "not confirmed"; and the copy button names what it copies and announces
  "Copied" to a screen reader.
- **The proposals list puts what needs you first, keeps a sent payment until the chain confirms
  it, and says when it could not be read.** The list came in the coordinator's order, with no group
  for what waits on this member and no deadline order; a payment vanished from it the moment it was
  sent; and when the list could not be read the screen drew an empty desk, as if nothing were
  pending. Now "Needs you" comes first (your signature, then your vote, soonest deadline first),
  then what is with the others, then the sent ones until a block holds them; closed proposals sit
  behind a "Show closed" button; and a read that failed says so, with "Try again". Each row says
  what it waits for from you (your signature, your vote) and when your signature sends; the title is
  a link, the groups are headings a screen reader can jump to, and a proposal whose clock has run
  out leaves "Needs you" on the device before the coordinator notices (#292).
- **The book can be read by period.** Month, quarter or year, walked back and forth, or all time;
  entries are placed by their creation date. The entry count and the "Settled out" and "Open" totals
  follow the chosen period (and the kind filter), the table shows only its rows, and the spreadsheet
  export carries the period's name as its period. Until now the period was only read off
  the data, and the totals ignored every filter. The picker speaks both languages.
- **The signing evidence names the payment it belongs to, and a sent payment points at its
  evidence.** The evidence list carried a transaction id and a digest and nothing a treasurer
  recognises; now each record that reached the chain shows the proposal with the same transaction
  id (its document and amount) with a link to it, and says when no proposal on this device matches.
  The sent proposal links to its evidence record, which is highlighted on arrival. The join happens
  on the screen, from what the device already reads; nothing new is recorded (#290 still owns
  recording who signed and which proposal). The link lands on Activity's evidence tab, where the
  menu leads, and the record is focused and tagged "This payment" on arrival.
- **A proposal closed without payment reads as closed in the book.** A refused, expired, cancelled
  or invalidated proposal sat in the ledger like any other line, with an outflow sign on an amount
  that never left. Its row is now muted, the amount carries no sign, the state is followed by "no
  payment", and a "Closed" filter shows only those lines. They were already outside both totals.
- **The payroll's actions sit above the table, and the registry fills lines in batch.** "From the
  registry", "Add line" and "Import CSV" moved from under the table to above it, in the order they
  are used. "From the registry" opens the people on record with a box each: the chosen ones become
  lines with name, address and memo filled, the value left to type, and someone already on the
  sheet is marked and skipped. Until now the key existed and no button used it: a treasurer with
  twelve people typed twelve lines through the picker of each row. Each line's memo field and
  remove button now carry a name with the line number for a screen reader (part of #299).
- **The CSV export works on the web, from the rows on screen, and is safe to open.** The button
  was "soon" on the web and, on the local build, downloaded a server file that ignored the period and
  the filters. The CSV is now built in the browser from the same rows as the XLSX, with the period
  and filters on screen, one row per payroll line, who proposed and approved, and all eight decimals.
  It opens cleanly in Excel: a UTF-8 marker for accents, the delimiter and decimal mark of the
  member's language, the entry's local date. A memo or a payee name that starts with "=", "+", "-"
  or "@" is written so a spreadsheet cannot run it as a formula (#301, #304).
- **A read that fails says why, and the people register no longer looks empty when it could not be
  read.** Every read in the app answered "nothing" for any failure, so a screen could not tell an
  empty list from a list it did not get, nor no network from access denied. The two read routines
  now leave the reason behind (no network, took too long, access refused, nothing there, server did
  not answer, unreadable answer), and a shared "could not read" state says it, with what still holds
  and "Try again", naming who was asked: the Konclave on this device, or the vault's server. The
  people register is the first screen to use it, keeps the people it already read when a refresh
  fails, and does not offer to register someone into a list it cannot see; the others follow one by
  one.
- **A payroll can start from a previous one.** Each past payroll at the foot of the screen gains
  "Start from this one": the sheet is filled with its lines (name, address, value, memo), each
  marked "copied, check address and amount" until its address is looked at, and nothing else comes
  along: the period and the approvals start fresh, and whether it fits the balance is asked again.
  A copied line whose person now has a different address in the registry says so. Typed lines are
  never replaced without a yes, and the sheet counts the copied lines still unchecked beside the
  button. A line whose address repeats an earlier line now says so. Until now a new payroll
  started empty every month, and an address retyped by hand is the riskiest moment in the product
  (#332).
- **Receive no longer says "No vault on this device" when the vault could not be read.** That sentence
  sent a member to re-import a vault they hold. A failed read is now said as such, with the reason
  and "Try again"; "no vault" is kept for when there really is none.
- **The proposals list's "could not read" state says why.** It now uses the shared state: the reason,
  who was asked, what still holds, and "Try again" that says when it is trying.
- **The signing evidence no longer reads "no ceremonies recorded yet" when the list could not be
  read, and a proposal no longer reads "no proposal" when it could not be read.** A failed read is
  said as such, with the reason and "Try again"; a proposal that was read and is not there still
  says so. A locked vault is neither: both screens wait for the passphrase and read once it is
  given (#320).

### Changed

- **The landing names the Windows installer as the `.exe`.** Its install dialog said `.msi`, and
  from the desktop's v0.17.0 no `.msi` is built (see the root changelog).

### Fixed

- **Desktop: the offline copy an earlier version left is removed.** On Windows, installing v0.16.0
  over v0.15.0 kept the app's browser profile, and with it the offline copy (a service worker) v0.15.0
  had saved there; the window then opened white, with nothing to click. The desktop app no longer
  keeps an offline copy, and on Windows the app itself removes the one an earlier version left,
  before its window opens (see Fixed in the root [CHANGELOG.md](https://github.com/deegalabs/konclave/blob/main/CHANGELOG.md)). The removal in the
  page, which this entry first described, never ran on Windows: the old copy kept serving the old
  page, so the new one never loaded. Checked on Windows with v0.17.0-rc.2, over an old profile: the
  app opened. Your vaults, shares and settings in that profile are not touched. If you renamed or
  moved the `EBWebView` folder to get the window back, do not delete it: the vaults saved on that
  computer are inside it, so rename it back. On the desktop and on the web, if the part of the app around the screens (its
  language, notifications or navigation) fails, it now shows the "something broke" screen with
  Reload, instead of a white page; a failing screen already did. The web keeps its offline copy and
  its "new version" banner.
- Desktop: "This device only" (in the create dialog and in Settings) opened the old ceremony that needs the local bridge, which the desktop app does not include yet (#212), so the vault could not be created or read. It is hidden on desktop until #212, and a desktop that had saved that choice now uses the Konclave-hosted coordinator (#664).
- Proposals: when the chain could not be read, every sent proposal was listed as "awaiting confirmation"; it now says the confirmation is unknown.
- Pay and Payroll: open proposals that had not been read counted as nothing reserved, so Propose could offer funds a colleague's proposal already held; an unread list now blocks Propose, like an unknown balance.
- One rule for "can this proposal still move": a proposal past its deadline on this device no longer holds funds against new payments or counts in the ledger's Open total, filter and column.
- Ledger: the lines of a refused or expired payroll showed an outflow sign, as if the money had left.
- Payroll copied from a previous one: a line whose address is not in this device's registry is flagged whatever its label says, and Propose waits for that line's own confirmation (leaving the field no longer counts).
- The payroll draft (addresses, amounts, memos) was one for every vault on the device and outlived the lock and the vault's removal; it is now per vault, cleared when the vault is removed and when the app opens on that vault locked (not when the tab is closed), and the payroll screen behind the lock overlay neither shows it nor writes it back.

- **A payment or payroll too large to be signed in one go failed only after everyone approved it
  (#821).** It can no longer be proposed. The app now says why when proposing it, or when sending one
  approved before the change, on the vault screen and on `/net` alike, and names the numbers: how
  many parts the payment needs and the most one payment can carry. A payroll is told to split into
  smaller payrolls (the cause can be its lines or the many small amounts the vault pays it from); a
  payment is told to send a smaller amount or split it into several payments. Needs the coordinator
  of this release to appear; until it is deployed, nothing changes.

- **A device the vault's server did not register for its seat now says so (#821).** That device
  cannot sign payments or vote until it is registered, and the only trace was in the browser
  console. The vault screen now shows a warning, with its own words when the seat is registered to
  another device. It clears once a registration lands.

- **A pasted Sapling address is called what it is.** Pasting a `zs1` address as a payment's
  recipient named it "Transparent address" beside its own "older shielded" chip. The row now says
  "Older shielded address", and a transparent one still says "Transparent address".

- **Propose stays closed for an address the vault cannot pay, and says why.** A pasted Sapling
  address, a transparent one on the web (where the coordinator pays only addresses with an Orchard
  receiver), or a saved beneficiary whose address is not one, left "Propose" open on the payment
  screen, and the coordinator refused it only after the click. The field now says what is wrong, once,
  and the button waits, by the same rule the payroll line uses. The browser reads the address's prefix;
  an address with the right prefix and a damaged checksum, or a u1 address with no Orchard receiver,
  is still refused only by the coordinator (#294).

- **A locked vault asks for its passphrase instead of saying it could not be read.** Opening
  Approvals on a protected vault after a reload said "Could not read the proposals", and the ledger
  showed an empty book: those screens read at once, before the shell had found the vault locked, and
  the refused read looked like a failure. Approvals, the ledger, Signers and Add funds now wait for
  the same unlock rule the shell uses, read nothing while the vault is locked, and read once the
  passphrase is given (#292).

- **The Dashboard loads in its own shape and says "Loading" once.** Until its first read landed
  it was one spinner in an empty page, and the layout jumped when the page replaced it; once the
  page was up, a reload of the desk still showed a spinner, and the movements and the balance each
  announced their loading, so a screen reader heard it twice. It now draws the vault's name, the
  desk, the movements and the balance as placeholders where they will be, and the word is heard
  once; a balance that is only syncing still says it on its own (#320).
- **Six sentences no longer promise more than the code does.** The two landing pages said the key
  "never leaves the device", and the signing panel said the share "never leaves this device"; a
  share does leave, sealed under the passphrase, inside the backup a member exports. Settings said
  the relay "sees only public material"; a signing request, with who the vault pays and how much,
  crosses it unsealed until every device in the vault has registered its key. Each sentence now
  says what happens, in both languages (#802).
- A passphrase change could drop an encrypted viewing key that did not open, a regression from #781 that was never released.
  The change is now refused and the vault is left as it was.
- **"Copied" is said only when the clipboard really took the text.** On Add funds (the vault's
  address and the payment link) and on the proof page (transaction ids), the copy button said
  "Copied" without waiting for the browser's answer, so a refused write (a page not in focus, a
  permission denied, an insecure context) still read as success, and a member could paste a stale
  clipboard value where they believed the address was. Both screens now wait for the write, say
  "Copied" only when it was confirmed, and otherwise say that it could not copy and to select the
  text by hand. The creation invite already did this (#313).
- **Moving between screens moves keyboard focus to the new screen's heading, and the tab says
  where you are.** The app replaces the content without reloading, so focus stayed on the link that
  was used or on the page body, and a screen-reader or keyboard user had no sign that the page had
  changed. On every route change focus now goes to the main heading, without scrolling the page
  away from the top, and the browser tab is named after it; the first load and a change made while
  a dialog is open are left alone (#662).
- **A vault can no longer be asked for with a quorum of 1.** The signing library refuses a quorum
  below 2. The main create screen already stopped at 2 (0.8.0), but the older `/net` and `/create`
  screens still offered 1, a configuration built by hand or by an older client still reached the
  ceremony, and when the library finally refused it, after every member had joined, the screen stayed
  on the roster with no message. Now one rule decides it, read by those screens and by the ceremony:
  their choice starts at 2, creating with an impossible quorum says so before anything is sent to the
  room, and a failure at the start of the ceremony is shown as a failed creation instead of
  disappearing. The local bridge, which the desktop app does not include yet (#212), refuses it up
  front too. Still open: the vault's server still registers a vault with a quorum of 1 when a client
  asks for one (#589).
- **The spreadsheet shows every amount to the zatoshi, and the book's totals are exact.** The XLSX
  formatted amounts with four decimals, so a small stipend (0.00001234 ZEC) read as 0.0000 in the
  accountant's copy, and the book on screen rounded each row and its totals to four places; and the
  screen's "Settled out" and "Open" totals added the decimal amounts as floating-point numbers, which
  drifts over dozens of eight-place entries. The workbook now carries eight decimals on every row,
  the total and the summary; the book's rows and totals show every place down to the zatoshi; and
  the totals are summed in whole zatoshi and formatted once. A test forbids the Ledger from adding
  amounts as floating point (#303).

- **The spreadsheet's "Open" total no longer counts refused or expired proposals.** The Summary
  sheet took as open everything that was not settled, so a refused, expired or invalidated proposal,
  whose money never left, was added to "Open", and the figure disagreed with the one the screen
  shows. The Movements sheet now carries an "Open" column (yes for a proposal still awaiting
  approval or ready to sign), the Summary's "Open" sums that column, and the screen's total, its
  filter and the export read one rule. The TOTAL row of the Movements sheet added every row,
  refused and expired ones included, so it agreed with neither summary total; it is now what
  moved plus what can still move, the two summary totals added together (#302).
- **Loading takes the shape of what is coming.** Signers, Pay, Payroll and Settings showed a generic
  spinner while they loaded; they now draw a placeholder in the shape of the content (a roster for
  the signers, label and field for a form, headed sections for Settings), so the content lands
  where the placeholder was; only the caption line, when it appears, takes a line of its own. On
  these four screens a screen reader hears the word once, from one live region, not once per grey
  block; the word also appears as a caption when the wait passes 400 ms, and the blocks keep an
  outline under forced colours (#320).
- **Payroll checks whether it fits the way Pay does, and both say when the funds are only
  confirming.** Pay subtracted what open proposals already hold before accepting an amount; Payroll
  read the raw spendable balance, so two payrolls against the same funds both validated and the
  second died at signing. Both screens now draw on one rule (free = spendable minus what open
  proposals hold), and Payroll shows the same arithmetic, naming who holds the money. And when the
  vault holds the amount but part of it is still confirming, both say so ("{confirming} ZEC is
  still confirming. Propose it once that lands") instead of "exceeds the vault balance". The
  block is read from one live region the button points at, so a screen reader hears it appear,
  change and clear; the "after" figure is labelled as free funds and shows a dash while a
  reservation or confirmations are the block (#293, #352).
- **The proposal screen shows the amount exactly.** The figure at the top of a proposal, each
  payroll line and the send confirmation were rounded to four places, so a payment of 0.00009 ZEC
  read 0.0001 while the fee and the total beside it were exact and the signing panel read 0.00009.
  They now show every place down to the zatoshi. The amount sent was never affected (#777).
- **The members popover on the vault home closes with Escape.** Hovering or focusing "N members"
  opens the roster and the quorum; a keyboard user who tabbed onto the link got the popover over
  the page and could only close it by moving focus away. It now opens on hover and on focus and
  closes on mouse leave, on blur and on Escape, and the small gap between the link and the popover
  no longer closes it on the way to it (#602).
- **The backup file's name no longer says which vault it is.** The export's contents reveal nothing
  without the passphrase, not even which vault the file belongs to, but the file was named after
  the vault, so a downloads folder, a synced drive, a mail attachment or a USB stick showed the
  vault's name to whoever saw the listing. The file is now `konclave-backup-<date>-<time>.konclave.json`
  from every screen that offers a backup; the date and time tell copies apart. Open the file in
  the app, or with the opener script, to see which vault it is (#587).
- **A device that only unlocks with the passkey is told when it still holds the viewing key
  unencrypted.** Since the viewing key started being encrypted on import, typing the passphrase
  encrypts a key an older import left in the clear, but the passkey cannot (it does not open what
  the key is encrypted under), so a member who only used the passkey kept the old record with
  nothing on screen saying so. The vault list now carries a short notice on that vault's card
  asking for the passphrase once on this device; typing it runs the same rewrite, and the notice
  goes away. The check reads only whether the field is present, never its value (#784).

- **The spreadsheet export says who proposed and who approved each movement.** The screen shows it
  on every row and the caption promises it is on record, but the XLSX carried neither, so the
  accountant's copy of the book could not say who authorised a payment. Two columns now carry the
  names, "Proposed by" and "Approved by", as the vault records them; a payroll's rows share them.
  When each approval was given is not recorded yet (#290), so the sheet does not pretend to know
  it (#302).
- **A payroll line with an older shielded (Sapling) address is refused on the line.** The vault
  pays current shielded (u1) receivers only; the payee picker said so under the field, but the
  line still counted as valid, the sheet composed, and the coordinator refused the whole payroll.
  The line now carries the problem itself ("older shielded (Sapling) address, ask for a u1
  address"), the sheet cannot be sent while it stands, and the picker no longer repeats the
  sentence under a payroll line. The note under the sheet now says why the button is off when a
  line is flagged, and each flagged line is marked invalid and linked to its own note, so a screen
  reader hears it on the line (#294).
- **The ledger's filter chips say which one is selected, and the groups have names.** A screen reader
  read "Mês" or "Liquidados" as plain buttons, with nothing to tell which was active and no group
  boundary between PERIOD, STATE and KIND; the selected chip's blue text also fell just under the
  contrast minimum in the light theme. Each chip now carries its pressed state, each row is a named
  group, the period name is announced when it changes, and the selected text is darker. Found by the
  accessibility pass on the period picker.
- **The money screens speak the member's words.** The memo label said "the coordinator" can read
  it; on screen that is "the vault's server" (the word stays in the docs and the trust panel). The
  block for an amount split across the vault's two shielded parts named "internal pools"; it now
  describes the split, in the same sentence whether the screen blocks it or the server refuses it,
  and no longer sends the member to "consolidate the vault", which no button does. "u1" is
  explained once per screen, where the address is shown or typed (on Payroll too, whose field said
  nothing), in one form, "starts with u1", and no longer on every line that mentions it (#127).
- **The book no longer stays on its loading skeleton when it could not be read.** A failed read is
  said as such, with the reason, who was asked and "Try again". On the web the reason is the one of
  the read the book actually makes, the vault's proposals; the first version asked for a route the
  web never reads, so the reason never showed (#320).
- **Four strings the money-copy pass left now speak the member's words too.** Receive's payment
  link no longer names its standard ("ZIP-321"), and its history is "Vault history", not "on-chain".
  The memo label on Pay was long enough to wrap on a phone; it is now just the label, and who can
  read the memo is said under the field. People explained the address as "u1…" in its warning and
  in its field; both now say "starts with u1", like the rest of the app (#799).
- **Vaults says when it could not read the vaults on this device.** The list is read from this
  browser's storage, and when that read failed the screen said "No vaults yet", which invites a
  member to create or import again over a vault that is still there. It now says the list could not
  be read, that a failed read deletes nothing, and not to create or import again until it reads,
  with "Try again". When the Konclave on this device answers and then cannot list its vaults, the
  screen says those are missing from the list, not deleted, above the vaults this browser keeps.
  On the web, where there is no such Konclave, nothing is said. A browser with no storage, or whose
  database will not open, is a failed read too: the list used to answer those as empty (#320).
- **The short-of-funds message says what to expect.** On a proposal and on the signing panel it
  said how much was missing and that signing waited for the funds, and nothing about the funds a
  member had just sent. It now says they count once the network mines them and can be spent after
  a few blocks, and that nothing is lost, in both languages (#710).
- **Every action that saves says so.** Saving or removing a person, renaming yourself, downloading or
  copying a backup, importing or removing a vault: each now ends in the same small notice the
  payment screens already use, naming the person or the vault, so a member who was not watching
  the list knows the write landed, and one that did not land says that instead: a removal the
  register refused names the person still on the list, and a backup download the browser refused
  keeps the export dialog open with "Copy" rather than announcing a file that never came. The
  export dialog closes on success, so the notice is the one signal on the page. A backup that is
  incomplete is not that success: the dialog stays open with the warning that the file restores the
  seat and not the vault, and no "Download started". The rename's own line, which vanished after two seconds, is gone, and the
  field empties with the new name as its placeholder. The passphrase change keeps its panel, which
  already says what happened and carries the export reminder. A screen reader hears each notice
  from a region that exists from the first paint, instead of a row inserted already filled, which
  many readers skip (#320).

### Known limits

- **A payroll is limited to a few lines (#821).** One payment can carry at most 6 parts in a vault of
  up to 31 devices (5 in a 32-seat vault), so a payroll of about 4 to 5 lines (4 when the vault pays
  from Orchard notes), about 3 to 4 in a 32-seat vault, and fewer when the vault pays from many small
  amounts. The app refuses a larger one when it is proposed and says how many parts it needs.

- **The fix for #599 cannot take back a copy already made, and it needs the passphrase.** A viewing
  key cannot be changed, so a copy taken before the rewrite stays valid for the life of the vault. Removing the
  field does not promise the browser has wiped the old bytes from its files on disk. Unlocking with a
  passkey does not rewrite the record, because a passkey does not open what the key is encrypted
  under: on a device that imported a backup, type the passphrase once for each vault. An extension or script running in the page while the vault is unlocked can still read the viewing key.
- **The payroll draft sits unencrypted in this browser's storage until it is cleared.** Addresses,
  amounts and memos typed on the payroll screen are kept on the device so a reload does not lose
  them, in the clear, until the vault is removed or the app opens on that vault locked. Closing the
  tab does not clear it.

## [0.16.0] 2026-10-30

### Security

These fixes reach a device when it runs this version. If the app says "New version available", press
Update once any signing in progress has finished. Your vault and your share stay on the device.

- **The app's side of the six signing fixes listed under Security in the root changelog.** The signing
  machine takes a signing request only from the device assembling the signature and does not let a
  second one replace the one in hand (#730); it checks each signature part on its own and names the
  signer of one that does not check out, with the new text `net.err.badShare` (#729); it holds the
  signing module's round handle and frees it as soon as the share is made, when a spend ends, when the
  device is re-armed and when the owner withdraws consent (#731); the signing demonstration and the
  share-repair demonstration pass the device's message to the module (#725); a new vault's sealed backup
  no longer carries the creation device key (#738); and a device checks its own name in the creation
  transcript, which runs on the devices that carry this build (#739).

### Added

- The proof screen lists two more mainnet transactions, the 21st and the 22nd: the first production send on the redeployed
  coordinator (block 3,527,232) and a send on the 0.15.0 coordinator (block 3,529,405). `docs/PROOF.md` carries the rows,
  and the counts in the documents say 22.
- **The app knows the NU7 network upgrade (block 3,543,405, about 6 November 2026).** The
  device accepts transactions built for it, in blocks of 25 seconds, and about 27 hours after its own
  estimate of the upgrade (between about 15 and 39 hours after the real one) it stops accepting
  transactions built for the previous one, which the network no longer mines. A pool crossing's
  expiry is read at the new scale of ZIP 318 (103,680 blocks after the upgrade, 34,560 before).
  Payments are paused around the upgrade rather than built for the wrong one, and after it a
  coordinator that is not updated yet refuses them.
- **A notice before the upgrade.** From about six hours before it until about a night after, the
  dashboard says that the network upgrades, that payments are paused for a while around it, and that
  nothing is lost and approvals stand. Until now a member learned it only when a payment was refused.
  The block number comes from the same table the device and the coordinator use, not from the app.

### Changed

- **The signing module reads a pool crossing's expiry at the scale of the network upgrade the transaction's
  header names, and reports the height of the last upgrade in its table.** A crossing's expiry (ZIP 318)
  is accepted only at the scale of that upgrade, so a header cannot borrow the other scale around the
  upgrade. The module is rebuilt (see the root changelog). The dashboard notice listed under Added
  reads the reported height.
- **The signing module in the web app is rebuilt on the stable NU7 crate line** (orchard 0.16.0, pczt
  0.10.0, zcash_primitives 0.31.0, and the crates that go with them; see the root changelog). The
  packaged module in the app is a new build of the same code against newer releases of those crates.
  What a member sees is unchanged, and the device's own recompute of the signature hash still matches
  the signer on the transactions it matched before.
- **The refusal around the upgrade says what is true in both cases.** Before it: payments are paused
  around the upgrade block, nothing was built, your vote stands and you will be asked to sign again
  after the upgrade. After it, if the coordinator is not updated yet: nothing was signed or sent, your
  vote stands until the proposal expires (72 hours), and you will be asked to sign again when the
  payment can be built. The refusal withdraws the signatures that were given, which "your approval
  stands" did not say. The old text promised a send as soon as the upgrade block was mined.

### Fixed

- **Small accessibility fixes on notices and the Receive screen.** The close button on a notice was
  smaller than a fingertip (now at least 24 by 24) and its label was English-only; "Copied" on the
  Receive screen was silent to a screen reader (now announced once, for either button); and a QR that
  could not be drawn left a blank square (now a sentence pointing to the address and the link). The
  rest of #320 (the app frame's live region and vault switcher) waits for the keyboard work on that
  file (#317, #662).
- **The proof page no longer offers a check that could not run.** Its "verify on-chain now" button
  asked an explorer's API, and the site's own security policy refused that request before it left,
  so pressing it always ended in "blocked", which reads as a broken claim. The button is gone; the
  page says how to check instead: the two explorer links on every transaction, and the
  `verify-proof.mjs` script for the whole list at once. A test now holds the page's network origins
  to the policy (#615).
- **The "page not found" and the crash screen now speak the member's language.** Both were
  English-only, with no way to translate them: a Portuguese member hit a dead link or a crashed
  screen and read it in the wrong language, at the worst moment. Both now read the dictionary; the
  crash screen reads it directly, without the rest of the app, so it still works when what crashed
  is the app itself (#318, part A).
- **The Members screen says when it could not read the list.** With the coordinator offline it
  drew an empty roster under "0 members", with no message and no way to retry, and every seat it
  did draw carried a "holds a share, votes" chip it had never checked. Now a list that was not read
  says so, says the vault and your share are still on this device, and offers "Try again"; the chip
  appears only on a list that was actually read (#315).
- **Import and export errors now appear in the member's language.** A wrong passphrase, a corrupt or
  incomplete file, a vault already on the device: each of those came straight from the storage layer,
  in English, on the screen of a member restoring the one copy of their seat. The storage layer now
  refuses with a code and the dialogs turn the code into a sentence from the dictionary, in
  Portuguese or English; the generic line stays as the fallback, and is still what a failure of
  the browser's own storage shows (#586).
- **An older shielded (Sapling) destination is refused, and the screens now say so.** The warning on
  the payment, payroll, people and recipient fields said such an address "works, but prefer a modern
  one", while the vault cannot pay it: the backend refuses a Sapling-only destination before any
  transaction is built. Every one of those strings now says the same true thing: this vault cannot
  pay an older shielded (Sapling) address; ask for a current shielded one (u1…). In the same pass the
  everyday screens stop naming pools and protocol terms: "Orchard" and "Sapling" read as "shielded"
  and "older shielded (Sapling)", and "sighash" as "signed digest (sighash)" (#127).
- **Closing a dialog that opened on a field returns focus to the button that opened it.** Remove,
  import and unlock a vault, the creation dialog, rotate passphrase and export all put focus in a
  field as they open; on close, focus fell to the page instead of the opener, because the dialog
  recorded where to return after the field had already taken focus. It now records the opener before
  any focus moves. The signing confirm and the lock overlay were not affected (#667).
- **The landing page and the loading placeholders read the dictionary.** The landing carried its
  own copy in both languages, outside the dictionary, so the test that keeps the two languages in
  step never saw it, and the loading placeholders announced "Loading" in English whatever the
  language. Nothing reads differently today; a sentence changed in one language can no longer be
  missed in the other, and a screen reader hears "Carregando" in Portuguese (#318, part B).
- **The spreadsheet export carries the transaction id and the memo, and exports what the screen
  shows.** The XLSX, the export meant for the accountant, had no txid column, so no row could be
  tied to the block explorer, and no memo; it ignored the state and kind filters, so a book
  filtered to settled payrolls exported everything, silently; an empty book produced a total that
  summed itself, which Excel opens with a circular-reference warning; and the file named the app as
  its author in the hidden document properties. Now every row carries its memo and its txid, linked
  to the public explorer; the export holds exactly the rows on screen, and its Summary names the
  active filter; an empty book exports zeros instead of formulas; and the hidden properties say
  nothing the Summary sheet does not. The CSV link still exports the whole book: it comes from the
  coordinator, which does not know the screen's filters (#302, with #301).

### Known limits

- The own-name check runs on the devices that carry this build.
- In the hidden properties of the spreadsheet export, the application is still named as Microsoft
  Excel. The library writes that line and the app cannot change it (#302).
- **The notice before the upgrade reads the chain tip the coordinator reports, and it goes away about
  14 hours after the upgrade even if the coordinator has not been updated by then.** It says nothing
  that depends on the update. A payment that moves funds between pools, built shortly before the
  upgrade, can keep its funds reserved by the network for weeks: "nothing is lost" is true, and "the
  funds are available again" is not promised.

- **The notice before the upgrade appears only on the dashboard, and only once the vault's balance has
  loaded.** The chain tip it reads comes with the balance answer, so a locked or protected vault that
  cannot be read yet, a read that failed, and the screens to propose or approve a payment show no
  notice. The refusal texts still apply there: a payment that the pause holds back is refused with its
  own sentence.
- **For some 15 to 39 hours after the upgrade a device can still warn that signing again could pay twice**
  about an earlier payment that the network already refuses. The device estimates the upgrade from its
  clock and stops accepting the old branch about 27 hours after that estimate; the coordinator, which
  sees the chain, already says the payment needs a new signature. A release that anchors the clock to
  the real time of the upgrade block shortens this.

## [0.15.0] 2026-10-26

### Fixed

- **An amount typed with a comma is accepted.** In Portuguese the payment screen refused `0,0005`
  and asked for a dot, although the Portuguese number format uses the comma. A comma used as
  the decimal point now reads as one, on the payment screen and in each payroll line, and the field
  keeps what was typed. The preview shows the amount as it will be proposed, and the dollar estimate
  under the amount no longer reads `0,5` as zero. An amount with two separators (`1.000,5`) is still
  refused rather than guessed, and so is a dot or a comma before exactly three digits when the
  whole part is not zero (`1.500` or `1,500`, which reads as 1.5 or as 1500), on the payment screen,
  in each payroll line and in a receive request: each refusal says what to type instead. `0.001` and
  `0,0005` are read as before. The amount in a receive request follows the
  same rule, so its link and QR code never carry more than 8 decimals.
- **Creating a vault no longer asks the coordinator for proposals it cannot have.** Every member got
  an error in the browser console during creation, because the list of payments was read before the
  vault was registered. It is read once the vault is registered.

## [0.14.0] 2026-10-23

### Changed

- **The device keeps the network upgrade a transaction was signed under (#638).** Its record of what
  it signed now stores the consensus branch it read in the transaction, beside the expiry, so a later
  upgrade is counted when it decides whether signing again could pay twice. Nothing changes until the
  next upgrade's row is added: an older record without a branch reads as NU6.3, which is true of
  every record that exists. When the earlier attempt is ended by an upgrade rather than by its own
  expiry, the confirm names the last block it can be mined in and when that is expected, and when
  the device has no turning point to give (a record that never stops counting) it says so instead of
  naming a time. Seven new texts (English and Portuguese), approved by the maintainer as written:
  `signing.againUntilEpoch`, `signing.againNoTime`, `error.needsNewSignature`,
  `error.fundsHeldUntil`, `error.upgradeHold`, `error.upgradeHoldCrossing` and
  `error.coordinatorNotUpdated`. The app words the coordinator's refusals by the `reason` it sends,
  also on `/net`, in both languages. None can appear yet.
- **The public roadmap is current as of 18 October 2026.** Step 1 says what is already measured
  (making one transaction's proof in a phone's browser, with the median times on three phones and a test anyone
  can run) and what is still to measure. The page no longer says a step starts only once the one before
  it is done: a step can start earlier, and the page says what each one waits on. The network upgrade
  (NU7, #638) is listed as current work outside the numbered order, and #567 carries its title as it
  reads on GitHub now.

### Fixed

- **The site names the 0.13.2 desktop pre-release.** The landing and the help named 0.13.1 after
  the 0.13.2 installers were published. The download buttons stay off until the desktop app is
  validated on each platform (#212).

## [0.13.2] 2026-10-17

### Fixed

- **Right after creating or joining a vault, the signing panel could stay on "Connecting".** A member
  who opened a payment on the same page, without reloading, saw "Connecting to the signing room" with
  no error, and the payment could not be signed on that device until the page was reloaded and the
  vault unlocked. The panel and the device's signer now ask the same question, whether the vault's
  share is unlocked here, so the creating device signs at once, as one that was unlocked does.
  Opening the vault from the list after a creation still asks for the passphrase once, as before
  (#696).

- **Any t of n devices can complete a send, without a fixed device starting the signing.** The
  signing used to be started by one fixed device of the vault, and when that device was not among
  the ones that signed, the others' signatures waited with no message. Now the device whose
  signature completes the quorum runs the send; a member who is present and has not signed never
  blocks it; the panel names the device that is sending; and once the payment is out, the panel says
  whose signature was not needed and the proposal whose vote was not needed. No member's share or
  funds were affected: it was a matter of a send not happening.

- **Add funds said nothing while it read the vault's history.** After the first load, the on-chain
  history refreshed without a sign, so "No transactions yet" read as an answer while a deposit was
  still on its way in. The history now shows when it is checking the network and when it last
  checked, on every refresh, and an empty list says a deposit can take a few minutes to appear.
- **Add funds showed an empty history while it could not read it.** The screen read the history
  behind the unlock prompt, where the read fails, and took the failure for an empty answer: a vault
  with transactions read "No transactions yet" until a later refresh, 20 to 40 seconds after the
  unlock. It now waits for the unlock and reads the moment it happens; a failed read keeps what the
  screen had, says it could not check, and is retried a few times over about 20 seconds. The
  dashboard took a failed read the same way for the list it checks payments against, and now reads
  it through the same rule.

- **Creating a vault looked frozen while it waited for the other members.** After a member protected
  their part, the screen showed one line of plain text until everyone had. It now says how many have
  saved and who is left ("1 of 3 saved. Waiting for: ana, bia."), with a small spinner beside it,
  and the same on the lab page.
- **Every backup of a vault downloaded under the same name.** A second copy replaced or shadowed the
  first. The file is now named after the vault and the date and time it was made, and carries no
  member's name.

- **A vault whose registration did not finish can be finished from its card.** If the coordinator did
  not answer, or did not accept the registration, at the end of creating a vault, the vault stayed
  without a deposit address and nothing on the device could finish it; answering "everyone saved" on
  the card only hid the warning. The card of such a vault now offers to finish registering it (after
  the same question about the members, or at once when this device already knew every member had
  saved), names the coordinator it will register with, and builds your backup copy in the same step.
  The question about a different coordinator applies only to vaults created from this version on,
  which are the ones that remember where they were created; older records cannot say. A vault made by an earlier version
  of the creation is still told to be recreated, not finished.

- **The site names the 0.13.1 desktop pre-release.** The landing and the help named 0.8.0, an older
  pre-release that predates the device's payment check. The version comes from one place, the latest
  published pre-release, and the help no longer calls it the latest version. The landing's download
  buttons stay off until the desktop app is validated on each platform (#212).

- **A device signs nothing in a transaction whose padding was never finished.** A coordinator that
  wanted to could have asked a device to sign a transaction whose padding spend still carried a
  dummy spending key, and the device would have taken that spend as its own: extra actions, a higher
  fee allowed for them, and a ceremony that fails when the signatures are applied, so nothing was
  sent; no key was exposed. The PCZT specification says a signer must refuse such a transaction. The
  device now does, before its share moves, and the signing screen says the transaction has a part a
  vault payment never has. The coordinators we run do not build one; we have no report that it
  happened, and we did not check. The rule is shared with the native signer (root CHANGELOG).

### Known limits

- **A vault sends under the new signing rule once every device that signs runs this version.** With
  an older app among the signers, a send can wait about four minutes and end with nothing sent;
  everyone then signs again, and reloading the older app's page brings the current one. When a send
  fails, devices on the other version (older or newer) do not take that device's withdrawal, and can
  sign again only when the signatures expire (ten minutes). Nothing is signed twice and nothing is at risk. The desktop app has
  no updater yet (#606).
- **If the device sending a payment closes after the signing has started**, the others wait: close
  the signing panel and open it again, then sign again. A started signing has no way to be called
  off yet (#284).
- **The `/net` page still starts its signing from the vault's first seat**, so there that seat must
  be present.

## [0.13.1] 2026-10-15

### Changed

- **A screen opened while the vault is busy keeps what it showed.** When the coordinator answers that
  the vault is busy for a moment (often a payment being sent), the dashboard keeps the last balance,
  the payment and payroll screens keep the last balance or, with none read yet, say a payment can be
  proposed once the vault is free, and the receive screen keeps its transactions; all of them update
  on their own. Before, such a screen could read "Wallet not connected" or block a payment until a
  reload.

### Fixed

- **A refused payment read as money to verify on the dashboard.** The movements table showed it with
  a minus sign and a "verify" link, as if it had left the vault. A payment that never went out now
  shows its state (refused, expired, awaiting) and no minus sign; only a payment that left shows the
  block it landed in, or that it is on its way.
- **The update banner named the version already running, and on a phone it sat under the bottom
  menu.** It now says which version replaces which, sits above the menu, and the page keeps room for
  it.
- **The version was only in Settings.** It is now in the app's frame (the side menu on a computer,
  the More menu on a phone) and on the landing page.

## [0.13.0] 2026-10-15

### Security

- **A device checks more of a transaction before it signs.** In earlier versions a device checked what
  a transaction pays (since 0.10.0) and not much else about it. A coordinator could build the
  approved payment with an expiry far in the future and keep the signed transaction to broadcast
  later; could set a fee above the network rule, within the ceiling the device allowed; and could ask
  the devices that approved a payment to sign a second, different transaction for it, so that both
  could go out. A device now refuses a transaction that expires outside the window its own clock
  allows, that is built for another network or transaction version, or whose fee is not exactly the
  network rule (ZIP 317). On this device, it refuses to sign a second transaction for the same
  approval without the explicit confirmation of the member who signs. We have no report that any of this
  was used; we did not check. What a member can notice: a device may refuse to sign with one of a
  few new messages, each saying what to check.
- **Creating or joining a vault needs an up-to-date app.** An app cached from before 0.12.0 could
  still create a vault the old way, the one the 0.12.0 notice describes, and the coordinator gave
  that vault an address. The app now sends, with every registration, a field that identifies the
  version of the app, so the coordinator can ask an outdated app to update; when it does, this app
  says so before a creation or a join starts, and asks to reload (or, on the desktop app, to install
  the latest release from the project's releases page). The coordinator does not refuse yet; a
  notice period comes before it does (Known limits).

### Changed

- **The signing panel shows the whole destination address and the network fee before you sign.** The
  address is no longer shortened, the fee and the total that leaves the vault are shown as the
  estimate they are, and the confirm repeats them. A payroll's fee appears once its lines are known.

### Known limits

- **Apps up to v0.12.0 cannot say they are out of date.** Once the coordinator asks for an
  up-to-date app, one of these creating or joining a vault may not finish: it may get no address, so
  nothing could be received into it, without the app saying why. Reloading the page brings the
  current app. The desktop app has no updater yet (#606): install the latest release by hand. The
  plan: the app side ships first, desktop installer included, and the coordinator asks only after a
  notice period.
- **The exact-fee check uses the network's current fee per action.** If the network lowers it (ZIP
  2009 proposes this at block 3,590,000), devices on this version would refuse honest payments until
  they update. Plan: a build that follows the network's fee by block height, out before block
  3,590,000. Status: planned, not started.
- **The `/net` page does not have the signer's newer checks**, nor a content check of its own; use
  the vault's own signing screen for payments.
- **A device that signed a payment does not answer a new attempt at that same payment until the page
  is reloaded.** Nothing is signed meanwhile; reload the page, then sign the new attempt.

## [0.12.0] 2026-10-12

### Security

- **Creating a vault now ends with a code every member reads to every other.** Before anything
  secret is exchanged, each device shows the same short code and the list of members; you read it
  with each person on the list (a call or in person) and confirm only if everyone reads back the same
  code. The invite is now a link (or a long code) with a PIN that is always required and travels
  separately. When what the devices announce does not add up, the ceremony stops and no vault is
  created. Vaults you already have keep working as before.

### Changed

- **A new vault's address appears once every member has saved their part.** Until then each device
  shows the vault without an address, so nobody can fund a vault one of its members does not hold.
  If a device was closed before that, the vault shows as "Not finished" in Your vaults: confirm with
  each member that they saved, then finish it there.
- **An invite link opens Your vaults with the invite already filled in.** You type your name and the
  PIN you received separately; the link is removed from the address bar once read. Old links that
  pointed elsewhere still work.
- **Every member now gives a name to create or join a vault.** The others read it when they compare
  the code, so a blank name can no longer leave someone unsure who is on the list. Two members with
  the same name are flagged at that step.

### Fixed

- **The vault's name now reaches every member.** The name the creator gives a new vault used to stay on
  the creator's device: the others saved it with a generic name, and the coordinator could record a
  generated one instead. Now every member sees the name on the code screen and saves the same one.
  Vaults that already exist keep the names they were saved with.
- **Clicking outside the create window, or pressing Esc, no longer throws a vault creation away.**
  Until you saved your part, those used to close the window and lose it, with no way back; now the
  window asks first ("Keep creating" is the default), and a reload asks too.
- **Closing the create window at the end opens the new vault.** It used to return to a list that did
  not show it until the page was reloaded; while the backup copy has not been taken, it asks first.

## [0.11.0] 2026-10-12

### Changed

- **The proof page lists the twentieth transaction, and the roadmap page says what the 2026-10-04
  release closed.** The new row is the first transaction made in production after the released engine went
  live on 2026-10-04 (`1c53fe50…`). The roadmap's first step no longer lists the coordinator defect
  that the 2026-10-04 release closed, and says the other one was narrowed and is still open.

### Fixed

- **A payment the group had signed could wait with nobody sending it.** The device whose signature
  completes the group's signatures is the one that sends. Each signature carries the time on its
  signer's clock, and a device dropped, without saying so, any signature dated even a second ahead of
  its own clock. When the first signer's clock ran fast, the member who signed last never saw the
  signatures complete, while the others waited for that member to send: nothing was sent and nothing
  said why. A signature also stayed counted after it expired, so signing the same payment again ten
  minutes later, with the signing screen still open, named no one to send either. Now, among devices
  whose clocks are within two minutes of each other, every device decides who sends from the room's
  order and the times the signatures carry, so they agree, including a device that opens the payment
  later: a signature dated up to two minutes ahead counts, and one further ahead is noted in the
  browser console; a signature expires at the same point on every device; an old one posted again
  does not come back; and after a payment names its sender, no other is named for ten minutes by the
  times the signatures carry, so a member who signs again while the send may still be running is not
  a second sender (a member whose clock runs up to two minutes fast can be named up to two minutes
  sooner, and that device then finds the payment sent). After those ten
  minutes the next signature names a sender, with the signatures still standing, however many members
  signed: before, once more members had signed than the vault needs, or a member signed again over
  their own standing signature, nobody was named again. Before asking for the send, the device checks
  whether the payment already went out. When the coordinator refuses because another device sent it,
  the screen shows it sent, where it used to show "Could not send: proposal is not ready to send" and
  withdraw every signature; when the proposal expired, was refused or lost an approval, the screen
  says which.
  Every open signing screen shows the payment as sent once it is, asking the coordinator one request
  at a time and nothing from a hidden tab. The screen says "Sign and send" only when this device's
  signature would name it the sender, says someone is sending only while a sender named in the last
  ten minutes may be, and keeps its count current as signatures expire; a signature the device
  ignores is noted in the browser console. Since 25 August; found on 3 October when a test send on
  staging stalled three times (#626). Every member of a vault needs this version: a device on the
  previous one still drops a signature from a fast clock.
- **The signing screen says what it knows when a send's outcome is unclear.** When the coordinator
  stops answering during a send, or answers that the payment may be on the network, the screen says
  it does not know, keeps the signatures, offers no retry, and says to check the book first and when
  the payment can be signed again; it used to call some of these a failure and offer to try again. A
  vote the coordinator could not take for a reason of its own is no longer called "no longer
  applies". The `/net` page reads a send's reply by the same rule.

### Known limits

- **A send whose outcome is unclear waits even when nothing went out.** The device that sent can
  sign the payment again only after a reload. The other members are not told the outcome is unclear;
  their screens show the payment sent once the coordinator records it.
- **Who sends can still stall in a few cases (#626, #334).** Closing the signing screen, or
  reloading, while a send waits leaves the payment waiting about ten minutes before a new signature
  can send it, and about twenty when the members' clocks are up to two minutes apart: a signature
  from the slower clock, given as soon as its button returns, can still fall inside the ten minutes
  measured on the faster one. A member who signs again from a second device whose clock is behind the
  first, or after setting the clock back, is ignored by every device until the button returns ten
  minutes later; the browser console says so. With clocks more than two minutes apart, a device drops
  the other's signature, as before this version, and with three or more members two devices can each
  believe they send. The coordinator refuses to send a payment it has recorded as sent, and the device
  that asks second sees it sent. A device that opens a payment after its room passed 512 messages
  reads only the latest ones and may decide differently from the others. The member whose clock runs
  fast should sign last.

## [0.10.0] 2026-10-04

### Security

- **A device checks the payment it signs against the transaction itself.** Before it adds its part
  of a signature, your device now reads each payment, the address it names, its memo and the network
  fee from the parts of the transaction its signature covers, compares them with what the group
  approved, and refuses on any difference, on a payment its recipient could not open, and on a fee
  above the network's standard fee for the transaction's size.
- **A device that refused a payment stays refused.** Nothing that arrives afterwards moves it to
  sign the refused transaction, and a part counts as signed only when the member device that
  assembles the signature announces it and the signature checks out on this device.
- **The vault's own address is the one this device recorded.** The device treats outputs that pay
  the vault itself as change, and takes that address from its own record of the vault, made when it
  was created or first opened. It refuses to sign while it has none. See Known limits for what that record still trusts.
- **The app signs only for the vault you opened,** and switching vaults from the side rail starts a
  new signer for the new vault.
- **Add funds, the dashboard and Settings show the address this device recorded.** Add funds warns
  when the coordinator answers with a different one, without showing that one, and shows no address
  when this device has none recorded. Importing a backup made before 30 August no longer takes its
  address or its payee book from the file, and refuses a file whose vault id is not its group key,
  whose sealed part is not a share, or whose vault secret is not 32 bytes. The offline backup
  checker (`scripts/open-export.mjs`) applies the same rules.

All five are live on the web with this change. If Konclave was already open, tap Update when it
says a new version is available, or close every Konclave tab and open it again: reloading one tab
keeps the version you had. The commit in the footer tells you which version you are running. On the
desktop they arrive with its next release. What each one closed, and since when, is in the
disclosure: https://forum.zcashcommunity.com/t/konclave-a-group-vault-on-zcash-frost/57218/21.

### Changed

- **The signing screen lists every payment and the fee.** While your device signs, it shows what
  it read from the transaction: each payment with its exact amount and the address it names, the
  change returning to the vault, and the network fee. An output is called change only when it pays
  the vault itself, and one that names no address and does not pay the vault is shown as such. It
  used to show only the first recipient, so a payroll showed one beneficiary of several.

### Fixed

- **The signing screen could judge a payment by another vault's balance.** The Sign button and the
  fee estimate read the balance, and the number of lines in a payroll, of whichever vault was
  selected in the browser, so with vaults open in two tabs they could follow the other one. They now
  read the vault being signed. Since 25 August.
- **A device that refused to sign showed an internal code.** The message read "Could not send:
  net.err.notApproved", with a Try again button under it, and a few minutes later it was replaced
  by the coordinator's own failure, inviting you to sign again. A refusal now says, in your
  language, that your device refused and why; stays on screen; shows what the device read from the
  transaction, when it could read it, so you can compare it with the proposal; and offers no Try
  again button, because a refusal is not a failed send. When the transaction does not match what
  was approved or what it claims to be, or carries a fee or a part it should not, the message says
  not to try again and to tell the other members. When the device could not load what was approved,
  or its own record of the vault, the refusal says so, says that the coordinator can cause that,
  and asks you to reload rather than to try again. A message the device ignores, while the real one
  may still come, is shown as a note beside the progress instead of as a refusal.

### Known limits

- **The /net page signs without this check.** It is an older signing screen, not tied to a proposal,
  so it has no approved payment to compare with and signs what it is given. Sign payments from the
  vault's desk, not from /net.
- **What your device compares the payment with still comes from the coordinator (#567).** Your
  device now knows what a transaction really pays, but the approved lines it compares against are
  fetched from the coordinator when it signs, and a vote is tied to the proposal, not to its exact
  content. A coordinator that changed a proposal after it was approved could still build a payment
  that matches the change. Until #567 is fixed, a payment the quorum signs is only as safe as the
  coordinator.
- **You decide on the proposal; your device reads the transaction afterwards.** The amount and
  recipient on the screen where you sign come from the proposal record. Your device's own reading
  appears once the signature is under way, and it refuses on its own if the transaction differs
  from what was approved; there is no pause to look at it first.
- **The fee limit grows with the size of the transaction, and the coordinator chooses the size.**
  The device refuses a fee above the network's standard fee for the transaction's actions, and
  refuses padding the coordinator signed itself. But the coordinator chooses how many parts of the
  transaction the vault is asked to sign, how many of the vault's notes to spend and how many
  pieces to split the change into, and each extra part can raise the standard fee by 0.00005 ZEC,
  paid to the network. Nothing on the device limits how many; today the only limit is the relay's
  cap on the size of one message.
- **Your device learned the vault's own receivers from the coordinator, once.** It uses them to
  tell the vault's change from a payment to someone else, and it keeps the first answer it got:
  when the vault was created, or the first time it opened the vault. A coordinator that was already
  compromised at that moment could have named an address of its own. The vault's address among them
  is also the one Add funds shows for deposits, so the same limit applies there.
- **A backup made before 30 August is only partly sealed.** Its vault id and group key sit outside
  the encryption, and Konclave checks them against each other but cannot check them against the
  share. After restoring an old backup, compare the vault fingerprint in Settings with another
  member's. Better, download a new backup and delete the old copies: an old file stays importable
  wherever it is kept. A backup made since 30 August seals all of it.

## [0.9.0] 2026-10-03

### Added

- **A roadmap in the docs.** Under Roadmap, the steps Konclave plans to take, in order, each with
  the GitHub issues where the work is tracked. Hover over an issue number, or reach it with the
  keyboard, to read its title; Escape closes it. On a phone the titles are listed under each step.
  The titles are kept with the page, so reading the roadmap sends nothing to GitHub until you open
  an issue. It is a plan, not a promise, and it carries no amounts.

### Changed

- **The signer in your browser is built on the published Zcash libraries.** pczt 0.9.3 and orchard
  0.15.5, the same releases as the coordinator's engine, in place of a July development snapshot
  (#120). Nothing changes on screen; the code that reads and signs a payment is now the released
  library.

### Fixed

- **The help page told you what to check on the signing screen, and neither version was a check.**
  It said to check the recipient there, and then, from 2 October, the amount. The coordinator
  builds what that screen shows, so neither is yet a check on the coordinator (#610), and a vote is
  not yet tied to the exact content of a proposal (#567). The help page now says that, until both
  are fixed, a payment the quorum signs is only as safe as the coordinator, and a new question in
  the FAQ says what that means. What to do: keep only small amounts in Konclave. It has not been
  independently audited, and #567 and #610 are still open.
- **The signing desk said you check the destination and the amount before signing.** What you
  confirm there is the payment as the proposal records it, and that is not yet a check on the
  coordinator (#567, #610). The note now says what you confirm.
- **The help page said the coordinator cannot spend, and that the safety of spending lies only in
  who signs.** The coordinator cannot move funds on its own, but it builds every transaction the
  quorum signs, and the devices that sign cannot yet check that it built what was approved. The
  help page now says so, and lists it as not guaranteed yet rather than under what is guaranteed.
- **The help page did not say what happens if our servers go down.** A new question in the FAQ
  does: no payment can be made while they are down, and if we lost a vault's data for good, only a
  member's backup made on a Private vault since 6 September 2026, while our coordinator was
  reachable, would still hold what a rebuild
  needs. The rebuild itself is not built yet (#214, #613).
- **The help page said the desktop app seals your part of the key under a key held in the system
  keychain.** It does not. The desktop app uses the same app code as the browser, in a native
  window, and keeps your part of the key the same way: encrypted under your passphrase, in the
  app's own storage. Keeping it in the system keychain is planned. Another line on the same page
  said the desktop seals it the way the local build does; it now says the same as this one.
- **The help page said the relay never learns who a payment pays.** That holds once every member
  has unlocked the vault on their device, which registers a public key of that device with the
  coordinator; until then the signing request crosses the relay unsealed. The help page now says
  so.
- **The help page said the desktop app can use your own coordinator or run with none.** It
  offers both, but it does not include the local orchestrator yet (#212), and its security policy
  most likely blocks a coordinator other than ours (#612). The help page now says which modes are
  not confirmed to work there.
- **The help page said each device checks the payment before it signs.** It shows the payment, and
  what it shows is not yet checked against what it signs (#610). The proof section and the dry-run
  note now say so.
- **The proof page said a device checked that a payment was the approved one before signing it.**
  The transaction it points to is the one where the device recognised the vault's own change, which
  the chain itself cannot show. What a device
  shows is not yet checked against what it signs (#610), and an approval is not yet tied to the
  exact content of the proposal (#567). The proof page, `docs/PROOF.md` and `docs/CLAIMS.md` now say
  so.
- **The roadmap said a signing device already checks recipients and amounts.** Step 0 now says
  that a signing device does not yet check what it shows against what it signs, nor the fee or the
  memos (#610), and the titles of #610 and #583 read as they do on GitHub. It no longer lists the
  server's engine among our defects: this release moves the coordinator onto the engine built from
  the code's main line (#120).
- **The proof page called two transactions the first on mainnet.** They were Konclave's first spend
  from the Ironwood pool and Konclave's first browser-signed broadcast, not the first on Zcash. The
  page and `docs/PROOF.md` now say so, and the README names the other projects that run FROST.
- **The landing named the previous desktop release.** It said v0.7.0 after v0.8.0 shipped. It now
  names v0.8.0, and the sentence reads the version from the same constant as the installer links,
  so the two cannot disagree.
- **The docs still named the previous desktop release.** The FAQ and the security page said v0.7.0
  after v0.8.0 shipped, because the landing was corrected and the docs were not. Both now read the
  version from one constant, and a test fails if the docs name any other.
- **Links in the docs were below the contrast WCAG asks for.** In the light theme, the blue of a
  link, of the label above each title and of the current section in the menu measured 3.9 to 4.4
  to 1, under 4.5 to 1. They now use the darker blue the app already uses on its own washes, and a
  test reads the colours from the stylesheet and measures them.

## [0.8.0] 2026-09-30

### Security

- **Changing your passphrase undid part of the check a device makes before it signs.** Each device
  keeps the address its vault uses for its own change, so that when it is asked to sign it can tell
  the vault's change from a payment to someone else. It is told that address once and refuses to be
  told again, so that a coordinator taken over later cannot label a stranger's output as change.
  Changing the passphrase on a device erased that record. The device did not refuse to sign because
  of it: the next screen that opened the vault found the record empty and took the coordinator's
  answer at that moment as the new one. So on that device the answer that counted was the
  coordinator's latest, not its first. A coordinator taken over at that moment could have named an
  address of its own as the vault's change, and the device would then have added its part to a
  payment that sends the leftover there, while its screen showed only the approved payment. That
  needed the coordinator to be compromised at the moment the record was refilled, on as many
  devices as the vault needs to sign. Changing the passphrase now replaces only the encryption and
  keeps everything else the device had recorded. Open since 2026-09-15, when the record was
  introduced, on devices where the passphrase was changed after that. A device that already changed
  it keeps the address it took afterwards, which is the right one unless the coordinator was
  compromised at that moment. We have no sign that it was used. Live on the web since 2026-09-30,
  and in desktop v0.8.0.

### Fixed

- **A password the app generated for you could be rated "fair".** About 3 in every 1,000 generated
  passwords had a character three times in a row, or a run like "defg", and the strength meter on
  the same screen marks both down. The password was still strong, but the screen said otherwise
  about a password it had just chosen. The app now keeps drawing until the meter rates the password
  strong, and the meter is unchanged.

- **The documentation described features that do not exist yet, and said the coordinator could not
  read what it can.** Member recovery and inheritance were listed as features; they are demos on a
  throwaway vault, and a lost seat cannot be rebuilt or replaced yet. A "quorum by value" was
  described that was never built. The coordinator was called blind, and payslip memos were said to
  be readable only by their recipient; in fact the coordinator holds each vault's viewing key and
  can read the balance, the payments, the amounts, the memos and the members' names, though it never
  holds anyone's part of the key and cannot spend. The docs also said votes were not authenticated,
  when every vote, proposal, payroll, rename and send is signed by the member's device and checked;
  and that a vault never dies from one lost seat, which is false in a 2 of 2. The docs, the landing
  screen and the payment screen now say what is true, including which desktop release is the latest,
  and that it is a pre-release that is not code-signed, with no Intel Mac build. The quorum on the
  web's create screen can no longer be set to 1, since the signing library refuses a quorum of 1
  when the vault's key is made. The older standalone `/net` and `/create` screens still offer it,
  and the coordinator still accepts it at registration (#589). The docs also gain a FAQ, a step-by-
  step guide to backing up your seat and one to restoring it on a new device, and a plain account of
  what to do when a seat is lost for good: create a new vault and move the funds with a signed
  payment while the remaining members still reach the quorum.

## [0.7.0] 2026-09-29

### Security

- **A device could be made to sign a payment other than the one on its screen.** Before it signs,
  each device works out for itself what the transaction is, and refuses a request that names a
  different one. In the second step of a signature the device receives a package from the member
  coordinating the round, and it checked the label on that package and not the package. The label
  and the contents travel as two separate things, and the signature is made over the contents. So
  the coordinating member, or anyone who took the coordinator's seat while it stood empty, could
  label a package with the approved payment and fill it with another, and an honest device would
  add its part to that other payment while its screen showed the approved one. Turning that into
  a payment still took a complete transaction spending the vault's funds, built with the vault's
  viewing key, which every member holds. This is the protection a group vault exists for, so it
  is the most serious fault recorded in this file. The device now hands the payment it worked
  out to the step that signs, and that step refuses a package made over anything else. There is
  no longer a way to ask for a signature without it. Open since the first signature made in a
  browser: the correction of 2026-08-27 closed the label and left the contents. Found on
  2026-09-29 by a review of our own claims, not by a report. We have no sign that it was used.
  Live on the web with this change, and on the desktop at its next release.

### Fixed

- **A refused vote or payroll named the wrong problem.** When the coordinator refused a vote because
  it carried a name that was not the seat which signed it, the screen said the vote no longer
  applied or conflicted with another. When it refused a payroll, for any reason at all, the screen
  said the address was not recognized. Both now say what was actually refused, and so does a name
  that is not on the vault's member list. It is the fault that was already fixed for the vote and
  then for the payment, left standing in the third place it lived.

- **Changing your own name failed on any vault with signed actions turned on.** The app signed
  votes, payments and sends, and never the rename, which the coordinator has required to be signed
  since early September. So the rename was refused every time, and the screen said only that it had
  failed. It is signed now, like the others, and the Members screen explains a refusal in the
  same words as the rest of the app.

- **The proof screen showed eight transactions when the record has nineteen.** The Proof screen and
  the in-app docs kept a list of their own, written when there were eight, and nothing tied it to
  the record in `docs/PROOF.md`, which went on growing. The screen now lists every transaction in
  the record, in the same order, and each one says how the key of its vault was made. That matters
  because the docs described the first payment as made with a key that was never whole, and its
  vault was one of six that a trusted dealer split, where the whole key existed on one machine at
  creation. The docs also still called a payment signed on two separate computers an open
  milestone, more than a month after it was made. Checking all of them from the screen now asks
  the public explorer for one at a time, since asking for nineteen at once gets some refused.

## [0.6.0] 2026-09-22

### Security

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

### Changed

- **Changing a vault's member list now needs the key that proves you can read the vault.** The list
  was already set once and never replaceable, which is what protected it; this closes the remaining
  sliver - the moments during a vault's creation before it is protected at all. Creating a vault is
  unaffected, because the list is claimed before the protection exists and the coordinator knows to
  allow that.

### Fixed

- **The payment screen offered money another proposal had already claimed.** The dashboard subtracts
  what open proposals are holding before saying the vault can pay; the payment screen did not, so it
  would accept an amount the dashboard had just said was impossible - and that payment could reach a
  quorum and then fail, or take the funds from the proposal that asked first. Two people proposing
  on the same day is not a corner case. Both screens now mean the same thing by "available".

- **Being blocked by a colleague's proposal now says so.** It used to read as "not enough", which is
  not true and sends you looking for money you have. It now shows the sum: what the vault holds,
  what is committed and to whose proposal, what is free right now - and that the funds come back
  when those are sent or refused. This is Konclave's own rule holding the money, not the network, so
  the screen says what is happening rather than implying the chain refused.

- **The payment screen never noticed that money had arrived.** It read the vault's balance once,
  when it opened, so anyone who got there a moment too early - a deposit still confirming, a
  payment still settling - was told they could not send and stayed told, however long they waited,
  until they thought to reload the page. Nothing on the screen suggested reloading. It now keeps
  looking, and the block lifts by itself.

- **The 25/50/75/Max buttons did nothing when the vault had nothing to send.** They looked
  available and answered a click with silence. They are now visibly unavailable, which is the
  honest version of the same information.

- **The balance card counted the same money twice.** Under a total of 0.0006 it said
  "+0.0006 confirming", which reads as 0.0012 - but the total already includes it. The plus sign
  is gone.

- **The dashboard called a payment confirmed while it was still waiting to be mined.** The green
  "confirmed" mark went up the moment a payment was broadcast, and it could never have been right:
  it read the proposal's own record, and that record has no way to learn that a block arrived. So
  the mark said confirmed for a payment sitting in the queue, on the page a treasurer uses to check
  the books. It now reads the vault's own transactions and says **confirmed with the block number**
  only when there is one, and **"sent, awaiting a block"** until then - and if it cannot tell, it
  says the lesser of the two rather than guessing. Being slow to call something confirmed costs
  nothing; being early tells someone their money arrived when it has not.

- **An open payment page asked the coordinator for news every eight seconds, forever.** It was
  waiting for a change to a sent payment that nothing was ever going to make, so the request
  repeated for as long as the page stayed open. Confirmation now comes from the transactions, which
  is where it lives.

## [0.5.0] 2026-09-21

### Fixed

- **When a passkey did not open a vault, the screen could not say which of four things happened.**
  It now says, in one calm sentence each: the passkey no longer matches this vault and should be
  removed and created again, this device cannot offer the shortcut at all, it did not answer, or it
  was not finished. The one that matters most is the first - it means the device answered and its
  key changed, which no amount of retrying fixes - and it was previously indistinguishable from
  pressing cancel. This is readable on the phone itself, which is the point: the shortcut is
  per device, so the device that fails is a phone, and a phone has no console.
- **Unlocking with a passkey could sit on "Waiting for this device" for a minute and then do
  nothing.** However it ended - the prompt never appeared, it was cancelled, the device's passkey no
  longer produces the same key - the button went quiet and the vault stayed locked, with nothing
  said either way. Failing was always meant to cost nothing and send the member to their passphrase;
  saying nothing at all does not do that, it reads as broken. It now waits a shorter and more
  honest time, and when it does not work it says so in one quiet line pointing at the passphrase
  field already on screen. The passphrase was never affected.
- **A member could be locked out of voting entirely, with no way back in.** Approving or refusing
  anything answered "this device could not prove it holds the seat", however many times the vault
  was unlocked, removed and imported again. The device registers itself with the coordinator the
  first time it can prove it holds its share, and that registration was happening only while a
  proposal was already open on screen - so a member who had not been through a signing ceremony
  before the vault started requiring signed votes could never register, and could never take part in
  the proposal that would have let them. Registering now happens when the vault is unlocked, which
  is the moment it is actually true, and a registration that fails now says so instead of passing in
  silence. Found on a live 2-of-3 vault where one of three members had been unable to approve
  anything for a fortnight.
