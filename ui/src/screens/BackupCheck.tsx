// "Check a backup" (#584): open a backup file on this device and say, in sentences, what it is and
// whether it would restore this vault. Nothing is imported, saved or sent; the one thing kept is the
// date of a check that passed (backup-checked.ts). The facts come from `checkBackup`, the same
// reading an import makes; this file only words them.
import { useEffect, useRef, useState } from 'react'
import { Dialog, PassphraseField, VaultPassForm } from '../components'
import { useT, type TFn } from '../i18n'
import { checkBackup, type BackupCheck } from '../backup-check'
import { backupPassed, recordBackupChecked } from '../backup-checked'
import { StorageError, storageErrorKey } from '../storage-errors'

/** The answer as sentences, in the order a member reads them. `warn` marks what needs acting on. */
function sentencesOf(c: BackupCheck, t: TFn): { text: string; warn: boolean }[] {
  if (!c.opens) return [{ text: t(storageErrorKey(new StorageError(c.refusal, ''), 'bcheck.failed')), warn: true }]
  const out: { text: string; warn: boolean }[] = []
  const say = (key: string, warn = false, vars?: Record<string, number>) => out.push({ text: t(key, vars), warn })
  say('bcheck.opens')
  if (c.thisVault) say('bcheck.thisVault')
  else say(c.onThisDevice ? 'bcheck.otherVault' : 'bcheck.notOnDevice', true)
  if (c.seat !== undefined && c.total !== undefined && c.threshold !== undefined) {
    say('bcheck.seat', false, { seat: c.seat, total: c.total, threshold: c.threshold })
  }
  if (c.viewingKey && c.scanFloor !== undefined) say('bcheck.carries')
  if (!c.viewingKey) say('bcheck.noViewingKey', true)
  if (c.scanFloor === undefined) say('bcheck.noScanFloor', true)
  if (!c.readSecret) say('bcheck.noReadSecret', true)
  if (c.share === 'same') say('bcheck.shareSame')
  else if (c.share === 'different') say('bcheck.shareDifferent', true)
  else if (c.share === 'not-unlocked') say('bcheck.shareNotUnlocked')
  if (c.oldDerivation) say('bcheck.oldDerivation', true)
  for (const p of c.problems) say(`bcheck.problem.${p}`, true)
  if (!c.viewingKey || c.scanFloor === undefined || c.oldDerivation || c.problems.length) say('bcheck.makeNew', true)
  if (backupPassed(c)) say('bcheck.good')
  return out
}

export function BackupCheckDialog({ vaultId, passVault, onClose }: {
  /** The vault Settings shows, which "this vault" means. */
  vaultId: string
  passVault: { name: string | null | undefined; id: string } | null
  onClose: () => void
}) {
  const t = useT()
  const [file, setFile] = useState<File | null>(null)
  const [pass, setPass] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<BackupCheck | null>(null)
  const [readErr, setReadErr] = useState(false)
  const answerRef = useRef<HTMLElement>(null)
  // Focus lands on the answer once it is drawn, so it is read out whole, once.
  useEffect(() => { if (result || readErr) answerRef.current?.focus() }, [result, readErr])

  async function run() {
    if (!file || !pass) return
    setBusy(true); setResult(null); setReadErr(false)
    try {
      const raw = await file.text()
      const c = await checkBackup(raw, pass, vaultId)
      if (backupPassed(c)) recordBackupChecked(vaultId)
      setResult(c)
    } catch {
      setReadErr(true)
    } finally {
      setBusy(false)
    }
  }
  const lines = result ? sentencesOf(result, t) : readErr ? [{ text: t('bcheck.failed'), warn: true }] : []

  return (
    <Dialog className="unlock-overlay" cardClassName="unlock-card" labelledBy="bc-title" onClose={onClose}>
      <div className="rd-eyebrow">{t('vaults.protectedVault')}</div>
      <h2 id="bc-title">{t('bcheck.title')}</h2>
      <p>{t('bcheck.help')}</p>
      <VaultPassForm vault={passVault} onSubmit={() => void run()}>
        <div className="field">
          <label className="pf-caption" htmlFor="bc-file">{t('bcheck.file')}</label>
          <input id="bc-file" type="file" accept=".json,.konclave,application/json" className="input"
            onChange={(e) => { setFile(e.target.files?.[0] ?? null); setResult(null); setReadErr(false) }} />
        </div>
        <div className="field">
          <PassphraseField label={t('bcheck.passLabel')} value={pass}
            onChange={(v) => { setPass(v); setResult(null); setReadErr(false) }}
            autoComplete="current-password" choosing={false} />
        </div>
        <div className="unlock-btns">
          <button type="button" className="rd-enter" onClick={onClose}>{t('bcheck.close')}</button>
          <button type="button" className="rd-enter primary" disabled={busy || !file || !pass} onClick={() => void run()}>
            {busy ? t('bcheck.busy') : t('bcheck.run')}
          </button>
        </div>
      </VaultPassForm>
      {lines.length > 0 && (
        <section className="bc-answer" aria-labelledby="bc-answer-h" tabIndex={-1} ref={answerRef}>
          <h3 id="bc-answer-h" className="set-k">{t('bcheck.answer')}</h3>
          <ul>
            {lines.map((l) => <li key={l.text} className={l.warn ? 'warn' : undefined}>{l.text}</li>)}
          </ul>
        </section>
      )}
    </Dialog>
  )
}
