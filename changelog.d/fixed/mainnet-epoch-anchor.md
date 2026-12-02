- **The signing crates place mainnet's clock on the NU7 block (#918).** A device turns its clock into
  a block height to judge a transaction's expiry. It counted from the NU6.3 activation, so since NU7
  shortened blocks to 25 seconds its figure has drifted from the chain. It now counts from block 3,543,405, read on
  2026-12-02 from three lightwalletd servers and a block explorer. A payment from one note is now
  estimated at two actions, which is what such payments were charged on mainnet, so the estimate shown
  before signing matches the fee.
