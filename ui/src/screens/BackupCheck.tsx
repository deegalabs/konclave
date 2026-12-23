// "Check a backup" (#584): open a backup file on this device and say, in sentences, what it is and
// what was found in it. Nothing in the file is imported, saved or sent; the one thing
// kept is the date of a check that passed (backup-checked.ts). The facts come from `checkBackup`, the
// same reading an import makes, and the verdict from `backupVerdict`; this file only words them.
import { useEffect, useRef, useState } from 'react'
import { Dialog, PassphraseField, VaultPassForm } from '../components'
import { useT, type TFn } from '../i18n'
import { checkBackup, type BackupCheck } from '../backup-check'
import { PROBLEM_KEY, VERDICT_KEY, backupPassed, backupVerdict, recordBackupChecked } from '../backup-checked'
import { whileKept } from '../vault-local'
import { StorageError, storageErrorKey } from '../storage-errors'

/** The answer as sentences, the verdict first and then what the file holds. `warn` marks what needs acting on. */
function sentencesOf(c: BackupCheck, t: TFn, secured: boolean, dated: boolean): { text: string; warn: boolean }[] {
  if (!c.opens) return [{ text: t(storageErrorKey(new StorageError(c.refusal, ''), 'bcheck.failed')), warn: true }]
  const out: { text: string; warn: boolean }[] = []
  const say = (key: string, warn = false, vars?: Record<string, number>) => out.push({ text: t(key, vars), warn })
  const verdict = backupVerdict(c, secured)
  say(VERDICT_KEY[verdict], verdict !== 'passed')
  if (verdict === 'passed') say(dated ? 'bcheck.dated' : 'bcheck.notDated', !dated)
  say('bcheck.opens')
  if (c.thisVault) say('bcheck.thisVault')
  if (c.seat !== undefined && c.total !== undefined && c.threshold !== undefined) {
    say('bcheck.seat', false, { seat: c.seat, total: c.total, threshold: c.threshold })
  }
  if (c.viewingKey && c.scanFloor !== undefined && c.problems.length === 0) say('bcheck.carries')
  if (!c.viewingKey) say('bcheck.noViewingKey', true)
  if (c.scanFloor === undefined) say('bcheck.noScanFloor', true)
  if (c.thisVault && secured && !c.readSecret) say('bcheck.noReadSecret', true)
  if (c.share === 'same') say('bcheck.shareSame')
  if (c.oldDerivation) say('bcheck.oldDerivation', true)
  for (const p of c.problems) say(PROBLEM_KEY[p], true)
  return out
}

export function BackupCheckDialog({ vaultId, secured, onClose }: {
  /** The vault Settings shows, which "this vault" means. */
  vaultId: string
  /** This device holds that vault as Private (Settings' `secured`), so a good backup must carry its read secret. */
  secured: boolean
  onClose: () => void
}) {
  const t = useT()
  const [file, setFile] = useState<File | null>(null)
  const [pass, setPass] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<BackupCheck | null>(null)
  // Whether the date of a check that passed was stored: the browser may refuse it, or the vault may
  // have been removed meanwhile, and the answer says which happened.
  const [dated, setDated] = useState(false)
  const [readErr, setReadErr] = useState(false)
  // One per press: the answer is a new element each time, so focus moves to it even when it says
  // what the last one said.
  const [runs, setRuns] = useState(0)
  const answerRef = useRef<HTMLElement>(null)
  // Focus lands on the answer once it is drawn; aria-describedby has it read whole, once.
  useEffect(() => { if (result || readErr) answerRef.current?.focus() }, [result, readErr, runs])

  async function run() {
    if (!file || !pass || busy) return
    setBusy(true); setResult(null); setReadErr(false); setRuns((n) => n + 1)
    // Taken before the waits, read at the write: a vault removed meanwhile gets no date back (#1358).
    const kept = whileKept(vaultId)
    try {
      const raw = await file.text()
      const c = await checkBackup(raw, pass, vaultId)
      setDated(backupPassed(c, secured) && recordBackupChecked(vaultId, kept))
      setResult(c)
      // The passphrase is not kept once it has been used, unless it is the one to type again.
      if (!(c.opens === false && c.refusal === 'wrong-passphrase')) setPass('')
    } catch {
      setReadErr(true)
    } finally {
      setBusy(false)
    }
  }
  const lines = result ? sentencesOf(result, t, secured, dated) : readErr ? [{ text: t('bcheck.failed'), warn: true }] : []
  const wrongPass = result?.opens === false && result.refusal === 'wrong-passphrase'

  return (
    <Dialog className="unlock-overlay" cardClassName="unlock-card" labelledBy="bc-title" describedBy="bc-help" onClose={onClose}>
      <div className="rd-eyebrow">{t('vaults.protectedVault')}</div>
      <h2 id="bc-title">{t('bcheck.title')}</h2>
      <p id="bc-help">{t('bcheck.help')}</p>
      {/* No vault to name: the file's passphrase may be an older one, and under this vault's username
          a password manager could fill the current one or offer to replace it. */}
      <VaultPassForm vault={null} onSubmit={() => void run()}>
        <div className="field">
          <label className="pf-caption" htmlFor="bc-file">{t('bcheck.file')}</label>
          <input id="bc-file" type="file" accept=".json,.konclave,application/json" className="input" disabled={busy}
            onChange={(e) => { setFile(e.target.files?.[0] ?? null); setResult(null); setReadErr(false) }} />
        </div>
        <div className="field">
          <PassphraseField label={t('bcheck.passLabel')} value={pass} readOnly={busy}
            onChange={(v) => { setPass(v); setResult(null); setReadErr(false) }}
            autoComplete="current-password" choosing={false}
            invalid={wrongPass} describedBy={wrongPass ? 'bc-answer-list' : undefined} />
        </div>
        <div className="unlock-btns">
          <button type="button" className="rd-enter" onClick={onClose}>{t('bcheck.close')}</button>
          <button type="button" className="rd-enter primary" disabled={busy || !file || !pass} onClick={() => void run()}>
            {busy ? t('bcheck.busy') : t('bcheck.run')}
          </button>
        </div>
      </VaultPassForm>
      {/* The wait only. Mounted always so a change is announced, emptied at the end so it never repeats the answer. */}
      <p className="visually-hidden" role="status">{busy ? t('bcheck.busy') : ''}</p>
      {lines.length > 0 && (
        <section key={runs} className="bc-answer" aria-labelledby="bc-answer-h" aria-describedby="bc-answer-list" tabIndex={-1} ref={answerRef}>
          <h3 id="bc-answer-h" className="set-k">{t('bcheck.answer')}</h3>
          <ul id="bc-answer-list">
            {lines.map((l, i) => <li key={i} className={l.warn ? 'warn' : undefined}>{l.text}</li>)}
          </ul>
        </section>
      )}
    </Dialog>
  )
}
