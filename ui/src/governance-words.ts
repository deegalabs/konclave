// The words for a vault's governance mode, in one place (#1286): the creation form, the code check
// and Settings name a mode through these, so the three cannot drift apart again. The note says what
// the mode covers, and that moving funds needs the quorum in both.
import type { Governance } from './storage'

export const GOV_LABEL_KEY: Record<Governance, string> = {
  quorum: 'net.create.quorumGated',
  open: 'net.create.open',
}

export const GOV_NOTE_KEY: Record<Governance, string> = {
  quorum: 'net.create.govQuorumNote',
  open: 'net.create.govOpenNote',
}
