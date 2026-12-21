// A recipient / payee picker used by Pay and Payroll (redesign, artifact-approved). One field that
// (a) searches saved payees by name, (b) accepts a pasted address (recognized via classifyAddress),
// (c) lets you add a new payee INLINE (writes to the shared registry), and (d) links to the full
// list. Replaces the old "select + Manage payees button + raw address input" trio. WAI-ARIA combobox.

import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { destinationCode, destinationRefusalKey, useDestinationReader } from './destination'
import { addBeneficiary, addressRefusal, classifyAddress, shortAddr, vaultWriteStopText, type Beneficiary } from './api'
import { Identicon } from './avatar'
import { useT } from './i18n'
import { recentPayees, pushRecentPayee } from './recent-payees'
import type { IsOwnAddress } from './own-address'

/** A resolved recipient. `name` is null for a raw pasted address. */
export type Recipient = { address: string; name: string | null; memo?: string }

/** What a pasted address is called on its row. Only addresses that classify reach the row; a Sapling
 *  one used to fall through to "Transparent address" beside its own "older shielded" chip. */
export function pastedLabelKey(k: ReturnType<typeof classifyAddress>): string {
  if (k === 'unified') return 'rec.addrShielded'
  if (k === 'sapling') return 'rec.addrSapling'
  if (k === 'transparent') return 'rec.addrPublic'
  // A Zcash address the vault cannot pay (#1187): named as an address, and refused by the screen.
  return 'rec.addrOther'
}

/** Whether what was typed is an address (one that decodes, payable or not), not a name to search. */
const isAddressKind = (k: ReturnType<typeof classifyAddress>) => k !== 'unknown' && k !== 'checking'

/** Why a payee cannot be saved under this address, as an i18n key, or null when it can. */
function saveRefusalKey(addr: string): string | null {
  const c = destinationCode(addr)
  if (c === null) return destinationRefusalKey('checking', 'field')
  if (c === 'invalid_address') return 'rec.errAddr'
  if (c === 'shielded' || c === 'transparent' || c === 'sapling_destination') return null
  return destinationRefusalKey(c, 'field')
}

