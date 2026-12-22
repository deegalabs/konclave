import { useEffect, useState } from 'react'
import { getBookWithLines, type Book, type PayrollLine, type Proposal } from './api'
import { unusualFor, type UnusualReading } from './unusual'
import { sendPendingOf } from './desk'

// The reading behind "Worth a second look" (UnusualNote.tsx): the vault's book with its payrolls'
// lines, read once per proposal while a member can still vote or sign it.

export type UnusualState =
  | { status: 'reading' }
  /** The book could not be read, so nothing was compared. Said, never shown as "nothing found". */
  | { status: 'failed' }
  /** `names`: a label per address, from this payroll, then the payroll it was compared with, then
   *  every other payroll the book has lines for, so a person who left the payroll is named as the
   *  previous payroll named them. */
  | { status: 'read'; reading: UnusualReading; names: ReadonlyMap<string, string> }

function namesFrom(lines: readonly PayrollLine[], earlier: Readonly<Record<string, PayrollLine[]>>, comparedTo: string | null): Map<string, string> {
  const names = new Map<string, string>()
  const compared = comparedTo ? earlier[comparedTo] ?? [] : []
  const others = Object.entries(earlier).filter(([id]) => id !== comparedTo).flatMap(([, ls]) => ls)
  for (const l of [...lines, ...compared, ...others]) {
    const address = l.address.trim()
    const label = (l.label ?? '').trim()
    if (address && label && !names.has(address)) names.set(address, label)
  }
  return names
}

/** null while the proposal is not one a member can act on (sent, closed, or not loaded). `given`: the
 *  book the screen already read with the proposal (the web, #970); without it the book is read here. */
export function useUnusual(p: Proposal | null, lines: readonly PayrollLine[], given?: Book): UnusualState | null {
  const [state, setState] = useState<UnusualState | null>(null)
  // Only while a member can still act on it: once it is sent or closed there is no decision to aid.
  const key = p && (p.state === 'awaiting' || p.state === 'ready') && !sendPendingOf(p) ? p.id : null
  useEffect(() => {
    if (!key || !p) { setState(null); return }
    let on = true
    setState({ status: 'reading' })
    void (async () => {
      const book = given ?? (await getBookWithLines())
      if (!on) return
      if (!book) { setState({ status: 'failed' }); return }
      const reading = unusualFor(p, p.kind === 'payroll' ? lines : null, book.history, book.linesById)
      setState({ status: 'read', reading, names: namesFrom(lines, book.linesById, reading.comparedTo) })
    })()
    return () => { on = false }
    // Once per proposal: the poll that refreshes `p` (and hands new arrays of the same lines) must
    // neither re-read the book nor make the note disappear and come back.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  return state
}
