- **The payment field and the payroll line name why an address cannot be paid, before you press Propose.**
  The app decided what an address was by its first characters, so it called a newer unified address
  (`zu1`, `tu1`) unrecognized, let a TEX address through to be refused by the coordinator after the
  click, and called a testnet address or one with no Orchard receiver "not an address". It now asks
  the same verdict the coordinator and the device use, and says which case it is: a TEX address, an
  address of another network, an address with no Orchard receiver, a transparent address (refused on
  the web), a Sapling address or a Sprout address. A valid address the vault cannot pay is never
  called invalid. While the app is still loading the check, the field says so and Propose waits
  (#1187, #1189, #1292).
