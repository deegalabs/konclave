- **With the local bridge (`konclave serve`), a payment whose send is on record is shown as "May be on the network", not as ready to sign and send.**
  The Dashboard, the proposals list, the proposal screen and the "since you last looked" list now agree:
  no "Sign and send" for it, a "Check the network" button instead, and its own group in the list. Send
  returns only after the record is settled, with its preview and confirmation. Local bridge only: with
  the hosted coordinator nothing changes.
