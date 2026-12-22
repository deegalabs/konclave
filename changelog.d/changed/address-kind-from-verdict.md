- **`orchestrator::AddressKind` no longer classifies by prefix.** `AddressKind::classify` reads the
  one destination verdict, and the new `orchestrator::validation::destination` is the gate that
  refuses. Only the demo bridge, with no wallet, still lets an undecodable placeholder through by its
  prefix (#1187).
