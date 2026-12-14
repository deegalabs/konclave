import { describe, expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { codeAt } from './source-scan'
import { en as dictEn } from './i18n/en'
import { ptBR as dictPt } from './i18n/pt-BR'

// The seat record read-out (seat-record-readout.dom.test.tsx) shows what the registration sends only
// while both read one function. Comments excluded by the parser, so commentary cannot satisfy it.
const SRC = fileURLToPath(new URL('.', import.meta.url))

describe('the seat record read-out has one derivation', () => {
  it('one derivation: the screen calls seatRecordOf only, and the registration sends what it returns', () => {
    const screenCode = codeAt(join(SRC, 'screens/SeatRecord.tsx'))
    expect(screenCode).toMatch(/\bseatRecordOf\s*\(/)
    expect(screenCode).not.toMatch(/\b(devicePubHex|deviceWriteKeyHex|decodeBundle)\s*\(/)
    const reg = codeAt(join(SRC, 'device-registration.ts'))
    expect(reg.match(/\bdevicePubHex\s*\(/g)).toHaveLength(1)
    expect(reg.match(/\bdeviceWriteKeyHex\s*\(/g)).toHaveLength(1)
    expect(reg).toMatch(/registerDeviceKeyResult\(hex\(share\.groupKey\), rec\.comms, \{\s*seat: rec\.seat,\s*pub: rec\.write,/)
  })

  it('is in Settings, under keys, and worded in both languages', () => {
    const settings = codeAt(join(SRC, 'screens/Settings.tsx'))
    const keys = settings.indexOf('id="s-keys"')
    const at = settings.search(/<SeatRecord\s+vaultId=/)
    expect(keys).toBeGreaterThan(0)
    expect(at).toBeGreaterThan(keys)
    for (const k of ['title', 'note', 'locked', 'failed', 'seat', 'seatFrom', 'comms', 'write', 'copyComms', 'copyWrite']) {
      const key = 'seatRecord.' + k
      expect(dictEn[key], key).toBeTruthy()
      expect(dictPt[key], key).toBeTruthy()
    }
  })
})
