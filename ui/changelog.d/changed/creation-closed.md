- **Creating new vaults is closed.** Funds in this kind of vault will likely be frozen when Zcash
  deploys its interim post-quantum protocol, or in an emergency freeze
  ([pqzcash#49](https://github.com/zcash/pqzcash/issues/49#issuecomment-7879162707)), so the app no
  longer starts or joins one: the vault list, an invite link, the standalone `/net` page and the
  desktop's own creation screen say so, with the reason, and the functions that start a vault refuse
  too. Vaults that already exist keep working: opening, paying, signing, moving the funds out,
  exporting, restoring a backup, and finishing the registration of a vault whose keys already exist.
  A vault marked Open is the exception: this version of the app cannot sign a payment from it.
  This closes the app's screens only. The coordinator has not changed, so an older copy of the app
  can still create a vault. The messages and the help that used to advise making a new vault now say
  what to do instead.
