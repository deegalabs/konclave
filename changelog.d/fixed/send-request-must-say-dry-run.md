- **The local bridge sends a payment only when the request says so.** Before, the desktop's local
  bridge read a send request that was malformed, or did not say whether it was a rehearsal, as an
  ordinary send, so a request meant only to rehearse a payment could move funds. The app's own
  screens always sent a complete request, so only another program talking to the bridge could
  meet this. Now the bridge answers with a clear error and sends nothing.
