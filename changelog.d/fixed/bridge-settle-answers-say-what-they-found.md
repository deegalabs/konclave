- **The check of the network on the local bridge (`konclave serve`) answers more exactly.** When the proposal could not
  be read back after a check that closed a send, the answer was an empty success; it now tells the
  screen to read the payment again, and the screen says so. A refusal because the records cannot
  be listed names the proposal's real state, not always "ready", and a held payment with no known
  expiry no longer reports a block 0. The notes on the reconcile route no longer say it reads
  fresh chain state: it reads each wallet as of its last sync.
