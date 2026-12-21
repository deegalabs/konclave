- **A payment's send record is kept durably from the first payment of a vault.** The coordinator
  and the desktop's local bridge write a record before they broadcast a payment. When that record
  was the vault's first, the directories created to hold it were not themselves written to disk
  before the broadcast, so a machine crash at that moment could lose the record. Each new
  directory is now written to disk before the record counts as written.
