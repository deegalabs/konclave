// Is this address the vault's own? (#691)
//
// The signing gate treats an output to the vault's own receivers as change and ignores it
// (`matchesApprovedPayment`), so a payment proposed to the vault's own address is refused by every
// device at the last step, after the quorum approved it. The payment and payroll screens ask the
// same question up front, with the same receivers (`ourReceiversFrom`, from this device's record)
// and the same comparison (`paysOurselves`), so the screen and the gate cannot disagree about what
// the vault's own address is. A device that has not loaded the vault's receivers knows nothing to
// be its own and answers no, as the gate does; the gate still refuses at signing.
import { useEffect, useState } from 'react'
import { ourReceiversFrom, paysOurselves } from './approved-payment'
import { listVaults } from './storage'
import { ensureWasm } from './wasm-ready'
import { uaReceiver } from './wasm-pkg/konclave_wasm.js'

export type IsOwnAddress = (addr: string) => boolean
export const notOwn: IsOwnAddress = () => false

/** The question for one set of receivers. Pure; `decode` is `uaReceiver`, injected for the test.
 *  An address that does not decode is not the vault's own (the prefix rule already speaks for it). */
export function ownAddressTest(ours: string[] | null, decode: (ua: string) => string): IsOwnAddress {
  if (!ours) return notOwn
  return (addr) => {
    let r: string
    try { r = decode(addr.trim()) } catch { return false }
    return paysOurselves(r, ours)
  }
}

/** The vault's own-address test for a screen, from this device's record of the vault. */
export function useOwnAddress(vaultId: string | null): IsOwnAddress {
  const [test, setTest] = useState<IsOwnAddress>(() => notOwn)
  useEffect(() => {
    let on = true
    setTest(() => notOwn)
    if (!vaultId) return
    void (async () => {
      try {
        await ensureWasm()
        const rec = (await listVaults()).find((v) => v.id === vaultId)
        const t = ownAddressTest(ourReceiversFrom(rec, uaReceiver), uaReceiver)
        if (on) setTest(() => t)
      } catch { /* no record, no module: nothing is known to be the vault's own */ }
    })()
    return () => { on = false }
  }, [vaultId])
  return test
}
