- **The coordinator's "insufficient funds" refusal says how the figure it asks for counts the network
  fee.** A new `fee` field: `highest_rate` for the funding check, which counts the higher of the two
  fee rates whatever the send will be charged, or `not_counted` when the amount alone is above the
  balance. The app words the message from it (#1016). No rule about what is refused changed.
