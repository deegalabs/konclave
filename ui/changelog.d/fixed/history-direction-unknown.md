- **The vault history no longer calls a transaction "received" when the app cannot tell.** On **Add
  funds**, every transaction the vault had no record of sending read "received", and for a moment
  after the screen opened all of them did. A payment that reached the network without being recorded
  could therefore look like money coming in. Such a transaction now reads "in or out", with a line
  above the list that says what that means. The app cannot yet prove that a transaction is a
  deposit, so deposits read "in or out" too. The message shown when the app loses contact during a
  send now says not to send again yet, that a new transaction may be that payment even if it does
  not read as sent, and that finding none does not prove it stayed.
