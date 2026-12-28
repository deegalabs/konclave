- **The vault history no longer calls a transaction "received" when the app cannot tell.** On **Add
  funds**, every transaction the vault had no record of sending read "received", and for a moment
  after the screen opened all of them did. A payment that reached the network without being recorded
  could therefore look like money coming in. Such a transaction now reads "not identified", with a
  line under the list that says what that means. The list cannot yet prove that a transaction is a
  deposit, so deposits read "not identified" too. The message shown when the app loses contact during
  a send now says to look for a new transaction, even one that does not read as sent.
