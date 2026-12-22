- **The desktop app's local bridge can check the network for a held send: `POST /api/proposals/{id}/settle`.**
  It runs the same settling step a send runs before it builds anything, and nothing else: it never
  builds, proves or broadcasts. It sits behind the same session and request-token checks as Send. A send
  found mined is recorded as sent; one that can no longer be mined is archived, after which Send is offered
  again, with its own preview and confirmation, if the payment is still within its deadline; one that may still be mined stays held.
  When it keeps a send held it says why (it can still be mined until a block height, its record cannot
  be read, the network could not be read, or the dead send's record could not be closed), and the
  desktop screen words each differently, in English and Portuguese. When a send is found dead the screen
  says so in a line before Send comes back, and announces it.
