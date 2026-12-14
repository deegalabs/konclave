import type { Recipient } from './RecipientCombobox'

/** What a change of recipient leaves on a payment or a payroll line (#1235): the new recipient's name and
 *  memo, or none when it has none, never what came from the previous one. Choosing the same address again
 *  (saving a pasted one under a name) keeps the memo already written for it. Both screens call this, with
 *  the line as it is when the change lands (a save answers after the click). */
export function nextRecipient(prev: { address: string; memo: string }, r: Recipient): { address: string; name: string | null; memo: string } {
  const same = r.address !== '' && r.address === prev.address
  return { address: r.address, name: r.name, memo: r.memo ?? (same ? prev.memo : '') }
}
