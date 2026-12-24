- **The coordinator's "insufficient funds" refusal says whether the figure it asks for counts the
  network fee.** A new `fee_included` field: false when the amount alone is above the balance. The app
  words the message from it (#1016). No rule about what is refused changed.
