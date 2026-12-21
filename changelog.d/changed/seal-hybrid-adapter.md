- **The sealing library has an adapter for a second box format, switched off.** `konclave-seal`
  gains a `hybrid` build feature that wraps the box in `crates/xwing-box` with Konclave's own label,
  family names and body encryption, with known-answer vectors and a second reader in another
  language that recomputes them. No shipped build turns the feature on, so nothing a member sends,
  stores or opens changes. The shared body encryption now takes associated data; the existing
  sealing is the empty case and its bytes are unchanged.
