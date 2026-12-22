- **The desktop app no longer marks a payment that went out as superseded, and a sent payment whose
  broadcast answer was lost no longer stays ready.** When the app's reconcile ran after a payment had
  left the vault, the balance had dropped by that very payment, and the payment itself could be
  marked superseded as if another device had spent its funds. A payment whose broadcast answer never
  came back stayed ready on the screen even after it was mined. Reconcile now reads the record of each
  send, leaves a payment with a send on record alone while it is not mined, and records it as sent
  (then confirmed) once the wallet shows it mined, the way the hosted coordinator already did.
