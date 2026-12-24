- **The in-app guide says what reconciling does with a payment whose send is on record.** The
  lifecycle page now names the one exception to "every transition is guarded" (a payment found mined
  that read ready, superseded or expired is recorded as sent), and the reconciliation entry says
  that on the local bridge (`konclave serve`) such a payment is held rather than invalidated, and recorded as sent once the wallet shows it mined.
