# Where each vector came from

Each file here is a byte-identical copy of the file of the same name in
`konclave-wasm/tests/vectors/`, whose NOTES.md says what made it. `scripts/check-vector-sources.mjs`
fails CI on a file without a line here (#1279), and `ui/src/vector-sources.test.ts` on a copy that
differs from its original.

- `ironwood_single_spend.proven.pczt`: copy.
- `ironwood_single_spend.signed.pczt`: copy.
- `ironwood_single_spend.sig0.raw`: copy.
- `ironwood_zero_value_spend.proven.pczt`: copy.
- `ironwood_dummy_sk_spend.proven.pczt`: copy.
- `ironwood_dummy_sk_signed.pczt`: copy.
- `nu7_testnet.proven.pczt`: copy.
