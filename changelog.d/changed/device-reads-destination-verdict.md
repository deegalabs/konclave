- **The device reads a destination through the seal.** `konclave-wasm` exports `destinationVerdict`,
  which answers the seal's code for an address, and its receiver reader now calls the seal's instead of
  its own copy, so the app, the coordinator and the local bridge have one reader of an address (#1187).
