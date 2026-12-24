- **The app refused payments and payrolls it could have sent (#1283).** When a payment or payroll is
  proposed, the coordinator estimates how large its signing request will be and refuses one that
  would not fit in a single message. That estimate counted about three and a half times the real
  size, because it was never updated when the request began carrying a smaller copy of the
  transaction (#1099). So one transaction was held to about 6 actions (the parts it is made of), a payroll of
  about 4 to 5 lines. The limit is now about 20 actions, a payroll of about 19 to 20 lines, and a
  little lower in a vault of 19 devices or more. A payroll that pays from many small notes still
  holds fewer lines, and the exact request is still measured before it is published.
