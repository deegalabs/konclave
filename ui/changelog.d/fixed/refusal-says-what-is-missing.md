- **A payment the vault cannot fund now says how much the vault has and how much the payment needs.**
  The coordinator refused it with both figures and the app dropped them, so the message was only "not
  enough balance", next to an available balance that covered the amount and the fee on screen. The
  figures now show when proposing a payment or a payroll, and when sending one (#1016). Still open: the
  fee shown before proposing assumes the balance is in one or two parts, so a vault whose balance is in
  many small parts can still be refused an amount the screen says fits.
