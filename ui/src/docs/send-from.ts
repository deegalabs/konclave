// When the list of wallets that send to a vault was last checked (#310). One date, read by the docs
// page that holds the list and by Receive, which links to it. A wallet list goes stale: the one in
// #310 was from August 2026, and by December two of its four wallets no longer sent. So the page
// says when it was checked, and checking it again means changing this date with the list.
//
// Checked on 2026-12-19 against each wallet's own release notes, after the network upgrade of
// 2026-12-17 (NU8, block 3,685,000): Zodl Android 3.23.0 (2026-12-18), Zingo mobile 3.1.1
// (2026-12-16) and Zkool 6.40.1 (2026-12-17) each state support for it.
export const SEND_FROM_CHECKED = '2026-12-19'

/** A `YYYY-MM-DD` date as the page and Receive say it: "December 19, 2026" / "19 de dezembro de 2026". */
export function checkedOn(iso: string, locale: 'pt-BR' | 'en'): string {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString(locale === 'en' ? 'en-US' : 'pt-BR', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
  })
}
