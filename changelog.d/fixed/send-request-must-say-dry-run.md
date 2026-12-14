- **The local bridge (`konclave serve`) sends a payment only when the request says whether it is a
  dry run.** A send request that is empty, does not read, or leaves that out is refused with an
  error, and nothing is sent. Before, such a request was handled as a real send. The app's own screens
  always say it, so they were not affected; only a request written by hand or by a script could be.
