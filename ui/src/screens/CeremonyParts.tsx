// The vault-creation screens that are about people rather than machines: handing out the invite,
// comparing the code, and stopping. Kept apart from NetVault so the copy that carries the security
// (the PIN travels apart; each person reads THEIR code first; an unknown name is a stop) is in one
// place.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { copyText } from '../clipboard'
import { useT, type TFn } from '../i18n'
import { GOV_LABEL_KEY, GOV_NOTE_KEY } from '../governance-words'
import type { Governance } from '../storage'
import encodeQR from '@paulmillr/qr'
import { formatInvite, formatRoomPin, spokenRoomPin, inviteLink, MIN_PIN_LENGTH } from '../net'

/** The status line of a step that waits on other people. It stays mounted for the whole step, so a
 *  screen reader hears its text change rather than missing a region that arrived already filled
 *  (a11y audit); it is empty until there is something to wait for. While `busy`, a small spinner
 *  sits beside the sentence so the screen does not look frozen (Daniel, 16/10); the sentence is the
 *  status and the spinner is decorative. */
export function WaitLine({ busy, children }: { busy: boolean; children?: ReactNode }) {
  return (
    <p className="cv-seatlabel cv-wait" role="status">
      {busy && <span className="loader-ring sm" aria-hidden="true" />}
      <span>{children}</span>
    </p>
  )
}

/** What the save step says while others have not saved: how many have, then who is left, so the wait
 *  visibly moves even without motion. One sentence for both creation screens. */
export function saveWaitText(total: number, waiting: string[], t: TFn): string {
  const saved = Math.max(0, total - waiting.length)
  return t('net.wait.saved', { saved, total, names: waiting.join(', ') })
}

/** Visually the code; to a screen reader, its characters one by one, group by group. */
export function CodeText({ code, label, className }: { code: string; label: string; className?: string }) {
  const groups = code.split('-')
  return (
    <div className={'net-code ' + (className ?? '')}>
      <span aria-hidden="true">{groups.map((g, i) => <span key={i} className="cv-group">{g}{i < groups.length - 1 ? '-' : ''}</span>)}</span>
      <span className="sr-only">{`${label}: ${groups.map((g) => g.split('').join(' ')).join(', ')}`}</span>
    </div>
  )
}

/** Focus a screen's heading when it appears, so the change is announced and focus stays inside. */
function useFocusOnMount<T extends HTMLElement>() {
  const ref = useRef<T>(null)
  useEffect(() => { ref.current?.focus() }, [])
  return ref
}

/** The QR, drawn once per showing (a status message re-renders the card; it must not re-encode). */
function InviteQr({ link }: { link: string }) {
  const t = useT()
  const svg = useMemo(() => encodeQR(link, 'svg'), [link])
  return (
    <div className="cv-invite-qr" role="img" aria-label={t('net.invite.qrAlt')}
      dangerouslySetInnerHTML={{ __html: svg }} />
  )
}

/** The part of the invite that is built from the code alone: the code, the link, copy, share and
 *  the QR. It has no `pin` in scope on purpose, so nothing here can carry it; `children` (the PIN
 *  block) is rendered between the status line and the QR and is the only thing that knows the PIN.
 *  The code and the QR are not in the tree until the creator asks (#625): they are absent, not
 *  covered, and a new invite is a new mount, so each starts hidden. */
