// The rule the create screen offers: how many devices, and what it recommends when every device has
// to sign. One module so the cap the stepper enforces and the rule the warning recommends cannot
// drift apart (#839: the stepper stopped at 5 and the warning still recommended "5 of 6").

/** The most devices the create screen offers (#839). A creation accepts up to MAX_SEATS (16, the seat
 *  certificates' bound); the screen stays at 5 until a creation with more devices has been tested. */
export const CREATE_DEVICE_CAP = 5

/** Whether new vaults are closed. They are: funds in this kind of vault will likely be frozen when
 *  Zcash deploys its interim post-quantum protocol (TestAmounts.tsx), so no screen starts or joins
 *  one. The one rule every way in asks, and the functions that start a vault ask it again. There is
 *  no setting that reopens it. Vaults that exist do not ask: opening, paying, signing, restoring and
 *  finishing the registration of a vault whose keys exist stay as they were. It closes this app's
 *  screens only: the coordinator is unchanged, so an older copy of the app can still create one. */
export function creationClosed(): boolean {
  return true
}

type Pe = (pt: string, en: string) => string

/** The rule to recommend instead of t of t: one device more, so losing one does not lock the funds;
 *  at the cap the screen cannot add a device, so one signature fewer on the same devices. */
export function recommendedRule(t: number): { t: number; n: number } {
  return t < CREATE_DEVICE_CAP ? { t, n: t + 1 } : { t: CREATE_DEVICE_CAP - 1, n: CREATE_DEVICE_CAP }
}

/** The warning under a rule where every device has to sign (t of t). A member's backup restores their
 *  seat on a new device (docs/RECOVERY.md, procedure A), so what locks the funds is losing a device
 *  and its backup, not the device alone (#1049). */
export function noMarginWarning(t: number, pe: Pe): string {
  const r = recommendedRule(t)
  return pe(
    `Se um aparelho for perdido e o backup dele também, os fundos ficam presos, sem como recuperar. Recomendamos ${r.t} de ${r.n}.`,
    `If one device is lost and its backup too, the funds are locked, with no way to recover. We recommend ${r.t} of ${r.n}.`,
  )
}
