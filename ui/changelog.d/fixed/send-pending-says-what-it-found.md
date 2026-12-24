- **On the local bridge (`konclave serve`), a payment whose send may be on the network stays held past its deadline.**
  It keeps reserving its funds, and is shown as held rather than expired, until the network is
  checked. With the hosted coordinator nothing changes.
  A check that closed a send but could not read the payment back now says to reload, instead of
  showing nothing.
  The send confirmation closes with its Send and does not reopen by itself. An approval that is past
  its deadline shows as expired with no Approve or Refuse.
