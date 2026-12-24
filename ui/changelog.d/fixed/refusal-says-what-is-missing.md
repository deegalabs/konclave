- **A payment the vault cannot fund now says how much the vault can spend and how much the payment
  needs.** The coordinator refused it with both figures and the app dropped them, so the message was
  only "not enough balance", next to an available balance that covered the amount and the fee on
  screen. The figures now show when proposing a payment or a payroll, and when sending one, where what
  the vault can spend stays hidden while amounts are hidden (#1016). The message also says that the
  coordinator counts the fee at the higher of its two rates, so the fee charged can be lower. The
  signing panel's own sentence for a vault that is short showed how much was missing even while amounts
  were hidden, and next to the payment and the fee that gave the vault's balance away; it is hidden
  there now too. Still open: before proposing, the screen does not show that a balance received in several parts can cost
  more to send, so it can still say an amount fits and the coordinator refuse it.
