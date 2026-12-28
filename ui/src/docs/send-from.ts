// When the list of wallets that send to a vault was last checked (#310). One date, read by the docs
// page that holds the list and by Receive, which links to it. A wallet list goes stale: the one in
// #310 was from August 2026, and by December two of its four wallets no longer sent. So the page
// says when it was checked, and checking it again means changing this date with the list.
//
// Checked on 2026-12-19 against each wallet's own release notes, after the network upgrade of
// 2026-12-17 (NU8, block 3,685,000). The sources, so the next check starts from them:
//   - Zodl Android 3.23.0 (2026-12-18), https://github.com/zodl-inc/zodl-android/releases
//   - Zodl iOS 3.23.0 (2026-12-18), the App Store listing,
//     https://itunes.apple.com/lookup?bundleId=co.electriccoin.secant-mainnet&country=us
//   - Zingo mobile 3.1.1 (2026-12-16), https://github.com/zingolabs/zingo-mobile/releases
//   - Zkool 6.40.1 (2026-12-17), https://github.com/hhanh00/zkool2/releases
// Each states support for NU8. The two that no longer send:
//   - Ywallet "will not be updated for Ironwood", last release 2026-06-04: the forum post of
//     2026-08-20, https://forum.zcashcommunity.com/t/ironwood-is-here-updated-wallets-libraries-aug-20/56557
//   - Nighthawk ended outgoing ZEC in its announcement of 2025-11-28, read in the App Store
//     history, https://apps.apple.com/us/app/nighthawk-wallet/id1524708337
// Exchanges ("most send only transparent ZEC, and many refuse a shielded address"):
//   - https://z.cash/wallets/ marks shielded withdrawals on four services only
//   - a community test found four services refusing unified addresses,
//     https://dev.to/dpeluola/can-you-withdraw-shielded-zec-i-tested-4-big-services-none-can-2jek
export const SEND_FROM_CHECKED = '2026-12-19'

/** A `YYYY-MM-DD` date as the page and Receive say it: "December 19, 2026" / "19 de dezembro de 2026". */
export function checkedOn(iso: string, locale: 'pt-BR' | 'en'): string {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString(locale === 'en' ? 'en-US' : 'pt-BR', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
  })
}
