- **The local bridge (`konclave serve`) refuses a request whose body could not be read.** When the connection failed
  while the bridge was reading a request's body, it handled the request as if it
  had no body. Every handler then refused it, so a member would not have noticed. Now the bridge
  answers with a clear error, as the hosted services already did, and the handler is not reached.
