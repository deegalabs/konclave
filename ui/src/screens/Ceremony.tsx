import { useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { copyText } from '../clipboard'
import { Letterhead, Stepper } from '../components'
import CopyButton from '../CopyButton'
import { useT, useTr } from '../i18n'
import { createVaultDkg, setSelectedVault, markVaultUnlocked, shortAddr, humanError, type Vault } from '../api'
import { TestAmountsConfirm, useTestAmountsGate } from '../TestAmounts'
import { vaultFingerprint } from '../format'
import { quorumIsPossible } from '../dkg-ceremony'
import { creationClosed } from '../create-rule'
import { CreationClosed } from '../CreationClosed'

export default function Ceremony() {
  const t = useT()
  const tr = useTr()
  const nav = useNavigate()
  const [step, setStep] = useState(1) // 1 Define · 2 Invite · 3 Create
  // Empty, never a sample name: a prefilled example becomes the real vault or member name
  // whenever someone does not overwrite it (the hosted helper carries vaults whose members
  // are literally "Alice" and "Bob"). Placeholders show the shape without becoming data.
  const [name, setName] = useState('')
  const [members, setMembers] = useState<string[]>(['', '', ''])
  const [threshold, setThreshold] = useState(2)
  const [creating, setCreating] = useState(false)
  const [vault, setVault] = useState<Vault | null>(null)
  const [passphrase, setPassphrase] = useState<string | null>(null)
  // Confirm the word by re-typing it (not just a checkbox), so a lost/mistyped word is caught at
  // creation, not at first unlock when the share is already committed (#171).
  const [confirmWord, setConfirmWord] = useState('')
  const [wordCopied, setWordCopied] = useState(false)
  const [wordCopyFailed, setWordCopyFailed] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Test amounts only (TestAmounts.tsx). The network of a vault this screen creates is known only
  // once it exists, so the box is asked here whatever the network; unticked whenever the step changes.
  const { ok: testOk, setOk: setTestOk } = useTestAmountsGate(String(step))
  // The vault fingerprint: the PUBLIC anti-impostor code members compare out of band. Surfaced here
  // at creation - the moment it matters most (confirm everyone joined the SAME vault) - and again in
  // Settings (#160). Fingerprints the group verifying key, matching the identity Settings uses.
  const [fp, setFp] = useState<string | null>(null)

  useEffect(() => {
    if (!vault) return
    let on = true
    void vaultFingerprint(vault.group_pubkey).then((c) => { if (on) setFp(c) }).catch(() => { /* WebCrypto unavailable */ })
    return () => { on = false }
  }, [vault])


  const names = members.map((m) => m.trim()).filter(Boolean)
  const n = members.length
  const updateMember = (i: number, v: string) => setMembers((p) => p.map((m, idx) => (idx === i ? v : m)))
  const addMember = () => setMembers((p) => [...p, ''])
  const removeMember = (i: number) => setMembers((p) => (p.length > 2 ? p.filter((_, idx) => idx !== i) : p))

  function goConvidar() {
    setError(null)
    if (names.length < 2) { setError(t('ceremony.errMinMembers')); return }
    if (!quorumIsPossible(threshold, names.length)) { setError(t('ceremony.errBadQuorum')); return }
    if (threshold > n) setThreshold(n)
    setStep(2)
  }


  async function create() {
    if (creationClosed()) { setStep(1); return } // asked again where the vault starts
    setError(null)
    if (names.length < 2) { setError(t('ceremony.errMinMembers')); setStep(1); return }
    if (!testOk) return
    setCreating(true)
    const res = await createVaultDkg(name.trim() || 'Cofre', threshold, names)
    setCreating(false)
    if (res.ok) { setSelectedVault(res.vault.id); markVaultUnlocked(res.vault.id); setVault(res.vault); setPassphrase(res.passphrase ?? null) }
    else setError(humanError(t, res.error, res.detail))
  }

  // --- result ---
  if (vault) {
    return (
      <>
        <Letterhead right={<Link className="klab back" to="/dashboard">{t('common.backPanel')}</Link>} />
        <main className="page">
          <Stepper step={4} />
          <h1 className="h1 pine">{t('ceremony.createdTitle')}</h1>
          <div className="vmeta">{tr('ceremony.createdSubtitle')}</div>

          {passphrase && (
            <div className="word-box mt">
              <div className="word-head">{tr('ceremony.wordHead')}</div>
              <div className="word-value mono">{passphrase}</div>
              <div className="btns">
                <button className="btn ghost sm-btn" onClick={() => {
                  void (async () => { const ok = await copyText(passphrase); setWordCopied(ok); setWordCopyFailed(!ok) })()
                }}>
                  {wordCopied ? t('ceremony.wordCopied') : t('ceremony.wordCopy')}
                </button>
                {/* User-driven paper/PDF backup: the app never writes the secret to disk itself
                    (§6.3); printing is the member's own choice, like a seed-phrase backup. */}
                <button className="btn ghost sm-btn" onClick={() => window.print()}>{t('ceremony.wordPrint')}</button>
              </div>
              {wordCopyFailed && <p className="hint err" role="alert">{t('toast.copyFailed')}</p>}
              <div className="word-warn">
                {tr('ceremony.wordWarn')}
                <div className="hint mt-xs">{tr('ceremony.wordWarnHint')}</div>
              </div>
              <label className="field mt">
                <span>{t('ceremony.wordConfirm')}</span>
                <input
                  className="input mono"
                  value={confirmWord}
                  onChange={(e) => setConfirmWord(e.target.value)}
                  placeholder={t('ceremony.wordConfirmPlaceholder')}
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
              {confirmWord.trim().length > 0 && confirmWord.trim() !== passphrase && (
                <div className="hint warn">{t('ceremony.wordMismatch')}</div>
              )}
            </div>
          )}

          <span className="klab mt">{t('ceremony.vault')}</span>
          <div className="mono">{tr('ceremony.vaultQuorum', { name: vault.name, t: vault.threshold, n: vault.total })}</div>

          <span className="klab mt">{t('ceremony.receiveAddress')}</span>
          <div className="row-gap"><input className="input mono" value={vault.orchard_address} readOnly /></div>
          <div className="hint warn">{t('ceremony.orchardOnlyWarn')}</div>

          <span className="klab mt">{t('ceremony.groupKey')}</span>
          <div className="mono dim">{shortAddr(vault.group_pubkey, 10, 8)}</div>

          {fp && (
            <div className="fp-card mt" role="note" aria-label={t('members.fpTitle')}>
              <div className="fp-head">
                <span className="klab">{t('members.fpTitle')}</span>
                  <CopyButton value={fp} />
              </div>
              <div className="fp-code mono">{fp}</div>
              <div className="fp-help dim">{tr('ceremony.fpHelp')}</div>
            </div>
          )}

          <span className="klab mt">{t('ceremony.members')}</span>
          <table className="tbl razao">
            <tbody>
              {vault.member_list.map((m, i) => (
                <tr key={i}><td><b>{m.name}</b></td><td className="mono dim">{shortAddr(m.pubkey, 8, 6)}</td></tr>
              ))}
            </tbody>
          </table>

          <hr className="rule" />
          <div className="right">
            <button className="btn ok" onClick={() => nav('/dashboard')} disabled={!!passphrase && confirmWord.trim() !== passphrase}
              title={!!passphrase && confirmWord.trim() !== passphrase ? t('ceremony.confirmSavedWord') : ''}>{t('ceremony.goToVault')}</button>
          </div>
        </main>
      </>
    )
  }

  // --- creating ---
  if (creating) {
    return (
      <>
        <Letterhead right={<span className="klab">{t('ceremony.creating')}</span>} />
        <main className="page">
          <Stepper step={3} />
          <h1 className="h1">{t('ceremony.generatingTitle')}</h1>
          <div className="vmeta">{t('ceremony.generatingSubtitle')}</div>
          <div className="progress-bar"><span /></div>
        </main>
      </>
    )
  }

  if (creationClosed()) {
    return (
      <>
        <Letterhead right={<Link className="klab back" to="/">{t('common.backVaults')}</Link>} />
        <main className="page narrow"><CreationClosed as="h1" /></main>
      </>
    )
  }

  // --- form: step 1 Define · step 2 Invite ---
  return (
    <>
      <Letterhead right={<Link className="klab back" to="/">{t('common.backVaults')}</Link>} />
      <main className="page narrow">
        <Stepper step={step} />

        {step === 1 && (
          <>
            <h1 className="h1">{t('ceremony.createVault')}</h1>
            <p className="cap">{tr('ceremony.step1Cap')}</p>

            <label className="field"><span>{t('ceremony.vaultName')}</span>
              <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder={t('ceremony.vaultNamePlaceholder')} />
            </label>

            <span className="klab">{t('ceremony.whoCares')}</span>
            {members.map((m, i) => (
              <div key={i} className="row-gap mt-xs">
                <input className="input" value={m} onChange={(e) => updateMember(i, e.target.value)} placeholder={t('ceremony.personNamePlaceholder')} />
                <button className="row-del" title={t('common.remove')} onClick={() => removeMember(i)} disabled={members.length <= 2}>×</button>
              </div>
            ))}
            <div className="mt-sm"><button className="btn ghost sm-btn" onClick={addMember}>{t('ceremony.addPerson')}</button></div>

            <div className="field mt"><span>{t('ceremony.howManyApprovals')}</span>
              <div className="selq">
                <select className="box" aria-label={t('ceremony.howManyApprovals')} value={threshold} onChange={(e) => setThreshold(Number(e.target.value))}>
                  {Array.from({ length: Math.max(n - 1, 1) }, (_, i) => i + 2).map((q) => <option key={q} value={q}>{q}</option>)}
                </select>
                <span className="selq-unit"> {t('ceremony.ofNPeople', { n })}</span>
              </div>
              <div className="hint">{t('ceremony.quorumHint', { threshold, approvals: threshold === 1 ? t('ceremony.approvalSingular') : t('ceremony.approvalPlural') })}</div>
            </div>

            {error && <div className="hint err mt" role="alert">{error}</div>}
            <hr className="rule" />
            <div className="right"><button className="btn ok" onClick={goConvidar}>{t('ceremony.invitePeople')}</button></div>
          </>
        )}

        {step === 2 && (
          <>
            <h1 className="h1">{t('ceremony.inviteTitle')}</h1>
            <p className="cap">{tr('ceremony.step2Cap')}</p>

            <div className="invite-list">
              {names.map((nm, i) => (
                <div className="invite" key={i}>
                  <div className="invite-top">
                    <span className="invite-name">{nm}</span>
                    <span className="invite-tag">{i === 0 ? t('ceremony.inviteHost') : t('ceremony.inviteGuest')}</span>
                  </div>
                  <div className="invite-code">
                    <span className="dim">{t('ceremony.inviteFromDevice')}</span>
                  </div>
                </div>
              ))}
            </div>

            <div className="confirm mt">{tr('ceremony.localSharesNote')}</div>
            <TestAmountsConfirm id="ceremony-testonly" checked={testOk} onChange={setTestOk} />
            <p className="cap" id="ceremony-testonly-why" role="status">{testOk ? '' : t('testAmounts.tickToStart')}</p>

            {error && <div className="hint err mt" role="alert">{error}</div>}
            <hr className="rule" />
            <div className="row-gap center-between">
              <button className="btn ghost" onClick={() => setStep(1)}>{t('common.back')}</button>
              <button className="btn ok" onClick={create} disabled={!testOk} aria-describedby="ceremony-testonly-why">{t('ceremony.createNowDkg')}</button>
            </div>
          </>
        )}
      </main>
    </>
  )
}
