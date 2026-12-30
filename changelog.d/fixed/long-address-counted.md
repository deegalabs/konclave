- **A payment to a very long address could be approved and then refused at the send (#1291).** The
  check made when a payment is proposed counted the parts of the transaction and not the length of the
  addresses. A unified address that carries a receiver of a type the coordinator does not know can be
  much longer than an ordinary one, so such a payment could collect its approvals and only then be
  refused as too large. No funds moved, and nothing oversized was sent to the devices. The length of
  each address is now counted when the payment is proposed and again at the send.
