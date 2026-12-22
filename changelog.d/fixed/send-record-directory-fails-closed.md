- **A send-record folder that could not be listed no longer counts as "nothing held".**
  When the vault was reconciled or the helper started, any error listing a vault's send records other
  than "it does not exist" was read as an empty folder, and so was a record folder entry or a vault
  entry that could not be looked at, and the start-up line said nothing was held. A send itself was never affected: it reads its own record and
  refuses on any error. Now only a missing folder means nothing is held, and the screen says that the
  device could not read its records, rather than that a send of the payment is on record. It needed a
  fault on the host's own disk, not anyone's request.
