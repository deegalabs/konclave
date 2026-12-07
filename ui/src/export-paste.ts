import { useCallback, useRef, useState } from 'react'
import { ensureWasm } from './wasm-ready'
import { parseVaultExport, type VaultExport } from './storage'

// What the import field does with the text in it (#642). The parse asks the format registry, which
// lives in the WASM, so it waits for the module to load; a result is applied only if no newer text was
// read since, so a slow load never puts an old answer over a newer input.
//
// `problem` is the dictionary key of what to say when the text is not an export this build opens: the
// backup is from a newer Konclave, or the module needed to read it did not load. null means the plain
// "does not look like an export".
export function useExportPaste() {
  const [parsed, setParsed] = useState<VaultExport | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [reading, setReading] = useState(false)
  const latest = useRef(0)

  const read = useCallback((txt: string) => {
    const mine = ++latest.current
    setProblem(null)
    const trimmed = txt.trim()
    if (!trimmed) { setParsed(null); setReading(false); return }
    setReading(true)
    void ensureWasm().then(
      () => {
        if (mine !== latest.current) return
        setReading(false)
        try { setParsed(parseVaultExport(trimmed)) } catch (e) {
          setParsed(null)
          if ((e as { code?: string } | null)?.code === 'unsupported-version') setProblem('storage.err.unsupportedVersion')
        }
      },
      () => {
        if (mine !== latest.current) return
        setReading(false); setParsed(null); setProblem('import.errWasm')
      },
    )
  }, [])

  const reset = useCallback(() => { latest.current++; setParsed(null); setProblem(null); setReading(false) }, [])
  return { parsed, problem, reading, read, reset }
}
