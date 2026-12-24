- **On the local bridge (`konclave serve`), a payment whose send is on record and not settled no longer reads as ready to send.**
  After a send whose answer was lost, the proposal came back as ready, and the screen did not say that a
  send was on record. The bridge now says on the proposal itself that a send is on record (with its txid when it has one, or that the record
  cannot be read), and the screen shows "May be on the network" with a "Check the network" button
  in place of Send. The payment keeps reserving its funds until it is settled. This is the local bridge
  only; the hosted coordinator is unchanged.
  A held payment is never expired by the device's clock either: it stays held, reserving its funds,
  past its deadline until the network is checked.
