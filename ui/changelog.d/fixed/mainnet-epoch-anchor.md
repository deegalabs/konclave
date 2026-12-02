- **A single payment's fee estimate counts the actions mainnet charges for (#918).** The payment
  screen, the proposal and the signing panel estimated a payment from one note at three actions; such
  payments have two. The estimate now counts two, still priced at 5,000 zatoshis an action, the higher
  of the two rates a device accepts: 0.0001 ZEC where it showed 0.00015 (since 19 November a wallet
  following ZIP 2009 pays 2,000 zatoshis for such a payment). A payment that spends more than one note
  can need more actions than the estimate counts. The device's reading of the network's clock counts
  from the NU7 block instead of NU6.3.
