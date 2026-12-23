# When a member leaves the group

> This page is for a group whose member is leaving, for example someone who changes jobs, steps down
> as treasurer, or can no longer be trusted with a seat. It is written from [GUIDE.md](GUIDE.md), [RECOVERY.md](RECOVERY.md),
> [SECURITY.md](../SECURITY.md#known-limitations), the [README](../README.md) and the app's own
> screens; where they say more, they win.
>
> This procedure is checked against the code and the app's screens, but has not yet been run end to
> end. When it has, this note will say when.

## What you cannot do yet

You cannot add, remove or replace a member on an existing vault, or change how many must approve.
Membership is fixed when the vault is created
([GUIDE.md, UC-12](GUIDE.md#uc-12---members-registry)). Changing it in place is
[#154](https://github.com/deegalabs/konclave/issues/154), which is not built.

So a member who leaves keeps their seat on the vault, and their share still counts toward its
approvals, for as long as the vault exists. Their say over the money ends when the money leaves the
vault.

**Another Konclave vault is not the way out.** Until December 2026 this page said to create a new
vault and move the money there. Do not do that to keep the money: funds still in a vault of this
kind when Zcash deploys its interim post-quantum protocol, or when the Ironwood pool is frozen in an
emergency, will likely be frozen
([pqzcash#49](https://github.com/zcash/pqzcash/issues/49#issuecomment-7879162707)), and a new vault
is of the same kind.

## What to do: move the money to an ordinary shielded wallet

The way out is a normal payment from the vault to an ordinary single-signature shielded wallet.
**One person then controls that money alone.** The group gives up the shared approval it had, and
Konclave has nothing to replace it today. So agree first, together, on who receives it and what they
do with it. The group can also split it between the wallets of several members, with one payment for
each.

1. **Get the receiving address.** In the wallet that will receive the money, copy its shielded
   address (it starts with `u1`). It must not be another vault's address. Whoever holds that wallet
   reads the address to the other members outside the app, for example on a call, so each approver
   can compare it later with the payment's recipient.
2. **Finish or refuse any open proposal on the vault.** If the leaver cannot be trusted, refuse
   them all (see the last section). Money an open proposal holds is left out
   of what the vault can send.
3. **Send a small test first.** Propose a small payment from the vault to that address, approve it,
   sign it, and check in the receiving wallet that it arrived. Only then move the rest.
4. **Propose the rest** to the same address. **Max (minus fee)** fills in what
   the vault can send now, less an estimated network fee. If the app asks for a smaller amount or
   for two payments, do that, and send what remains in another payment. If a send fails because the
   vault does not hold enough for the payment plus the real fee, nothing was broadcast. Propose a
   slightly smaller amount.
5. **Approve it by the vault's rule**, then sign and send it, as with any payment. Before
   approving, each approver compares the recipient shown with the address they heard in step 1, and
   the amount with what they expect. The app shows the recipient again before each signature, so
   compare it there too.
6. **Check that it arrived** in the receiving wallet, and look at the vault's balance. A small
   amount can be left there, because the fee shown is an estimate, and money still waiting for
   confirmations is not included in what could be sent. If some remains, move it the same way. A
   remainder too small to pay its own fee stays in the vault.
7. **Stop using the vault's address.** Tell whoever pays the group where to pay from now on. Money
   sent to the vault's address later is still under the vault's rule, leaver included.

This needs a vault that shows **Private**. On a vault that shows **Open**, the app refuses to sign
a payment out of it, so its money cannot be moved this way
([#406](https://github.com/deegalabs/konclave/issues/406)). Do not add funds to it. If it holds
funds, write to [security@deegalabs.com](mailto:security@deegalabs.com).

## What it costs

- **The network fee.** Each payment pays one; it grows with the number of notes the payment spends,
  and the app shows an estimate before you approve and again when you confirm signing. Once signing
  starts, the signing panel shows the exact fee, read from the transaction.
- **More than one payment, sometimes.** One payment can spend only a few notes for now
  ([#821](https://github.com/deegalabs/konclave/issues/821)). A vault whose balance is made of many
  small deposits may not be able to send it all at once. The app then asks for a smaller amount, and
  the group sends the rest in further payments. The app cannot merge small notes yet, and with very
  small deposits the fees can take a large part of the balance
  ([#1015](https://github.com/deegalabs/konclave/issues/1015)).
- **Time.** The members who sign each payment must be online together. A proposal expires after 72
  hours.

## What happens to the books

- **The group's shared books end with the move.** It shows in the vault's **Ledger** as a payment.
  What is done with the money afterwards is seen only by whoever holds the receiving wallet, so agree
  on how that person reports it.
- **The vault's ledger stays in the app**, with its proposals and payments, for as long as the
  vault exists on our coordinator. Before you stop using it, export the itemized CSV from its
  **Ledger** ([GUIDE.md, UC-11](GUIDE.md#uc-11---ledger--accounting-export)) and keep it with the
  group's records. If our coordinator no longer holds the vault, its books cannot be opened in
  the app, and there is no tool yet to rebuild a vault from the backups
  ([#613](https://github.com/deegalabs/konclave/issues/613)).
- **Each member's backup of the vault** stays what it was. It brings back that member's seat
  ([RECOVERY.md, procedure A](RECOVERY.md#a-member-lost-their-device-share-recovery)).

## If the leaver cannot be trusted

**Move first, announce after.** The leaver's share still counts on the vault, so until the money
has moved, the leaver can still propose, approve and sign its payments with others. The move is not
hidden from them. As a member of the vault, the leaver sees the proposal as soon as it is made,
and can refuse it, but cannot stop it while the members who stay reach the vault's rule. So
agree on a time first, then propose, approve and sign in one sitting.

Refuse any open proposal on the vault, including any the leaver made, before you propose the
move. Finishing one would pay it out of the money you are trying to protect, and an open proposal
also holds part of the balance back from the move.

The leaver can still read the vault's books, and will see the move in them. They know the receiving
address and the amount moved. The vault's books show nothing of what that wallet does afterwards.

This works only if the members who stay can reach the vault's rule on their own. Fewer members
than the rule asks for can neither sign nor rebuild the key
([README](../README.md#trust-model-and-honest-limits)). In a vault where every member must sign
(for example 2 of 2), or where the members who stay are fewer than the rule, the money cannot move
without the leaver.
