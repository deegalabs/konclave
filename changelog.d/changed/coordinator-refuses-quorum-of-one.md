- **The coordinator answers a vault with a quorum of 1 with a clear error (#589).** It says a vault
  needs at least 2 approvals. Both create screens have offered 2 as the lowest choice since v0.17.0.
  Since v0.18.0 the coordinator already refused such a registration, with a general message. A vault
  registered with a quorum of 1 before that could not have signed a payment, because the signing
  library needs at least 2 signers.
