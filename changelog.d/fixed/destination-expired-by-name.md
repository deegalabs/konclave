- **An expired address is refused by name.** When the wallet library refuses a destination for its
  ZIP 316 expiry (expired, or expiring before the transaction could be mined), the signer now says
  so in a form the coordinator and the local bridge (`konclave serve`) read, and both answer with reason
  `destination_expired` and, for a payroll, the line. Before, the send failed with the library's
  debug text. The rule stays in the library; nothing here re-checks an expiry (#1053).
  The refusal names a line only if the request sent it and it is still on screen. Before, a line
  number the request did not have, or a row since removed, was shown as the coordinator gave it.
