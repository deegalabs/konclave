# Your first day with a vault

> For a group that has just created a Konclave vault, and for the treasurer who will run it. It says
> what to do on day one, how money comes in, how a payment goes out, and what to do if something
> stops working. It is written from [GUIDE.md](GUIDE.md), [RECOVERY.md](RECOVERY.md),
> [CLAIMS.md](CLAIMS.md), the [README](../README.md) and the app's own screens; where they say
> more, they win.
>
> The app carries this guide in English and Portuguese, under **Docs → Your first day**
> ([konclave-demo.vercel.app/#/docs/first-day](https://konclave-demo.vercel.app/#/docs/first-day)),
> and links it from the last screen of creating a vault. This file stays its English source.

Start small: Konclave runs on the Zcash main network, with real ZEC. It has not been independently
audited, and until [#567](https://github.com/deegalabs/konclave/issues/567) is fixed a payment the
group signs is only as safe as our hosted coordinator. Do not keep significant funds in it yet
([README](../README.md#try-it-live)).

## 1. Before you put money in

Do these five things while everyone who created the vault is still together.

1. **Compare the vault fingerprint.** Every member should see the same short code. If one person's code
   differs, that person is not in this vault. The code confirms you are all in the same vault, not
   who each member is, so also check with each person that they joined, and that the vault has as
   many members as there are people. You can find the code again in Settings.
2. **Compare the viewing code.** Before it shows the vault's address, the app shows a
   **Viewing code** in five groups (on the last creation screen, on the vault card and in
   Settings). Read all five groups with the other members, outside the app, for example on a
   call. If they differ, do not fund this vault. When they match, press **We compared it. Show
   the address**.
3. **Each member downloads their own backup.** In Settings, export the backup file and keep the
   passphrase that opens it. Nobody can recover a forgotten passphrase, not even us. Never give
   your backup file and its passphrase to anyone, including someone who says they work on
   Konclave. That file is the only spare copy of your part of the key: nothing else restores your
   seat if your device is lost
   ([RECOVERY.md, procedure A](RECOVERY.md#a-member-lost-their-device-share-recovery)).
   **Never collect everyone's backup in one place.** Whoever gathers enough backups, with their
   passphrases, to reach the vault's number of approvals can move the funds alone, which is the
   one thing a shared vault exists to prevent.
4. **Check that the vault says Private.** The vault list shows a **Private** or **Open** badge. A
   backup made on a Private vault carries what is needed to see the vault's money again (its
   address, its viewing key and the block to scan from), if our coordinator answered when the
   backup was made. If the app says your copy "restores your seat but is missing the vault's
   viewing key", make it again from Settings once the vault shows its balance. A backup made on an
   Open vault brings back your seat, not the vault
   ([RECOVERY.md](RECOVERY.md#the-complete-recovery-kit)). If your vault says Open, do not fund
   it: create a new one ([#406](https://github.com/deegalabs/konclave/issues/406)).
5. **Write down who holds which seat.** Each member signs with their own device, and no one can sign
   for someone else. Know who the members are and how to reach them, because a payment needs enough
   of them at the same time (section 3).

To check a backup, open **Settings > Keys and spare copy > Check a backup**: it opens the file with
its passphrase, on that device, and says what it found in it. If someone in the group
is comfortable with a terminal, they can also check it without Konclave: `node scripts/open-export.mjs <file>` (it needs Node.js and a copy of that one
script file) asks for the passphrase and says whether the viewing key and the scan block are inside
([RECOVERY.md](RECOVERY.md#opening-an-export-without-konclave)).

**About the number of approvals.** A new vault asks for 2 approvals out of 3 members by default. If
your group chose as many approvals as members (for example 2 of 2), every payment needs every
member, so one member who loses their device and has no backup locks the funds for good. The app
warns about it when the vault is created
([GUIDE.md, UC-1](GUIDE.md#uc-1---create-a-vault-dkg-in-vault-modal)). Today there is no way to
replace a lost seat or change the members of an existing vault
([#154](https://github.com/deegalabs/konclave/issues/154)).

## 2. Putting ZEC in

1. Open **Add funds**. If the app first shows a **Viewing code**, compare it as in section 1.
   Then the screen shows the vault's address (it starts with `u1`), a QR code and a payment link.
2. Send ZEC to that address from a shielded Zcash wallet; the app's docs list which ones, under
   **Where to send from**. Receiving needs no approval and no signature.
3. The address is shielded: amounts and parties are encrypted on the chain. New funds arrive
   shielded, and the balance appears after the vault syncs
   ([GUIDE.md, UC-3](GUIDE.md#uc-3---fund--receive)).
4. The line above the QR says how far money coming in has got: confirming, with how many of the
   10 confirmations a deposit needs it has, then confirmed. A deposit shows in the **Vault history**
   list only once it is in a block, which can take a few minutes, and it can be spent 10
   confirmations later.

Keep in mind who can read the vault's books: the members, and also our hosted coordinator, which
holds the vault's viewing key and can see the balance, the payments, the amounts, the memos and
the members' names ([README](../README.md#trust-model-and-honest-limits)). On a Private vault,
outsiders and the chain cannot; anyone with the vault's link still sees its addresses, how many
members it has and how many must approve. On an Open vault, anyone with the link can read its
books through our coordinator.

## 3. Paying together

A payment goes through four steps, and money moves only at the last one.

1. **Propose.** A member enters the amount and the recipient (a saved person or a pasted address).
   The address and the balance are checked before the proposal exists.
2. **Approve.** Members approve or refuse. Nothing moves until the vault's number of approvals is
   reached. A proposal that waits too long expires (72 hours) and can no longer be sent.
3. **Sign.** Once approved, members open the payment and press **Sign with my share**. The payment
   goes out when as many members as the vault's number of approvals have signed. Any member can
   sign, including one who did not approve it.
4. **Sent.** One shielded transaction goes out, with a preview and an explicit confirmation first.
   One click never moves money ([README](../README.md#using-it-step-by-step)).

Each payment pays a small network fee. The app shows an estimate before you approve and again when
you confirm signing. Once signing starts, the signing panel shows the exact fee, read from the
transaction.

**Agree on a time to sign.** The signatures take seconds once the members who sign are online, and
the whole send takes a few minutes, most of it building the transaction
([GUIDE.md, UC-6](GUIDE.md#uc-6---sign--send-frost-broadcast)). So the members who will sign should
have the app open at the same time. A short call or a message ("signing the rent now") is enough.

**Payroll.** Several people can be paid in one transaction, approved once. On the web this is about
4 to 5 lines per payroll for now, fewer when the vault's balance is made of many small deposits
([#821](https://github.com/deegalabs/konclave/issues/821)).

**Test first.** Before you put in more, send a small payment, for example to one member's own
wallet: propose it, approve it, sign it, and check that it arrives.

## 4. If something goes wrong

**A member loses their device.** On a new device, open Konclave, import the backup file and enter
its passphrase. The member gets their seat back and can approve and sign again, as long as the
vault still exists on our coordinator
([RECOVERY.md, procedure A](RECOVERY.md#a-member-lost-their-device-share-recovery)). Without the
backup, that seat is gone. In a vault where not every member must sign (for example 2 of 3),
the others can keep approving and signing meanwhile.

**Our coordinator stops answering.** The money stays on the chain and each member's key stays on
their own device: neither depends on the coordinator. What depends on it is everyday use. It reads
the vault's balance and books, receives the proposals and votes, and builds and sends each
payment, so while it is down the group waits
([README](../README.md#trust-model-and-honest-limits)). The proposals are kept on the coordinator's
disk, not in its memory ([RECOVERY.md](RECOVERY.md#where-each-secret-lives-the-trust-boundary)).

**Every Konclave service is gone for good.** Read
[IF_EVERY_SERVICE_DISAPPEARS.md](IF_EVERY_SERVICE_DISAPPEARS.md). In short: your key stays yours,
and with the backups of a Private vault the group can still see its money, with a technical tool
(checked against the code, not yet rehearsed), but today it cannot send without a coordinator,
because one tool is not built yet ([#613](https://github.com/deegalabs/konclave/issues/613)).

## Where to read more

- [GUIDE.md](GUIDE.md): every use case, step by step.
- [RECOVERY.md](RECOVERY.md): backups and recovery, in detail.
- [CLAIMS.md](CLAIMS.md): what is proven and what is not.
- [SECURITY.md](../SECURITY.md#known-limitations): the known limits.
