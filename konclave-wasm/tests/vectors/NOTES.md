# Where each vector came from

Every file in this folder has one line below, and `scripts/check-vector-sources.mjs` fails CI on a
file without one (#1279). A line says what made the file and, for a file made from another, what was
changed. `konclave-signer/tests/vectors/` holds byte-identical copies of seven of them.

## Proven transactions

- `ironwood_single_spend.proven.pczt`: the proven PCZT of a testnet 2-of-3 ceremony's Ironwood send
  (V6, NU6.3; txid `069f4260...`), with the label of the payment output written again as the
  mainnet spelling of the same receiver (#1135). `ui/src/demo-vector.ts` carries the same vector.
- `nu7_testnet.proven.pczt`: a throwaway testnet wallet's own 0.1 TAZ self-payment, built and proven
  by the patched devtool while the testnet was past NU7 (2026-10-26), with the label of the payment
  output written again as the mainnet spelling of the same receiver (#1135). See
  `konclave-wasm/tests/nu7_real_vector.rs`.
- `zf_zcash_sign_ironwood_v6.pczt`: the Zcash Foundation's `zcash-sign` test fixture
  (frost-tools `06c0dbd`, `zcash-sign/tests/fixtures/ironwood_v6.pczt`, MIT/Apache), with the label
  of the payment output written again as the mainnet spelling of the same receiver.

## Made from a proven transaction

- `ironwood_single_spend.signed.pczt`: `ironwood_single_spend.proven.pczt` with the ceremony's
  aggregate signature applied to the spend at action 0.
- `ironwood_single_spend.sig0.raw`: that aggregate signature, 64 bytes.
- `ironwood_zero_value_spend.proven.pczt`: `ironwood_single_spend.proven.pczt` with action 1's spend
  value set to 0, and nothing else changed.
- `ironwood_dummy_sk_spend.proven.pczt`: `ironwood_single_spend.proven.pczt` with `dummy_sk` set on
  action 1, and nothing else changed.
- `ironwood_dummy_sk_signed.pczt`: `ironwood_single_spend.signed.pczt` with `dummy_sk` set on
  action 0, and nothing else changed.
- `ironwood_single_spend.published.pczt`: what `orchestrator::pczt::published_copy` makes of
  `ironwood_single_spend.proven.pczt`; that crate's tests pin the output byte for byte.
- `ironwood_single_spend.rekeyed.json`: two seeded test vaults (2-of-3 and 3-of-4) and the Ironwood
  vector with every spend's `rk` rewritten for each group key. Regenerate with
  `cargo test -p konclave-seal --all-features --test rekeyed_fixture -- --ignored`. The seeds are in
  that source, so the shares are public: never fund or register these groups.

## Vectors made for the reader tests

These files are not on-chain data. Each starts from a committed vector and has one output
re-encrypted; the generator was a throwaway test and is not committed.

- `ironwood_single_spend.extra_a.pczt`: the same transaction shape as
  `ironwood_single_spend.proven.pczt`, with one output of no value written again.
- `ironwood_single_spend.extra_b.pczt`: the same, written again differently; the two differ from
  each other in that one output (105 bytes).

## Seeded vectors

These four files are not on-chain data. They replace vectors that could not be regenerated, and
`orchestrator/tests/seeded_orchard_vectors.rs` rebuilds each one byte for byte from fixed spending
keys and a seeded rng, with no OS randomness. The shape is an Orchard-pool, note version 2
transaction: V5, NU6.2 branch id, PCZT v1, proven, two actions. The seeds are in that source, so the
keys are public: never fund or register them. Regenerate all four with
`cargo test -p orchestrator --test seeded_orchard_vectors -- --ignored regenerate`; the ignored test
`the_committed_files_are_what_the_generator_makes` checks that the files equal what it builds.

- `orchard_v5_two_spend.proven.pczt`: a seeded two-spend Orchard v5 vector, proven (notes of 500,000
  and 170,000 zatoshis, a payment of 500,000 and change of 160,000, fee 10,000).
- `orchard_v5_single_spend.proven.pczt`: a seeded single-spend Orchard v5 vector, proven, with one
  signed padding spend (a note of 500,000, a payment of 100,000 and change of 390,000, fee 10,000).
- `orchard_v5_two_spend.published.pczt`: what `orchestrator::pczt::published_copy` makes of
  `orchard_v5_two_spend.proven.pczt`; that crate's tests pin the output byte for byte.
- `orchard_v5_two_spend.other_a.pczt`: `orchard_v5_two_spend.proven.pczt` with the sealed
  `out_ciphertext` of the payment output replaced by the change output's (79 bytes differ).

## Built under NU8 on a regtest network

These files are not mainnet data. See `konclave-wasm/tests/nu8_builder_vector.rs`.

- `nu8_builder.pczt`: what `konclave-signer`'s `propose_and_build` produced on a regtest network with
  NU8 active, on the NU8 prep line (librustzcash `255ec988`, 2026-12-13): a throwaway test wallet's
  own payment, unproven. The generator test lives on that prep line, not here.
- `nu8_builder.json`: the sighash the signer computed for `nu8_builder.pczt`; the signer built on
  librustzcash `39f34953` computes the same (`the_nu8_builder_vector_has_the_sighash_the_device_checks`).