function InviteLinks({ code, children }: { code: string; children?: ReactNode }) {
  const t = useT()
  const link = inviteLink(code)
  const [status, setStatus] = useState('')
  const [showCode, setShowCode] = useState(false)
  const [showQr, setShowQr] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  const frame = useRef<number | undefined>(undefined)
  useEffect(() => () => { window.clearTimeout(timer.current); window.cancelAnimationFrame(frame.current!) }, [])
  const say = (text: string) => {
    window.clearTimeout(timer.current) // an older message must not wipe this one
    window.cancelAnimationFrame(frame.current!)
    // Empty first, then the text on the next frame: a repeated message is a change a screen reader
    // announces, instead of the same text set over itself.
    setStatus('')
    frame.current = window.requestAnimationFrame(() => {
      setStatus(text)
      timer.current = window.setTimeout(() => setStatus(''), 2500)
    })
  }
  const act = async (what: 'share' | 'link' | 'code') => {
    if (what === 'share' && navigator.share) {
      try { await navigator.share({ url: link }); return } catch { /* cancelled: nothing to say */ return }
    }
    const ok = await copyText(what === 'code' ? code : link)
    say(ok
      ? (what === 'code' ? t('net.invite.codeCopied') : t('net.invite.linkCopied'))
      : showCode
        ? t('net.invite.copyFailedHold')
        : t('net.invite.copyFailedShow'))
  }
  // The labels say what a press does; a pressed state on top of a flipping label reads as the opposite.
  return (
    <>
      {showCode
        ? <CodeText code={formatInvite(code)} label={t('net.invite.codeLabel')} className="cv-invite-code" />
        : (
          <>
            <button type="button" className="net-code cv-invite-code cv-invite-hidden" aria-describedby="cv-invite-hint" onClick={() => void act('code')}>
              <span aria-hidden="true">{'•'.repeat(12)}</span>
              <span className="sr-only">{t('net.invite.copyCode')}</span>
            </button>
            <p id="cv-invite-hint" className="cv-seatlabel">{t('net.invite.codeHiddenHint')}</p>
          </>
        )}
      <button type="button" className="cv-linkbtn" onClick={() => { setShowCode((v) => !v); say(showCode ? t('net.invite.codeHiddenSaid') : t('net.invite.codeShownSaid')) }}>
        {showCode ? t('net.invite.hideCode') : t('net.invite.showCode')}
      </button>
      <div className="cv-invite-actions">
        {typeof navigator.share === 'function' && (
          <button type="button" className="net-btn primary" onClick={() => void act('share')}>{t('net.invite.share')}</button>
        )}
        <button type="button" className={'net-btn' + (typeof navigator.share === 'function' ? '' : ' primary')} onClick={() => void act('link')}>
          {t('net.invite.copyLink')}
        </button>
        <button type="button" className="net-btn" onClick={() => void act('code')}>{t('net.invite.copyCodeOnly')}</button>
        <button type="button" className="net-btn" onClick={() => { setShowQr((v) => !v); say(showQr ? t('net.invite.qrHiddenSaid') : t('net.invite.qrShownSaid')) }}>
          {showQr ? t('net.invite.hideQr') : t('net.invite.showQr')}
        </button>
      </div>
      <p className="cv-status" role="status">{status}</p>
      {children}
      {showQr && (
        <>
          <InviteQr link={link} />
          <p className="cv-seatlabel">{t('net.invite.qrWarn')}</p>
        </>
      )}
    </>
  )
}

/** The invite the creator hands out: the code, a link that opens the join screen, its QR, and the
 *  PIN to say on a call. Only the PIN block lives here; everything built from the code is in
 *  `InviteLinks`, which is never given the PIN. */
export function InviteCard({ code, pin }: { code: string; pin: string }) {
  const t = useT()
  const [showPin, setShowPin] = useState(false)
  const [pinNote, setPinNote] = useState('') // the spoken PIN, for a screen reader only
  return (
    <div className="cv-invite">
      <p className="cv-lead">{t('net.invite.callFirst')}</p>
      <InviteLinks code={code}>
        <span className="sr-only" role="status">{pinNote}</span>
        <div className="cv-warn" role="note">
          <strong>{t('net.invite.pinApart')}</strong>{' '}
          {t('net.invite.pinOnCall')}
          <span className="cv-pin">
            {t('net.create.roomPin')}: {showPin
              ? <span className="cv-pin-value"><span aria-hidden="true">{formatRoomPin(pin)}</span><span className="sr-only">{spokenRoomPin(pin)}</span></span>
              : <><span className="cv-pin-value" aria-hidden="true">{'•'.repeat(Math.max(MIN_PIN_LENGTH, pin.length))}</span><span className="sr-only">{t('net.invite.pinHidden')}</span></>}{' '}
            {/* The label says what a press does; a pressed state on top of a flipping label reads as
                the opposite ("hide, pressed"). */}
            <button type="button" className="cv-linkbtn" aria-label={showPin ? t('net.invite.hidePin') : t('net.invite.showPin')} onClick={() => { setShowPin((v) => !v); setPinNote(showPin ? '' : t('net.invite.pinSaid', { pin: spokenRoomPin(pin) })) }}>
              {showPin ? t('net.invite.hide') : t('net.invite.show')}
            </button>
          </span>
        </div>
      </InviteLinks>
    </div>
  )
}

/** Confirm unlocks once every other listed person is checked. Pure, so it is tested on its own. */
export function confirmReady(checked: boolean[], mySeat: number): boolean {
  return checked.every((c, i) => c || i + 1 === mySeat)
}

