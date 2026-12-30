- **A payment the vault cannot fund now says how much the vault can spend and how much the payment
  needs.** The coordinator refused it with both figures and the app dropped them, so the message was
  only "not enough balance", next to an available balance that covered the amount and the fee on
  screen. The figures now show when proposing a payment or a payroll, and when sending one, where what
  the vault can spend stays hidden while amounts are hidden (#1016). The message also says why the fee
  can be more than the estimate on screen (it depends on how the vault holds its balance: one received
  in several parts, for example, can cost more to send), and that the coordinator counts it at the
  higher of its two rates, so the fee charged can be lower. When sending, it says to add funds: the
  approved payment holds its amount until it expires, so a new one can only use what is left. The
  signing panel and the proposal page now give what is missing as a minimum, because it comes from the
  estimated fee. The signing panel's own sentence for a vault that is short showed how much was
  missing even while amounts were hidden, and next to the payment and the fee that gave the vault's
  balance away; it is hidden there now too. Still open: before proposing, the screen does not show
  that a balance received in several parts can cost more to send, so it can still say an amount fits
  and the coordinator refuse it.
