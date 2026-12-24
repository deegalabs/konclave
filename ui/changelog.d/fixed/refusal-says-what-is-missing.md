- **A payment the vault cannot fund now says how much the vault can spend and how much the payment
  needs.** The coordinator refused it with both figures and the app dropped them, so the message was
  only "not enough balance", next to an available balance that covered the amount and the fee on
  screen. The figures now show when proposing a payment or a payroll, and when sending one, where what
  the vault can spend stays hidden while amounts are hidden (#1016). The message also says that the
  coordinator counts the fee at the higher of its two rates, so the fee charged can be lower. Still
  open: the fee shown before proposing does not count that reserve and assumes the balance is in one or
  two parts, so the screen can still say an amount fits and the coordinator refuse it.