export function RecipientCombobox({
  vaultId, benefs, address, name, onChange, onReloadBenefs, placeholder, autoFocus, compact, invalid, describedBy, isOwn,
}: {
  /** The vault the screen shows: the payees read and written here are this vault's, whatever another tab opens. */
  vaultId: string | null
  benefs: Beneficiary[]
  address: string
  name: string | null
  onChange: (r: Recipient) => void
  onReloadBenefs?: () => void
  placeholder?: string
  autoFocus?: boolean
  compact?: boolean
  /** The row this field sits in has a problem; the id names where it is said. */
  invalid?: boolean
  describedBy?: string
  /** The screen's test for this vault's own address (#691), so the field never calls it a good
   *  destination, or offers to save it, beside the screen's refusal. */
  isOwn?: IsOwnAddress
}) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const [hi, setHi] = useState(0)
  const [adding, setAdding] = useState(false)
  const [newAddr, setNewAddr] = useState('')
  const [newMemo, setNewMemo] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveErr, setSaveErr] = useState<string | null>(null)
  // Inline "save this pasted address as a payee" prompt (a raw address carries no name on-chain,
  // so the user names it; we never fabricate one).
  const [savePrompt, setSavePrompt] = useState(false)
  const [saveName, setSaveName] = useState('')
  const [savingRaw, setSavingRaw] = useState(false)
  const [saveRawErr, setSaveRawErr] = useState<string | null>(null)
  // The recent addresses are an asynchronous read (sealed on a protected vault's device): loaded when the
  // field opens, and again after a pick, never read during render.
  const [recent, setRecent] = useState<string[]>([])
  useEffect(() => {
    let on = true
    void recentPayees(vaultId).then((r) => { if (on) setRecent(r) })
    return () => { on = false }
  }, [open, vaultId])
  const rootRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  const picked = !!name && !!address
  // The field's address as of the latest render. A save answers later, and by then the member may
  // have changed the field: the answer selects the saved payee only if the field still holds what it
  // held at the click, so an edit made meanwhile is never undone (#1242).
  const addressRef = useRef(address)
  addressRef.current = address
  const kind = address.trim().length > 1 ? classifyAddress(address.trim()) : null
  // An address the vault cannot pay is said by the screen that refuses it (the payment field, the
  // payroll line), by the same rule; this field does not say it a second time beside it (#294).
  const refused = kind ? addressRefusal(address.trim(), undefined, isOwn) : null
  useDestinationReader()
  const qIsAddr = isAddressKind(classifyAddress(q.trim())) && q.trim().length > 6

  // The dropdown rows: pasted address, or recents+saved filtered by the query, then an inline "add".
  const rows = useMemo(() => {
    if (qIsAddr) return { pasted: q.trim(), recents: [] as Beneficiary[], saved: [] as Beneficiary[] }
    const ql = q.trim().toLowerCase()
    const match = (b: Beneficiary) => !ql || b.name.toLowerCase().includes(ql)
    const rec = recent
    const recents = rec.map((a) => benefs.find((b) => b.address === a)).filter((b): b is Beneficiary => !!b && match(b)).slice(0, 3)
    const recentIds = new Set(recents.map((b) => b.id))
    const saved = benefs.filter((b) => match(b) && !recentIds.has(b.id))
    return { pasted: null as string | null, recents, saved }
  }, [q, qIsAddr, benefs, recent])

  // Flat option list (for keyboard nav): each entry is a Beneficiary or the pasted address or add.
  const flat = useMemo(() => {
    const out: ({ b: Beneficiary } | { pasted: string } | { add: true })[] = []
    if (rows.pasted) out.push({ pasted: rows.pasted })
    rows.recents.forEach((b) => out.push({ b }))
    rows.saved.forEach((b) => out.push({ b }))
    if (!rows.pasted && rows.recents.length === 0 && rows.saved.length === 0 && q.trim()) out.push({ add: true })
    return out
  }, [rows, q])

  useEffect(() => { setHi(0) }, [q, open])
  // One id family per instance: a payroll has a combobox per row, and a fixed id would repeat.
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const popId = `rcb-pop-${uid}`
  const optId = (i: number) => `rcb-opt-${uid}-${i}`
  useEffect(() => {
    function onDoc(e: MouseEvent) { if (rootRef.current && !rootRef.current.contains(e.target as Node)) { setOpen(false); setAdding(false) } }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [])
  useEffect(() => { if (autoFocus) inputRef.current?.focus() }, [autoFocus])

  function pick(r: Recipient) {
    void pushRecentPayee(vaultId, r.address)
    onChange(r)
    setQ(''); setOpen(false); setAdding(false)
    setSavePrompt(false); setSaveName(''); setSaveRawErr(null)
  }
  function pickBenef(b: Beneficiary) {
    pick({ address: b.address, name: b.name, memo: b.memo || undefined })
  }
  function clear() {
    onChange({ address: '', name: null }); setQ(''); setOpen(true)
    requestAnimationFrame(() => inputRef.current?.focus())
  }

  async function saveNew() {
    const nm = q.trim(); const ad = newAddr.trim()
    setSaveErr(null)
    if (!nm || !ad) { setSaveErr(t('rec.errFill')); return }
    const noSave = saveRefusalKey(ad)
    if (noSave) { setSaveErr(t(noSave)); return }
    const fieldAtClick = address
    setSaving(true)
    const res = await addBeneficiary(vaultId, nm, ad, newMemo.trim() || undefined)
    setSaving(false)
    if (res.ok) {
      onReloadBenefs?.()
      // Saved either way; selected only if the member has not picked another payee meanwhile.
      if (addressRef.current === fieldAtClick) {
        pick({ address: res.beneficiary.address, name: res.beneficiary.name, memo: res.beneficiary.memo || undefined })
      }
      setNewAddr(''); setNewMemo('')
    } else {
      setSaveErr(vaultWriteStopText(t, res.error) ?? t('rec.errSave'))
    }
  }

  // Save the already-entered raw address under a name the user gives it, then select it.
  async function saveRaw() {
    const nm = saveName.trim(); const ad = address.trim()
    setSaveRawErr(null)
    if (!nm) { setSaveRawErr(t('rec.errName')); return }
    const noSave = saveRefusalKey(ad)
    if (noSave) { setSaveRawErr(t(noSave)); return }
    setSavingRaw(true)
    const res = await addBeneficiary(vaultId, nm, ad, undefined)
    setSavingRaw(false)
    if (res.ok) {
      onReloadBenefs?.()
      // Saved either way; selected only if the field still holds the address that was saved.
      if (addressRef.current.trim() === ad) {
        pick({ address: res.beneficiary.address, name: res.beneficiary.name, memo: res.beneficiary.memo || undefined })
      }
    } else {
      setSaveRawErr(vaultWriteStopText(t, res.error) ?? t('rec.errSave'))
    }
  }

  function onInput(v: string) {
    setQ(v); setOpen(true); setAdding(false)
    setSavePrompt(false); setSaveRawErr(null)
    const tv = v.trim()
    const k = classifyAddress(tv)
    if (isAddressKind(k) && tv.length > 6) {
      // A pasted address that's already in the registry resolves to that payee (name + memo),
      // instead of staying an anonymous raw address the user would re-save.
      const known = benefs.find((b) => b.address === tv)
      if (known) { pickBenef(known); return }
      onChange({ address: tv, name: null })
    }
    else if (address && !name) onChange({ address: '', name: null }) // typing a name clears a raw address
  }

  function onKey(e: React.KeyboardEvent) {
    if (e.key === 'Escape') { setOpen(false); setAdding(false); return }
    if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setHi((h) => Math.min(h + 1, flat.length - 1)); return }
    if (e.key === 'ArrowUp') { e.preventDefault(); setHi((h) => Math.max(h - 1, 0)); return }
    if (e.key === 'Enter') {
      const sel = flat[hi]
      if (!sel) return
      e.preventDefault()
      if ('b' in sel) pickBenef(sel.b)
      else if ('pasted' in sel) pick({ address: sel.pasted, name: null })
      else if ('add' in sel) setAdding(true)
    }
  }

  const chip = (k: ReturnType<typeof classifyAddress>) =>
    k === 'transparent' ? <span className="rcb-chip pub">{t('rec.chipPublic')}</span>
    : k === 'sapling' ? <span className="rcb-chip pub">{t('rec.chipSapling')}</span>
    : k === 'unified' ? <span className="rcb-chip ok">{t('rec.chipShielded')}</span> : null

  return (
    <div className={'rcb' + (open ? ' open' : '') + (compact ? ' compact' : '')} ref={rootRef}>
      <div className="rcb-field">
        {!picked && (
          <svg className="rcb-lupa" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.2-3.2" /></svg>
        )}
        {picked ? (
          <span className="rcb-picked">
            <Identicon seed={address || name || ''} size={compact ? 18 : 24} />
            <span className="rcb-nm">{name}</span>
            <span className="rcb-ad">{shortAddr(address)}</span>
            {kind && chip(kind)}
          </span>
        ) : (
          <input
            ref={inputRef}
            className="rcb-input mono"
            role="combobox"
            aria-expanded={open}
            aria-autocomplete="list"
            aria-controls={popId}
            aria-activedescendant={open && !adding && flat[hi] ? optId(hi) : undefined}
            aria-invalid={invalid || undefined}
            aria-describedby={describedBy}
            autoComplete="off"
            spellCheck={false}
            placeholder={placeholder ?? t('rec.placeholder')}
            value={q || (address && !name ? address : '')}
            onChange={(e) => onInput(e.target.value)}
            onFocus={() => setOpen(true)}
            onKeyDown={onKey}
          />
        )}
        {(picked || address) && (
          <button type="button" className="rcb-x" onClick={clear} aria-label={t('common.remove')}>×</button>
        )}
      </div>

      {open && (
        <div className="rcb-pop" id={popId} role="listbox">
          {rows.pasted && (() => {
            const k = classifyAddress(rows.pasted!)
            const idx = 0
            return (<>
              <div className="rcb-grp">{t('rec.pasted')}</div>
              <button type="button" role="option" id={optId(idx)} aria-selected={hi === idx} className={'rcb-opt' + (hi === idx ? ' hi' : '')} onClick={() => pick({ address: rows.pasted!, name: null })}>
                <Identicon seed={rows.pasted!} size={26} />
                <span className="rcb-om"><span className="rcb-on">{t(pastedLabelKey(k))} {chip(k)}</span><span className="rcb-oa">{shortAddr(rows.pasted!)}</span></span>
              </button>
            </>)
          })()}

          {rows.recents.length > 0 && <div className="rcb-grp">{t('rec.recents')}</div>}
          {rows.recents.map((b) => {
            const idx = flat.findIndex((f) => 'b' in f && f.b.id === b.id)
            return (
              <button key={b.id} type="button" role="option" id={optId(idx)} aria-selected={hi === idx} className={'rcb-opt' + (hi === idx ? ' hi' : '')} onMouseEnter={() => setHi(idx)} onClick={() => pickBenef(b)}>
                <Identicon seed={b.address || b.name} size={26} />
                <span className="rcb-om"><span className="rcb-on">{b.name} {chip(classifyAddress(b.address))}</span><span className="rcb-oa">{shortAddr(b.address)}</span></span>
              </button>
            )
          })}

          {rows.saved.length > 0 && <div className="rcb-grp">{t('rec.saved')}</div>}
          {rows.saved.map((b) => {
            const idx = flat.findIndex((f) => 'b' in f && f.b.id === b.id)
            return (
              <button key={b.id} type="button" role="option" id={optId(idx)} aria-selected={hi === idx} className={'rcb-opt' + (hi === idx ? ' hi' : '')} onMouseEnter={() => setHi(idx)} onClick={() => pickBenef(b)}>
                <Identicon seed={b.address || b.name} size={26} />
                <span className="rcb-om"><span className="rcb-on">{b.name} {chip(classifyAddress(b.address))}</span><span className="rcb-oa">{shortAddr(b.address)}</span></span>
              </button>
            )
          })}

          {!rows.pasted && rows.recents.length === 0 && rows.saved.length === 0 && q.trim() && (
            adding ? (
              <div className="rcb-addbox">
                <input className="input mono" placeholder={t('rec.addAddr')} value={newAddr} onChange={(e) => { setNewAddr(e.target.value); setSaveErr(null) }} autoFocus />
                <input className="input" placeholder={t('rec.addMemo')} value={newMemo} onChange={(e) => setNewMemo(e.target.value)} />
                {saveErr && <div className="hint err mt-xs">{saveErr}</div>}
                <div className="rcb-addacts">
                  <button type="button" className="btn ghost sm-btn" onClick={() => setAdding(false)}>{t('common.cancel')}</button>
                  <button type="button" className="btn ok sm-btn" disabled={saving} onClick={() => void saveNew()}>{saving ? '…' : t('rec.saveUse')}</button>
                </div>
              </div>
            ) : (
              <button type="button" role="option" id={optId(0)} aria-selected={hi === 0} className="rcb-opt rcb-add" onClick={() => setAdding(true)}>
                <span className="rcb-plus">+</span><span>{t('rec.add', { q: q.trim() })}</span>
              </button>
            )
          )}

          <div className="rcb-sep" />
          <div className="rcb-manage">
            <span>{t('rec.orPaste')}</span>
            <a href="#/people" onClick={(e) => { e.preventDefault(); window.location.hash = '#/people' }}>{t('people.manage')} →</a>
          </div>
        </div>
      )}

      {/* Under-field validation for a raw / picked address the vault can pay. A refused one is said
          by the screen that refuses it, so the sentence is not repeated here. */}
      {!open && kind && !refused && (
        <div className={'hint mt-xs ' + (kind === 'unified' ? 'rcb-ok' : 'warn')}>
          {kind === 'unified' ? t('rec.shieldedOk') : t('rec.publicWarn')}
        </div>
      )}

      {/* Offer to save a valid, unsaved pasted address as a reusable payee (the user names it). */}
      {!open && !picked && kind && !refused && !benefs.some((b) => b.address === address.trim()) && (
        savePrompt ? (
          <div className="rcb-savebox">
            <input className="input" placeholder={t('rec.saveNamePlaceholder')} value={saveName} autoFocus
              onChange={(e) => { setSaveName(e.target.value); setSaveRawErr(null) }}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void saveRaw() } }} />
            {saveRawErr && <div className="hint err mt-xs">{saveRawErr}</div>}
            <div className="rcb-addacts">
              <button type="button" className="btn ghost sm-btn" onClick={() => { setSavePrompt(false); setSaveName('') }}>{t('common.cancel')}</button>
              <button type="button" className="btn ok sm-btn" disabled={savingRaw} onClick={() => void saveRaw()}>{savingRaw ? '…' : t('rec.saveUse')}</button>
            </div>
          </div>
        ) : (
          <button type="button" className="rcb-savesuggest" onClick={() => setSavePrompt(true)}>
            + {t('rec.saveSuggest')}
          </button>
        )
      )}
    </div>
  )
}
