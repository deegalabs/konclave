- **On the desktop app, reconciling the vault no longer marks a payment that went out as superseded.**
  The route behind "reconcile" took a payment whose broadcast answer was lost, still showing as
  ready, for a reservation the chain could not fund, because the balance had dropped by that very
  payment, and marked it superseded. It now reads the record each send leaves, leaves such a payment
  alone while its transaction is not mined, and records it as sent, then confirmed, once the wallet
  the send used shows it mined. The app does not run this on its own: it happens when the vault is
  reconciled.
