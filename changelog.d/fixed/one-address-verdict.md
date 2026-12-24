- **A valid address the vault cannot pay is refused by name, never as "invalid".** The coordinator and
  the local bridge (`konclave serve`) now read one verdict on a destination. A newer unified address (`zu1`,
  `tu1`) with an Orchard receiver is accepted; the bridge used to call it unrecognized. A TEX address
  is refused as a TEX address; the bridge used to count it as payable. A Sapling-only address,
  an address of another network and a Sprout address are each refused with their own reason, and the
  refusal carries a stable `reason` code beside its text (#1187, #1292). A refusal now asks for a
  shielded address that accepts Orchard instead of one that starts with `u1`, since a payable `zu1`
  address does not start with it; an address of another network is no longer worded as a testnet address.
