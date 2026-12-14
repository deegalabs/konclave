import { useCallback, useEffect, useRef, useState } from 'react'
import { ensureWasm } from './wasm-ready'
import { parseVaultExport, type VaultExport } from './storage'

// What the import field does with the text in it (#642). The parse asks the format registry, which
// lives in the WASM, so it waits for the module to load; a result is applied only if no newer text was
// read since, so a slow load never puts an old answer over a newer input.
//
// `problem` is the dictionary key of what to say about the text, or null when there is nothing to say
// yet (nothing read, or an export this build opens). It changes only when a read ends, never when one
// starts, so the message does not blink on every keystroke. `slow` turns true once a read has lasted
// SLOW_MS, the only time a "reading" line is worth showing.
export const SLOW_MS = 400

export const MSG_NEWER = 'import.errNewer'
export const MSG_WASM = 'import.errWasm'
export const MSG_UNRECOGNISED = 'import.notRecognized'

export function useExportPaste() {
  const [parsed, setParsed] = useState<VaultExport | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [reading, setReading] = useState(false)
  const [slow, setSlow] = useState(false)
  const latest = useRef(0)

  useEffect(() => {
    if (!reading) { setSlow(false); return }
    const id = setTimeout(() => setSlow(true), SLOW_MS)
    return () => clearTimeout(id)
  }, [reading])

  const read = useCallback((txt: string) => {
    const mine = ++latest.current
    const trimmed = txt.trim()
    if (!trimmed) { setParsed(null); setProblem(null); setReading(false); return }
    setReading(true)
    void ensureWasm().then(
      () => {
        if (mine !== latest.current) return
        setReading(false)
        try { setParsed(parseVaultExport(trimmed)); setProblem(null) } catch (e) {
          setParsed(null)
          setProblem(
            (e as { code?: string } | null)?.code === 'unsupported-version' ? MSG_NEWER : MSG_UNRECOGNISED,
          )
        }
      },
      () => {
        if (mine !== latest.current) return
        setReading(false); setParsed(null); setProblem(MSG_WASM)
      },
    )
  }, [])

  const reset = useCallback(() => { latest.current++; setParsed(null); setProblem(null); setReading(false) }, [])
  return { parsed, problem, reading, slow, read, reset }
}
