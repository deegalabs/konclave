// "Check a backup" (#584): open a backup file on this device and say, in sentences, what it is and
// whether it would restore this vault. Nothing in the file is imported, saved or sent; the one thing
// kept is the date of a check that passed (backup-checked.ts). The facts come from `checkBackup`, the
// same reading an import makes, and the verdict from `backupVerdict`; this file only words them.
import { useEffect, useRef, useState } from 'react'
import { Dialog, PassphraseField, VaultPassForm } from '../components'
import { useT, type TFn } from '../i18n'
import { checkBackup, type BackupCheck, type BackupProblem } from '../backup-check'
import { backupPassed, backupVerdict, recordBackupChecked, type BackupVerdict } from '../backup-checked'
import { StorageError, storageErrorKey } from '../storage-errors'

// Typed, so a problem code without its sentence does not build (the raw key would show on screen).
const PROBLEM_KEY: Record<BackupProblem, string> = {
  'unfinished': 'bcheck.problem.unfinished',
  'roster-count': 'bcheck.problem.roster-count',
  'seat-outside-roster': 'bcheck.problem.seat-outside-roster',
  'viewing-key-not-this-vault': 'bcheck.problem.viewing-key-not-this-vault',
  'viewing-key-unchecked': 'bcheck.problem.viewing-key-unchecked',
  'scan-floor-above-creation': 'bcheck.problem.scan-floor-above-creation',
  'scan-floor-unchecked': 'bcheck.problem.scan-floor-unchecked',
}

const VERDICT_KEY: Record<BackupVerdict, string> = {
  'passed': 'bcheck.good',
  'other-vault': 'bcheck.otherVault',
  'not-on-device': 'bcheck.notOnDevice',
  'not-this-share': 'bcheck.shareDifferent',
  'make-new': 'bcheck.makeNew',
  'unlock-to-compare': 'bcheck.shareNotUnlocked',
}

/** The answer as sentences, the verdict first and then what the file holds. `warn` marks what needs acting on. */
function sentencesOf(c: BackupCheck, t: TFn, secured: boolean): { text: string; warn: boolean }[] {
  if (!c.opens) return [{ text: t(storageErrorKey(new StorageError(c.refusal, ''), 'bcheck.failed')), warn: true }]
  const out: { text: string; warn: boolean }[] = []
  const say = (key: string, warn = false, vars?: Record<string, number>) => out.push({ text: t(key, vars), warn })
  const verdict = backupVerdict(c, secured)
  say(VERDICT_KEY[verdict], verdict !== 'passed')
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
    try {
      const raw = await file.text()
      const c = await checkBackup(raw, pass, vaultId)
      if (backupPassed(c, secured)) recordBackupChecked(vaultId)
      setResult(c)
      // The passphrase is not kept once it has been used, unless it is the one to type again.
      if (!(c.opens === false && c.refusal === 'wrong-passphrase')) setPass('')
    } catch {
      setReadErr(true)
    } finally {
      setBusy(false)
    }
  }
  const lines = result ? sentencesOf(result, t, secured) : readErr ? [{ text: t('bcheck.failed'), warn: true }] : []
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
