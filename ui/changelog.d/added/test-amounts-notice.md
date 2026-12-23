- **Every mainnet vault says it is for test amounts only, and this version of the app asks you to say so
  before you start or join one.** One of the authors of the Zcash protocol specification strongly recommends against any
  further deployment of this kind of vault: funds still in one when Zcash deploys its interim
  post-quantum protocol, or when the Ironwood pool is frozen in an emergency, will likely be frozen
  ([pqzcash#49](https://github.com/zcash/pqzcash/issues/49#issuecomment-7879162707)). The Dashboard
  and the Receive page of a mainnet vault now carry a notice that cannot be closed, which also says how
  to keep funds: move them out now with a normal payment to an ordinary single-signature shielded
  wallet. It links to the reason in the help, and another Konclave vault does not help. A vault marked
  Open gets different words, because this version of the app cannot sign a payment from it. They ask
  its members not to add funds and to write to security@deegalabs.com if it holds any. On the web, when
  this device has no record of the vault or cannot read it, the notice says only the limit. The refusal to
  sign, the message for a vault that stays open and the help say the same. The warning on
  an open vault, and the help on open vaults, incomplete backups and members who leave, no longer
  tell you to make a new vault and move the funds to it. Creating a vault (on the web and on the desktop) and joining one each ask
  the member to tick a box that says the vault is for test amounts only, and the button stays off
  until it is ticked; the web path checks it again where the ceremony starts, so no button skips it.
