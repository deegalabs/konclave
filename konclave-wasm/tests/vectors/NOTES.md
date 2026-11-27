# Vectors made for the reader tests

These files are not on-chain data. Each starts from a committed vector and has one output
re-encrypted; the generator was a throwaway test and is not committed.

- `ironwood_single_spend.extra_a.pczt` and `.extra_b.pczt`: the same transaction shape as
  `ironwood_single_spend.proven.pczt`, with one output of no value written again. The two differ from
  each other in that one output (105 bytes).
- `orchard_mainnet_two_spend.other_a.pczt`: `orchard_mainnet_two_spend.proven.pczt` with the sealed
  `out_ciphertext` of one output replaced (80 bytes differ).
