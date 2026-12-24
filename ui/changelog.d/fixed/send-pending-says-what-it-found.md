- **On the local bridge (`konclave serve`), a payment whose send may be on the network stays held past its deadline.**
  It keeps reserving its funds, and is shown as held rather than expired, until the network is
  checked. The hosted coordinator does not hold a payment this way.
  A check that closed a send but could not read the payment back now says to reload, instead of
  showing nothing.
  With the hosted coordinator too, the send confirmation now closes if Send stops being available while it is open,
  and does not reopen by itself. An approval that is past
  its deadline shows as expired with no Approve or Refuse.
