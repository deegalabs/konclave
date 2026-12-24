# Recovery and backup

> What can be lost, what restores it, and the exact procedures. Written after a live audit
> (2026-08-29) that proved the client export alone is not a complete backup.
>
> Update (2026-09-06): on a Private vault the export now carries the viewing key and the scan height
> (#447, #480); the gap remains for Open vaults and for moving a vault to another coordinator.

> **For a member, not an operator:** [IF_EVERY_SERVICE_DISAPPEARS.md](IF_EVERY_SERVICE_DISAPPEARS.md)
> answers what a group can still do, and with what, if the site, the coordinator and the relay are all
> gone, and marks what has been read against the code but not yet rehearsed.

## Where each secret lives (the trust boundary)

| Layer | Holds | On disk? | Can spend? |
|---|---|---|---|
| **Device** (browser) | the member's **FROST share**, sealed in IndexedDB (AES-GCM under a passphrase) | yes, ciphertext only | yes (a threshold of them) |
| **Helper volume** (`/data/vaults/<id>/`) | **view-only** material: `registration.json` (address + **UFVK** + account + quorum, and from 2026-10 the creation protocol the registering client declared and when the coordinator registered it), `wallet/` sync cache, `ceremonies.jsonl`, `proposals/`, `send-attempts/` (one record per real send attempt, plus `.expired-` trails: txid, expiry, no secret), `members.json`, `device-keys.json` | yes | **no** (never a share) |
| **Relay** | room messages it does not parse (public or sealed; a signing request goes unsealed until every seat has registered its device key, #63) | **no** (in-memory, 1h TTL) | no |

Two consequences follow from this table and drive everything below:

1. **Deleting a helper vault dir does not destroy what a rebuild needs if an ops backup of it
   exists (D), or if a member holds a backup made on a Private vault after #480 shipped
   (2026-09-06) while the coordinator was reachable**, which carries the viewing key and the scan height; with neither, the funds are
   lost (see "Why the share alone is not enough" below). Rebuilding from a member's backup alone has
   no tool yet (see "Open work"). The spend power is the share, which lives on devices; the helper
   never holds one (ADR-0006).
2. **A share alone cannot re-derive the vault's on-chain identity.** The address + UFVK are generated
   once, with randomness, at registration and stored only in `registration.json`.

## The complete recovery kit

Recovering a vault so a member can **sign again against the same on-chain address** needs the
member's **share export** — and, since #447 and #480, that export carries what it used to be missing:

| what a rebuild needs | where it comes from |
|---|---|
| the member's sealed share | the export |
| the vault's **address** and **UFVK** | the export (#447 — before that, only `registration.json`) |
| the **scan floor** (`birthday`) | the export (#480 — before that, nowhere the member had) |
| the quorum (`t`/`n`) | decoded from the share bundle itself |
| the change receiver | derivable from the UFVK |

The address travels in every v2 export; the viewing key and the scan floor only on a **Private**
vault. An Open vault cannot fetch its viewing key (the helper refuses it to a vault with no read
key), so its export restores the seat and not the vault. A viewing key goes into the export only
when it carries the vault's group key and derives the receivers the device recorded (#1225); one
that fails stays out, and the export is reported incomplete. An older vault whose record holds no
receivers is checked on the group key alone, and only the key the device already holds can go.

**What is still only on the helper**, and is correctly not in the export: `wallet_dir` (a path on the
helper's machine) and `account` (a uuid the helper's wallet database minted — a rebuild runs
`init-fvk` and gets a new one).

> **Why the scan floor is not optional.** A wallet rebuilt with the right viewing key but no
> birthday starts scanning at the CURRENT height and never sees a single note the vault already
> holds. There is no rescan. It does not look like a failure — it looks like an empty vault, and the
> UI tells the treasurer to add funds. That is #434, and until #480 the export did not carry the
> number even though the helper had it all along.

### Why the share alone is not enough (verified live)

The helper derives a vault's address + UFVK with `zcash-sign generate --ak <group_key>`
(`helper::derive_identity`), and that call is **non-deterministic**. Two runs with the same
`--ak` produce two different addresses/UFVKs. So re-registering a vault (even with the correct group
key and share) mints a **new** address. On-chain notes at the old address need the old UFVK (its
`nk`) to be detected and spent, so they are unrecoverable without the old `registration.json`, even
with a threshold of shares.

## Procedures

### A. Member lost their device (share recovery)

Precondition: the member kept their **share export** (file + passphrase), and the vault still exists
on the helper.

1. On the new device, open the app and **import** the export bundle, entering the passphrase.
2. The share is re-sealed in the new device's IndexedDB; the member resumes their seat and can
   approve/sign again.

Note: each member backs up **their own** share. Concentrating every member's export in one place
restores full control but defeats the single-person-proof property, so do not do it for a real
multi-party vault.

A member who leaves the group, rather than losing a device, keeps their seat: a seat cannot be
removed or replaced (#154). The group moves the money to a new vault instead:
[WHEN_A_MEMBER_LEAVES.md](WHEN_A_MEMBER_LEAVES.md).

### B. Helper volume lost or a vault dir deleted (identity recovery)

Precondition: an out-of-band backup of the vault's `registration.json` (see D).

1. Restore the vault dir (at least `registration.json`) to `/data/vaults/<id>/` on the volume.
2. Redeploy the helper so it reloads the registry from disk.
3. **Rebuild `wallet/` by hand, passing the recorded birthday.** This step used to read *"the helper
   re-syncs `wallet/` from chain"*. **It does not, and never did** (#434): `register_vault` returns
   as soon as it finds a `registration.json`, before any wallet init, and never checks that the
   wallet directory is still there. A restore that stops at step 2 leaves a vault whose reads fail.
   **If the restore also brought back `wallet/keys.toml`** (the backup in D keeps it, on purpose),
   `init-fvk` refuses the directory (it opens that file with `create_new`). Move `wallet/keys.toml`
   aside first and keep it: it holds the birthday.
   ```
   zcash-devtool wallet -w /data/vaults/<id>/wallet init-fvk \
     --name <id> --fvk <ufvk from registration.json> \
     --birthday <birthday from registration.json> \
     -s zec.rocks:443 --connection direct
   ```
   **The `--birthday` is not optional.** Without it `init-fvk` starts scanning from roughly the
   current height, and every note the vault already holds becomes invisible: the balance reads 0,
   the history reads empty, and there is no rescan command to undo it (`wallet reset` needs a seed,
   and these wallets are `init_without_mnemonic`). The number is in `registration.json` for vaults
   registered since #434, and in the old `wallet/keys.toml` if you still have it. **If you have
   neither, stop and ask before running `init-fvk`** - a wrong birthday is not recoverable in place.
4. Members recover their shares per procedure A if needed.

Without step 1, re-registration would produce a different address and orphan any funds. A coordinator
that creates no vaults (`creation_closed: true` under `client` in `/api/health`) refuses that
re-registration: to it, a vault with no `registration.json` and no `wallet/` is a new one. Restoring
the directory is then the only way back, and it works as written above.

### C. Reversible retirement of a vault (cleanup without deleting)

Used on 2026-08-29 to retire 21 disposable test vaults without destroying them.

- **Retire:** `mv /data/vaults/<id> /data/vaults/_retired/<id>` on the volume, then redeploy. The
  boot scan only reads top-level `<id>/registration.json`, so a retired vault becomes invisible to
  the helper but stays fully recoverable on the volume.
- **Restore:** `mv /data/vaults/_retired/<id> /data/vaults/<id>`, then redeploy. Identity comes back
  identical because `registration.json` moved with it.

### D. Ops backup of vault identities (the out-of-band half)

Pull a local copy of every vault's view-only metadata. Two files per vault are the identity, and both
are needed (the command below also takes `device-keys.json`, `read-key.json`, `members.json` and the
proposals, which procedures F, G and H restore from):

- **`registration.json`** - the irreplaceable part: the UFVK and the address, minted once with
  randomness and reproducible nowhere.
- **`wallet/keys.toml`** - two lines, one of which is the **birthday**. The rest of `wallet/` is a
  rebuildable cache and is excluded; this file is not, because rebuilding needs the number in it
  (procedure B) and there is no rescan if you get it wrong.

Since #444/#445 the helper also copies the birthday into `registration.json` on boot, so a vault
touched by a deploy after that carries it in both places. **Take `keys.toml` anyway**: the copy in
`registration.json` only exists for vaults the running helper has seen since that deploy, and a
backup should not depend on knowing which those are.

```
railway ssh 'cd /data/vaults && tar czf - --exclude=*/wallet/[!k]* --exclude=*/wallet.unpersisted-* --exclude=*/send-work . | base64 -w0' \
  | grep -E '^[A-Za-z0-9+/=]+$' | base64 -d | tar xzf - -C <local-backup-dir>
```

The backup leaves out each vault's `send-work` directory: it is working space for a send in progress, holds nothing to restore, and has no place in a copy that leaves the server.

**Verified 2026-09-06** by taking exactly this backup of the live volume: 8 vaults, every one with
its UFVK, address, quorum, network and birthday. Worth recording what the run showed, because the
table is the point of the exercise: the birthdays range from 3,453,936 to 3,467,365, so a rebuild
that guessed "recent" would have buried months of history on the older vaults - and one vault
(`13136015…`) is on **testnet**, with a birthday from a different chain entirely.

Store the result off the server. With this plus each member's share export, any vault is fully
recoverable.

### E. A payment is held as "not settled"

The coordinator keeps a record of every real send under `<vault>/send-attempts/<proposal>.json`
BEFORE the transaction is broadcast. While a proposal has one that is not settled, a new Send for it
is refused with "an earlier attempt to send this payment is not settled". The record of a send that
finished stays on disk for good, so a listing of that directory is not the list of held payments: the
boot log has that (`send records: held, vault <prefix> proposal <id>`, the first 20, with a record
the coordinator cannot read marked `UNREADABLE record`), and a record is held only while its proposal
is not `sent`. There is one record per real send attempt, including one whose broadcast errored.

The chain settles it, on its own:

- **Mined:** the proposal becomes `sent` with its txid, the next time someone presses Send for it, or
  the vault's proposals or ledger are read once the coordinator's wallet has synced past the
  transaction (a balance read, a history read, or a Send, syncs it; a read of the proposals does not). This matters
  because a held proposal can pass its own 72-hour deadline and read `expired`, and then nobody
  presses Send. A read looks at the wallet at most every 15 seconds per vault (the time of the last
  look is the file `<vault>/last_promote`), whatever it finds, and for as long as any payment is held.
- **Can no longer be mined** (its own `expiry_height` plus 10 blocks has passed, not mined): the
  record is moved aside as `<proposal>.expired-<unix>.json`, and the next Send for a proposal that is
  still `ready` goes on. A proposal that has meanwhile expired or been refused does not.

Do not create a replacement payment while one is held: the held transaction may still be mined, and
both would be paid.

What an operator can check without writing anything (read-only, as the volume rule requires):

1. `cat` the record. It holds the `txid` (and `reported_txid`, if the broadcast tool printed another)
   and the `expiry_height` the signed transaction carries. `0` means it never expires and is never
   cleared on its own.
2. Look the `txid` up in a block explorer. Mined: the payment is made. Not found: it may be in a
   mempool, or never have reached one.
3. Compare `expiry_height` with the chain tip. Past it by more than 10 and not mined: the next Send
   clears the record by itself.

These holds have no way out of their own and need a founder at the desk: a record with `expiry_height`
`0`; a coordinator whose wallet cannot be synced or read (the refusal is logged under the vault's
8-character prefix); a record that cannot be read (a half file, a bad txid); and a payment held past
its own deadline that is never mined. Moving or deleting a record is a decision for the founders, taken
after steps 1 to 3 show the transaction is not on the chain and cannot be mined; it is not a routine
procedure, because it is the one step that can allow a second payment.

A volume that cannot hard-link or sync a directory cannot hold records: the boot log says so
(`send records: ALERT this volume could not be shown able to hold them`) and every real send is refused before any device
is asked to sign.

Restoring an ops backup (D) taken before an attempt, or rolling the coordinator back to a build
without records, ignores or loses the record: the protection is gone for any proposal that had one.
Do not roll back, or restore over a vault, while a payment is held.

**Before any roll-back.** The build before this one ignores `send-attempts/`: for a proposal that is
`ready` and has a record, a Send on it builds and broadcasts a SECOND payment with the same approved
lines (a single-note vault is held by its wallet for the first payment's lifetime, which is a brake and
not a guarantee). So:

- Do not roll back if the boot log printed `send records: N held payment(s)` with N above zero, or if
  any `send-attempts/*.json` (not `.expired-`) belongs to a proposal that is not yet `sent`. Check each
  by hand first: a `ready` one is a money risk (a second payment), an `expired` or `refused` one is a
  ledger risk (a payment that was mined stays out of the ledger until the coordinator is rolled
  forward again).
- If a roll-back cannot be avoided with a payment held, start the older build WITHOUT
  `KONCLAVE_RELAY_BASES`: it then refuses every send (503) until the founders have resolved each held
  payment by hand, in the explorer.
- A roll-back also puts back what the older build did not have: its registration and read rules, and
  the unsealed signing request for a send nobody signed. Say so to the members.
- The other direction has the same hole: a send that was in flight on the older build when the
  container was replaced may have been broadcast with no record, and the new build would then offer a
  second payment for a proposal that still reads `ready`. Check the HTTP log for a send in flight
  before deploying, and before the first Send on the new build confirm, for each `ready` proposal,
  that no send was ever started on the older one: from the wallet's transaction list and the
  explorer, not only from the HTTP log, which may have rotated.

### F. A seat's registration is not its member's device

The coordinator keeps, for each seat, the device that holds it: the device's comms key, the seat, and
the Ed25519 key it signs governance writes with (`device-keys.json`, one record per device). Once a
record holds a seat and a key it does not change by itself, so a record that is WRONG stays wrong
until an operator replaces it. (Before this rule a member's device put it right the next time it
unlocked; that is the one thing that no longer happens.)

Here "the founders" are the people who run the coordinator (the Konclave team, for the hosted one);
the app calls them "the people who run your vault's coordinator".

1. The member tells the group, out of band, that their seat does not sign.
2. The member reads their own three values from THEIR device: the comms key, the seat, the write key. The
   device computes them from its share. From 0.27.0 the app shows them in Settings, under "Keys and
   spare copy", in the block "This device's record for your seat", once the vault is unlocked with its
   passphrase (a passkey unlock does not show them). An older app shows them nowhere, and the founders
   should not go on to step 4 on the strength of a record that merely looks odd. Values typed by hand
   or sent in a message can still be someone else's, so how the member gives them matters as much as
   what they say (step 3). (A script the member runs on their own export, on their own machine, to derive
   the three values is still a follow-up.)
3. The founders compare them with the record, read-only (`cat` the file; the record is the one for
   that seat). Only if they differ and the member is who they say, go on. The values reach you read
   out or sent, which is the only way they can, so what counts is whether you can tell the member
   themselves gave them. A pasted or forwarded message alone does not show that, and if you cannot
   tell, stop here.
4. **Replace the record, do not remove it.** Removing it leaves the seat unregistered until the
   member next unlocks, and in that gap anyone with the read key can register the seat first and
   freeze the wrong key again. Build the replacement ON YOUR OWN MACHINE from a copy of the file (the
   coordinator's image has no `jq`), with the one record changed, in a file named `edited`; write it
   out with `jq -c . edited > new` and check `new` there. `jq . new` is NOT a check: it passes an empty
   file, `[]`, `{}` and `null`, and `[]` or a record with no seat or write key OPENS the vault to
   unsigned writes, and on an open vault approvals recorded without a signature count again (#575).
   Nor is a filter alone: a byte-order mark, two documents in one file, a key named twice, a seat
   written `2.0` or above 65535, or a `fee_from` that is not a whole number pass a `jq` filter and make
   the coordinator read the registry as unreadable (procedure G). Run the form check and the content
   check of the variant below (its step 5, with `S` the seat of the record you replace), which must
   pass, and `diff <(jq -S . old) <(jq -S . new)`, which must show only that record. If the
   member's comms key is already on file in a record with no seat and no write key (an older app
   registered it for sealing only), the content check refuses the repeated key: give THAT record the
   seat and the write key and remove the wrong one, and the diff then shows both records. Put it
   on the volume under a temporary name in the same directory, give it the owner and mode the
   coordinator reads (`chown konclave:konclave`, `chmod 644`), confirm the `sha256sum` of the
   temporary file there is the `sha256sum` of `new` on your machine (so the file going live is the one
   you checked), and `mv -T` it over the old one in a single step (`-T` refuses a directory). A file that does not parse freezes the whole vault (procedure G),
   so the check is not optional.
5. Read the file again (`cat`) and confirm it is the replacement. Do the `mv` when no member is
   unlocking: the coordinator replaces this file when a device registers, and a registration that
   races the `mv` can put the old record back. Tell the members first. Never remove `read-key.json` or
   `device-keys.json` to replace it (see H): replace it with `mv -T`, so there is no instant without it.
6. The member unlocks once more: the same registration now matches and changes nothing.

This is a deliberate act of the founders, at the desk, on a volume sessions treat as read-only; it is
not a routine procedure.

#### F, variant: a seat with no record

The case above is a record that is WRONG. A seat can also have NO record: the member's device never
registered it. This variant is for a vault registered before seat certificates (`registration.json`
with no `cp`, or `cp` below 3); a vault created under protocol 3 takes its seats from the
certificates, and its registry is not edited by hand.

1. **The member unlocks first.** A seat with no record is still first come: the member's device
   registers it on unlock, and nothing on the volume changes by hand. The founders then read the
   record for that seat (`cat`) and compare it with the member's values, as in F steps 2 and 3. If it
   matches, stop here. Go on only if the device's registration fails, and find out why first: the
   coordinator refuses a registration for, among other reasons, a malformed key or proof, a seat out
   of range, a record that conflicts, a missing read key (401) or a file it cannot write (500), and
   editing the registry fixes none of these. If it answers 503 because it cannot read the registry,
   that is procedure G; because it cannot read the read-key file, procedure H. Not this one. If a record for that seat appeared and it is
   NOT the member's, this is the case above, not this one.
2. **Say what the edit turns on before doing it.** On a vault where no record holds both a seat and a
   write key, the coordinator accepts governance writes (approve, refuse, propose, send, rename)
   without a signature. The first record that holds both turns the check on. From then on a write
   from a seat with no record is refused until that seat's member unlocks and registers, and the
   approvals and refusals recorded without a signature on a proposal that is not yet sent or refused
   stop counting: those members vote again, signed, after they register. Tell the members before the
   edit, not after.
3. **Do not go past this step without the member's three values read from their device** (the comms
   key, the seat, the write key; from 0.27.0 the app shows them, see F step 2). They reach you read
   out or sent, and a seat given the wrong keys stays given until procedure F replaces it, so go on
   only when you can tell the member themselves gave them (F step 3). A pasted message alone does not
   show that.
4. **Build the new file with `jq`, not by hand,** ON YOUR OWN MACHINE, from a copy of the old one
   named `old` (if the vault has no `device-keys.json`, make it with `printf '[]' > old`). First check
   that `old` is a file the coordinator reads as the same list `jq` does; if this does not exit 0,
   stop and read it by hand (a file the coordinator cannot read is procedure G):

   ```
   test "$(head -c1 old)" = '[' && jq -e -s 'length == 1 and (.[0] | type == "array"
     and (all(.[]; type == "string") or all(.[]; type == "object")))' old >/dev/null \
     && { jq -cj . old | cmp -s - old || jq -c . old | cmp -s - old; }
   ```

   The last part compares the file with the compact form `jq` writes back, with or without a final
   newline: a key named twice (where `jq` keeps the last value and the coordinator refuses the file),
   bytes that are not UTF-8, or a seat written `01` change on the way through and fail it.

   The command
   writes the member's record and nothing else: it gives the seat and the write key to a record that
   holds the member's comms key with no seat and no write key (what the device itself would have done),
   and otherwise adds the record. An old flat file, a list of comms keys, becomes a list of records,
   each holding one comms key, which is how the coordinator reads it. Set `S` to the seat:

   ```
   jq -c --argjson s S --arg c "<comms>" --arg w "<write>" '
     map(if type == "string" then {comms: .} else . end)
     | if any(.[]; .comms == $c and .seat == null and .write == null)
       then map(if .comms == $c and .seat == null and .write == null then . + {seat: $s, write: $w} else . end)
       else . + [{comms: $c, seat: $s, write: $w}] end' old > new
   ```

5. **Check it, with these checks and not the ones of F step 4,** whose diff "must show only that
   record" does not describe an added one. First the form, which `jq -e` alone does not check: a
   byte-order mark, two documents in one file, a key named twice or a seat written `2.0` all pass a
   `jq` filter and make the coordinator read the registry as unreadable (procedure G). It must exit 0:

   ```
   test "$(head -c1 new)" = '[' && jq -e -s 'length == 1' new >/dev/null && jq -c . new | cmp - new
   ```

   Then the content. Set `N` to the vault's `total` from `registration.json` (32 when it is 0). The
   new file holds at most 32 records; every record is a comms key, or a comms key with a seat in
   1..=N written as a whole number and a write key, all as 64 lower-case hex and nothing after them; a `fee_from`, if any, is a whole number
   that fits 32 bits; no comms key, seat or
   write key is named twice; and seat S is named exactly once:

   ```
   jq -e --argjson n N --argjson s S 'type == "array" and length > 0 and length <= 32
     and all(.[]; (.comms | type == "string" and test("\\A[0-9a-f]{64}\\z"))
       and ((.seat == null and .write == null)
         or ((.seat | tojson | test("\\A[0-9]+\\z")) and .seat >= 1 and .seat <= $n
             and (.write | type == "string" and test("\\A[0-9a-f]{64}\\z"))))
       and (.fee_from == null
         or ((.fee_from | tojson | test("\\A[0-9]+\\z")) and .fee_from <= 4294967295)))
     and ([.[].comms] | length == (unique | length))
     and ([.[] | select(.seat != null) | .seat] | length == (unique | length))
     and ([.[] | select(.write != null) | .write] | length == (unique | length))
     and ([.[] | select(.seat == $s)] | length == 1)' new
   ```

   Then compare it with the old file: the old one is one document and named no seat S, the new one
   has exactly one record the old one lacked and it is seat S, and every old record is still there
   unchanged, except a record with the same comms key and no seat when step 4 filled it in:

   ```
   jq -e --argjson s S --slurpfile old old '($old | length == 1)
     and ($old[0] | map(if type == "string" then {comms: .} else . end)) as $o
     | ($o | all(.[]; .seat != $s))
       and ((. - $o) | length == 1 and .[0].seat == $s)
       and (($o - .) as $gone
         | (($gone | length) == 0 and length == ($o | length) + 1)
           or (($gone | length) == 1 and $gone[0].seat == null and $gone[0].write == null
               and $gone[0].comms == ((. - $o)[0].comms) and length == ($o | length)))' new
   ```

   Each of the two must exit 0 and print a single `true`. If any check fails, or the old file already
   names a seat twice, read it by hand and do not edit. `jq` cannot tell whether a key is a usable
   point. A comms key that is not makes the coordinator refuse the vault's sealed sends and its
   viewing key (procedure G2). A write key that is not refuses that seat's writes (every write, while
   it is the only seat on record), and the member's device cannot replace it: procedure F again.
6. Put it on the volume as in F steps 4 and 5 (temporary name in the same directory,
   `chown konclave:konclave`, `chmod 644`, no member unlocking). Just before the `mv -T`, confirm the
   live `device-keys.json` is still byte for byte the copy `old` was taken from (`sha256sum` on both
   sides; if the vault had no `device-keys.json`, confirm there is still none): if it changed, a device
   registered in the meantime, and the edit would overwrite it; start again from step 1. Confirm too
   that the temporary file on the volume has the `sha256sum` of the `new` you checked. Read the file
   again after the `mv`.
7. The member unlocks once more and the registration is accepted. A 409 means the values on file are
   not the device's: stop, this is procedure F. Only the device's reports (`fee_from`) may change.

### G. The device registry is unreadable

`device-keys.json` that exists and does not read (zero bytes, half a document, garbage, a directory, a
permission the coordinator lacks) makes the coordinator refuse governance writes for that vault, the
viewing key and sealed sends (503, "this vault's device list cannot be read ..."), and the boot log
says so (`device registries: UNREADABLE, vault <prefix>`). It does not read the file as "no devices",
and no registration rewrites it. Reading the vault keeps working. What stops until it is restored:
votes, proposals, renames and sends (503), the viewing key (so a member's backup export, which asks
for it, leaves without one: take it again afterwards), and the sealing of a signing request.

Two ways out, a decision for the founders:

- **Restore the file from the ops backup (D)**, which includes `device-keys.json`. Check it first, on
  your own machine (a bare "it parses" passes `[]`, which opens the vault). Write it out with
  `jq -c . <backup> > new`, run the form check of the F variant's step 5 on `new`, then this content
  check, which is the variant's without the clause about one seat, and reads an old flat file too
  (set `N` as there); it must exit 0 and print `true`:

  ```
  jq -e --argjson n N 'map(if type == "string" then {comms: .} else . end)
    | type == "array" and length > 0 and length <= 32
    and all(.[]; (.comms | type == "string" and test("\\A[0-9a-f]{64}\\z"))
      and ((.seat == null and .write == null)
        or ((.seat | tojson | test("\\A[0-9]+\\z")) and .seat >= 1 and .seat <= $n
            and (.write | type == "string" and test("\\A[0-9a-f]{64}\\z"))))
      and (.fee_from == null
        or ((.fee_from | tojson | test("\\A[0-9]+\\z")) and .fee_from <= 4294967295)))
    and ([.[].comms] | length == (unique | length))
    and ([.[] | select(.seat != null) | .seat] | length == (unique | length))
    and ([.[] | select(.write != null) | .write] | length == (unique | length))' new
  ```

  There is no old file to compare with (the live one is the one that does not read), so read
  `jq -S . new` record by record and confirm each seat's record with that seat's member. This keeps
  every seat's registration.
- **Set the file aside.** The vault then has no registry: it is open to unsigned governance writes
  again (ADR-0011 D5) until the members unlock and register, and until then anyone with the read key
  can register a seat first. Do this only when no backup exists, and say so to the members.

Setting the file aside has two more effects: an UNSIGNED send from a vault whose devices are not all
registered answers 409 ("this vault still has members whose devices are not registered ...") until they
register (a send a seat signs still goes through),
and the viewing key is served in clear text again (to a holder of the read key) until a device registers.

Take the same care as in F: build and check the replacement on your own machine, put it on the volume
under a temporary name, `chown` and `chmod`, then `mv -T`.

### G2. A device list holds a key that is not a key

The boot log says `device registries: NOT A KEY, vault <prefix>, <n> entry(ies)`. `device-keys.json`
reads, but one or more of its comms keys cannot be sealed to (not 64 hex digits, not hex at all, or a
key of small order). The coordinator keeps the entry on purpose: taking it out would lower the number
of registered devices below the seats, and a send a seat signs would then go out UNSEALED. So the
vault's sealed sends are refused (409, "this vault's device list holds a key that cannot be used ..."),
before anything is built, and the viewing key is refused too (it is sealed to the same list). Reading
and voting keep working.

The way out is a decision for the founders, at the desk:

1. Find the entry, read-only: `jq -r '.[] | [.comms, (.seat // "-"), (.write // "-")] | @tsv'
   device-keys.json` (an old flat file is a list of strings: `jq -r '.[]'`). The bad one is the comms key
   that is not 64 hex digits.
2. **An entry with no seat and no write key** (a device that registered for sealing and nothing else,
   or a flat string) is safe to remove: it protects nothing and no member's seat depends on it. An entry
   that holds a seat or a write key is NOT: that is procedure F, and removing it would open the vault to
   unsigned writes.
3. Build the replacement on your own machine from a copy named `old`, with that one entry removed,
   written out with `jq -c` to `new`. Check it with the form check of the F variant's step 5 and the
   content check of procedure G (no seat changes, so it has no clause about one), and
   `diff <(jq -S 'map(if type == "string" then {comms: .} else . end)' old) <(jq -S
   'map(if type == "string" then {comms: .} else . end)' new)`, which must show only the removed
   entry. If it was the only entry, `new` is `[]` and the content check refuses it: that is right
   here, since with no record holding a seat and a write key the vault was already open to unsigned
   writes, so check only that `new` is exactly `[]` (`printf '[]\n' | cmp - new`). Put it on the
   volume under a temporary name, `chown`/`chmod`, confirm its `sha256sum` is that of `new`, and
   `mv -T` it over the old one when no member is unlocking.
4. Restart is not needed. Read the file again, ask a member to try the send, and check the next boot
   line says the vault is no longer listed.

A member's device registers its own comms key again the next time it unlocks, so a removed entry that
belonged to a real device comes back correct.

### H. A vault's read key file is unreadable

`read-key.json` that exists and is not a key (zero bytes, half a document, `null`, an empty or blank
string, a directory, a permission the coordinator lacks) makes the coordinator refuse every private
read of that vault (balance, transactions, ceremonies, proposals, ledger, members and the viewing key),
with or without a token, and the boot log says so (`read keys: UNREADABLE, vault <prefix>`). The vault's
public metadata (`GET /api/vault`) stays open by design. The file is not read as "no key", which would
open the reads, the registration of a device and the replacement of the key to anyone holding only
the vault id. The members see an EMPTY vault, not an error: no balance and no proposals.

- **Restore the file from the ops backup (D)**, which includes it. Check it first, on your own
  machine. A vault registered before creation protocol 3 holds a string; a newer one holds an object,
  `{"v":1,"state":"closed"}` or `{"v":1,"state":"pinned","read_key_sha256":"<64 hex>"}`. This check
  accepts either form:

  ```sh
  { test "$(head -c1 read-key.json)" = '"' || test "$(head -c1 read-key.json)" = '{'; } &&
    jq -e -s 'length == 1 and (.[0] | if type == "string" then test("^[^\\s]+$")
      else (type == "object" and .v == 1 and (.state == "closed" or (.state == "pinned"
      and (.read_key_sha256 | type == "string" and test("\\A[0-9a-f]{64}\\z"))))) end)' read-key.json
  ```

  Then check that the form matches the vault's creation protocol, from the `registration.json` in the
  same directory (a string on a newer vault, or an object on an older one, is read as unreadable):

  ```sh
  jq -e -n --slurpfile r registration.json --slurpfile k read-key.json \
    '(($r[0].cp // 0) >= 3) == ($k[0] | type == "object")'
  ```

  The coordinator writes the version as `1`; a hand-edited `1.0` passes these checks and is still
  refused. A plain `jq .` passes an empty string, `null` and a blank
  one, and a bare `jq -e` passes a file with a byte-order mark, two strings, or `null` followed by a
  string, which the coordinator refuses. Put it in place with `mv -T`, as in F.
- **Without a backup there is no clean way out.** Do not remove the file: a vault registered before
  creation protocol 3 ([ADR-0012](adr/0012-seat-certificates.md)) then reads as unprotected, and a
  newer one stops answering its reads. Putting back a random 64-hex value keeps the reads closed, but no member's device
  holds it, so the members still cannot read, and there is no tool to give them a key. Decide with
  the members, and tell them.

### I. A registration that could not be recorded (503 `registration_not_persisted` / `registration_cleanup_failed` / `vault_unreadable`)

Until this fix the coordinator answered a registration with an address even when it could not write
the vault's `registration.json`: the vault was served from memory and, at the next restart, no longer
found. The identity is minted at random and cannot be derived again, so its address was gone from the
coordinator and its viewing key stayed, on the coordinator, only in the `wallet/` directory, which
nothing read. A registration whose write fails is now refused, and nothing is served.

**While the coordinator creates no vaults** (`creation_closed: true` under `client` in `/api/health`), a
first registration is refused before any of this, with `403` and `code: "creation_closed"`, and leaves
nothing on the volume. Where this section says that a new registration is accepted or can be tried
again, that holds only on a coordinator that creates vaults.

- **`503 registration_not_persisted`**: the identity was created, its record could not be written, and
  the wallet directory the attempt created was renamed to `<id>/wallet.unpersisted-<unix>`. Nothing was
  served, stored or lost, and nothing was deleted. The volume is the thing to look at: a full or
  read-only volume is the usual cause. **When it is healthy, the coordinator accepts a new registration
  of the same vault and gives it a NEW address**, which is correct: the first one never left the
  coordinator. (The app has no retry for it, see the coordinator's Known limits.)
- **`503 registration_cleanup_failed`**: an operator has to act before another attempt can work, and
  nothing is touched by the coordinator. Three causes, each with its own log line naming the vault by its
  8-character prefix: the wallet directory of a failed attempt could not be set aside (whether the
  record write or the engine failed); the vault already has three `wallet.unpersisted-*` directories
  from earlier attempts; and a `wallet/` is in place with no `registration.json`. The engine refuses a
  wallet directory that already holds a `keys.toml`, so no further attempt would succeed while one is there.
- **`503 vault_unreadable` on a registration**: a record of the vault is in place and cannot be read (its
  `registration.json`, its read key or its pin), whether or not the coordinator creates vaults. The request
  writes no log line that names the vault or the cause; the boot log lists an unreadable registration. While the coordinator creates
  no vaults, two more causes, each with a log line naming the vault by its prefix: records of the vault are
  in place with no `registration.json` (a `wallet/` included), or the vault is served from memory and its
  directory is not on the volume. Nothing is touched in any of them. The member reads that the coordinator cannot read this vault's records right now.
- **What the operator does.** Look first, over ssh, with `ls -la /data/vaults/<prefix>*/`, and read the
  log line of the attempt.
  - **Only `wallet.unpersisted-*` directories, no `wallet/` and no `registration.json`**: nothing a
    member could have been told about. Move them aside (`mv /data/vaults/<id>/wallet.unpersisted-<unix>
    /data/vaults/_retired/<id>-<unix>`, as in C) and the registration can be tried again.
  - **A `wallet/` with no `registration.json` may be a vault this coordinator served before this
    fix.** Its `wallet/data.sqlite` holds the coordinator's only copy of that vault's viewing key (the
    backup in D excludes it; a member's backup of a Private vault may carry another), and members may
    have funded its address. Do not move or remove it. The boot log lists these by prefix (`vault
    directories hold a wallet and no registration`). Putting such a vault back means writing a
    `registration.json` from that key, and nothing in this repository does that for you: stop and ask. Only the log line
    of a failed attempt (`its wallet directory could NOT be set aside`) says that a `wallet/` came from
    one; without it, treat the directory as a served vault.
  - **Records with no `registration.json` and no `wallet/`, or a directory that is gone while the vault is
    served** (only while the coordinator creates no vaults): the vault existed. Check first that the volume
    is mounted. Do not restart the coordinator while the directory is gone: its memory may be the last copy of
    the registration it holds. Then restore the vault's directory from the ops backup (D), or put it back
    from `_retired` if it was moved there.
  - **A `registration.json` that cannot be read** (the boot log says `hold a registration that cannot
    be read`): it is the only record of that vault's address and viewing key. Do not overwrite or
    remove it. Copy it aside, restore the vault's `registration.json` from the ops backup (D), which
    carries it, put it in place with `mv -T` as in F, and read it back before anything else.
- The leftovers are not part of any vault's identity. The backup command in D takes them unless it is
  given `--exclude=*/wallet.unpersisted-*`, which it now is.

## Opening an export without Konclave

The encrypted export is the only spare key a member has, so it must be openable when Konclave is
not there to open it — a dead laptop, a browser that will not start, or the project itself gone.
It is deliberately plain cryptography with no custom format, so a standard library is enough.

The file has five fields outside the ciphertext, and none of them is a secret:

| field | what it is |
|---|---|
| `format`, `version` | how to read the file |
| `kdfIters`, `salt`, `iv` | **public parameters** of the KDF and the cipher — they must travel with the ciphertext or nothing opens |
| `exportedAt` | when it was written |
| `cipher` | everything else |

Inside `cipher`, under AES-256-GCM with a key derived from the passphrase by **PBKDF2-HMAC-SHA256**:
the vault id, name, governance, your member name, the creator, the group key, the address, the
roster, the creation date, **your share**, the vault's access secret `S`, the beneficiaries, the
**viewing key**, the scan floor (`birthday`, #480) and the pinned change receiver (#281). The
viewing key and the scan floor are present only when the export was made on a Private vault, and
the viewing key only when it passed the check above (#1225).
Nothing identifies the vault from outside the ciphertext, not even its id.

```sh
node scripts/open-export.mjs export.json
```

It asks for the passphrase on the terminal (so it never lands in shell history), and reports the
fields a rebuild needs rather than dumping the payload — because the question after taking a backup
is not "does it decrypt" but **"is everything I need in there"**:

```
  Konclave export · v2 · sealed 2026-09-06 · PBKDF2 600000

  Vault      Collective Zcash 2.0
  You        Daniel
  Members    Zka, Daniel, Bob
  Address    u1w5cr43t0nye74cfudyv06dm845nq0v0pr3mu9yxqrmuh4zvr56nzuad46h

  What a rebuild needs
    your share                    yes
    the vault's address           yes
    the viewing key (#447)        yes
    the scan floor (#480)         yes   (block 3459814)
```

A backup missing either of the last two says so, and says what it costs. `--show-secrets` prints the
share and the keys themselves; without it they stay out of the terminal buffer, because checking a
backup is the common reason to run this and printing a share for that is a bad trade.

Exit codes are usable from a script: `0` it opened, `1` it did not, `2` you called it wrong.

**The script depends on nothing.** Node's own `crypto`, no packages, no network — if Node runs, the
file opens. That is the point: it has to work on a machine that has never had Konclave on it. The
whole derivation is PBKDF2-HMAC-SHA256 to an AES-256-GCM key, so any language with those two
primitives can do the same in about fifteen lines.

**A wrong passphrase throws.** AES-GCM authenticates, so it does not decrypt to garbage — it
refuses. The same is true of a file that has been altered by a byte.

**What this gets you.** The payload contains the share, the address, the viewing key and the scan
floor — everything a rebuild needs (see *The complete recovery kit* above). What it does not contain
is the helper's `wallet_dir` and `account`, and neither is portable: one is a path on another
machine, the other a database id a rebuild re-mints.

> **A v1 export** (no `version` field, or `version: 1`) is a different shape: the metadata is in the
> clear and only the share is sealed. The same derivation opens it; the fields differ. #405 replaced
> it precisely so a leaked backup would reveal nothing, including which vault it belongs to. Konclave
> checks a v1 file before importing it. `scripts/open-export.mjs` reports part of what it would refuse
> (the file's shape, the vault id, the seat and the quorum); whether the key in the backup matches the
> public keys the backup carries for its seat, it does not check, and the app does when it imports.

## Open work

- **#214**: the export now carries the viewing key, the address and the scan height. Still
  missing: a restore/adopt path in the coordinator that accepts an existing viewing key instead of
  deriving a new one. Until it exists, procedure D remains the only way to rebuild a vault on a new
  coordinator.
- **#308** tracks the recovery-claim honesty pass (member-recovery / inheritance are not shipped).
- **#388** (done 2026-08-30): a leaked vault id no longer opens the reads on a Private vault; Open
  vaults stay readable until re-created (#406).