/** The code every member compares with every other before anything secret is sent. Confirm only
 *  unlocks once each other listed person is checked; a difference, a stranger or a missing person
 *  is a stop, not a retry. */
export function CodeCheck({ code, names, quorum, total, governance, vaultName, mySeat, onConfirm, onMismatch }: {
  code: string
  names: string[]
  /** The ceremony's own t and n, which the code covers: read here, before anyone confirms (#1282). */
  quorum: number
  total: number
  /** The governance mode, which the code also covers, named as the form and Settings name it (#1286). */
  governance: Governance
  vaultName?: string
  mySeat: number
  onConfirm: () => void
  onMismatch: () => void
}) {
  const t = useT()
  const heading = useFocusOnMount<HTMLHeadingElement>()
  const [checked, setChecked] = useState<boolean[]>(() => names.map(() => false))
  const ready = confirmReady(checked, mySeat)
  const others = names.length - 1
  const done = checked.filter((c, i) => c && i + 1 !== mySeat).length
  const who = names.map((n, i) => (i + 1 === mySeat ? t('net.check.you') : n || t('net.check.noName', { n: i + 1 }))).join(', ')
  return (
    <div className="cv-codecheck">
      <span className="rd-eyebrow">{t('net.check.eyebrow')}</span>
      <h2 className="cv-title" tabIndex={-1} ref={heading}>{t('net.check.title')}</h2>
      {vaultName && <p className="cv-headcount">{t('net.check.vault', { name: vaultName })}</p>}
      <p className="cv-headcount">{t('net.check.people', { count: names.length, who })}</p>
      <p className="cv-headcount"><strong>{t('vaults.quorumOf', { t: quorum, n: total })}.</strong> {t(quorum === total ? 'ceremony.quorumHelpAll' : 'ceremony.quorumHelp', { t: quorum, n: total })}</p>
      <p className="cv-headcount"><strong>{t(GOV_LABEL_KEY[governance])}.</strong> {t(GOV_NOTE_KEY[governance])}</p>
      <CodeText code={code} label={t('net.check.codeLabel')} className="cv-code-big" />
      <p className="cv-lead">{t('net.check.lead')}</p>
      <p className="cv-hint">{t('net.check.hint')}</p>
      <fieldset className="cv-codecheck-list">
        <legend className="sr-only">{t('net.check.legend')}</legend>
        {names.map((name, i) => {
          if (i + 1 === mySeat) {
            return <div key={i} className="cv-codecheck-row me">{name ? t('net.check.me', { name }) : t('net.check.meUnnamed')}</div>
          }
          const id = `cv-check-${i}`
          const twice = !!name && names.filter((x) => x.trim().toLowerCase() === name.trim().toLowerCase()).length > 1
          return (
            <div key={i} className={'cv-codecheck-row' + (name && !twice ? '' : ' unknown')}>
              <input id={id} type="checkbox" checked={checked[i] ?? false} aria-describedby={twice ? `${id}-twice` : undefined}
                onChange={(e) => setChecked((c) => c.map((v, j) => (j === i ? e.target.checked : v)))} />
              <label htmlFor={id}>
                {twice
                  ? t('net.check.readTwice', { name, n: i + 1 })
                  : name
                  ? t('net.check.read', { name })
                  : t('net.check.unnamed', { n: i + 1 })}
              </label>
              {twice && (
                <span className="cv-govnote" id={`${id}-twice`}>
                  {t('net.check.twice', { name })}
                </span>
              )}
            </div>
          )
        })}
      </fieldset>
      <p className="cv-seatlabel" id="cv-check-count" role="status">{t('net.check.count', { done, others })}</p>
      <div className="cv-invite-actions">
        <button type="button" className="rd-enter primary cv-primary" disabled={!ready} aria-describedby="cv-check-count" onClick={onConfirm}>
          {t('net.check.confirm')}
        </button>
        <button type="button" className="cv-stop" onClick={onMismatch}>
          {t('net.check.stop')}
        </button>
      </div>
    </div>
  )
}

/** What a stopped creation shows: why, and the one thing to do next. */
export function StopPanel({ message }: { message: string }) {
  const t = useT()
  const heading = useFocusOnMount<HTMLHeadingElement>()
  return (
    <div className="cv-stopped">
      <h2 className="cv-title" tabIndex={-1} ref={heading}>{t('net.stop.title')}</h2>
      <p className="net-error" role="alert">{message}</p>
      <button type="button" className="rd-enter primary cv-primary" onClick={() => window.location.reload()}>
        {t('net.stop.again')}
      </button>
    </div>
  )
}
