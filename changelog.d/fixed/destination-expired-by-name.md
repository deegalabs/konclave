- **An expired address is refused by name.** When the wallet library refuses a destination for its
  ZIP 316 expiry (expired, or expiring before the transaction could be mined), the signer now says
  so in a form the coordinator and the desktop's local bridge read, and both answer with reason
  `destination_expired` and, for a payroll, the line. Before, the send failed with the library's
  debug text. The rule stays in the library; nothing here re-checks an expiry (#1053). A line is named only if the request had it: a payment
  names none, and a line past the last one sent is not named.
