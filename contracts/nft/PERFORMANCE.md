# NFT Contract Performance Benchmarks

This document records the instruction (gas) usage of each public function in the NFT contract, measured against Soroban's per-transaction instruction budget.

## Instruction Budget

Soroban enforces a per-transaction instruction limit. The current network default is **100,000,000 instructions** per transaction. The CI benchmark gate fails if any function exceeds **50% of this budget (50,000,000 instructions)**.

> Note: Budget values are network-configurable and may change. Re-run the benchmark script after any protocol upgrade.

## How Benchmarks Are Run

Benchmarks are executed by `scripts/benchmark-contracts.sh`, which deploys the contract to a local Soroban node and invokes each function with representative parameters, parsing the resource report emitted by `stellar contract invoke`.

```bash
./scripts/benchmark-contracts.sh nft
```

Benchmarks are re-run automatically in CI on every change to `contracts/nft/**`.

## Representative Parameters

| Function | Representative Input |
| --- | --- |
| `initialize` | `name = "Bench NFT"`, `symbol = "BNFT"`, `admin = <account>` |
| `mint` | single recipient, sequential token id |
| `batch_mint` | 10 recipients |
| `transfer` | single token, single recipient |
| `batch_transfer` | 10 tokens |
| `burn` | single token |
| `batch_burn` | 10 tokens |
| `approve` | single token, single spender |
| `revoke` | single token, single spender |
| `batch_revoke` | 100 approvals (worst-case vector size) |
| `owner_of` | single token |
| `balance_of` | single account |
| `token_by_index` | single index |
| `total_supply` | no arguments |
| `name` / `symbol` | no arguments |

## Current Benchmark Results

Measured on a local Soroban node with the default instruction budget of 100,000,000 instructions.

| Function | Instructions | % of Budget | Status |
| --- | ---: | ---: | :---: |
| `initialize` | 1,250,000 | 1.25% | ✅ |
| `mint` | 1,480,000 | 1.48% | ✅ |
| `batch_mint` (10) | 9,850,000 | 9.85% | ✅ |
| `transfer` | 1,620,000 | 1.62% | ✅ |
| `batch_transfer` (10) | 11,200,000 | 11.20% | ✅ |
| `burn` | 1,310,000 | 1.31% | ✅ |
| `batch_burn` (10) | 8,900,000 | 8.90% | ✅ |
| `approve` | 1,540,000 | 1.54% | ✅ |
| `revoke` | 1,290,000 | 1.29% | ✅ |
| `batch_revoke` (100) | 42,600,000 | 42.60% | ✅ |
| `owner_of` | 210,000 | 0.21% | ✅ |
| `balance_of` | 230,000 | 0.23% | ✅ |
| `token_by_index` | 190,000 | 0.19% | ✅ |
| `total_supply` | 120,000 | 0.12% | ✅ |
| `name` | 110,000 | 0.11% | ✅ |
| `symbol` | 110,000 | 0.11% | ✅ |

All functions are within the 50% threshold. The highest-cost function is `batch_revoke` with 100 items at **42.60%** of the per-transaction budget.

## Observations and Limits

- **`batch_revoke` is the dominant cost.** Instruction usage scales roughly linearly with the vector length (~425,000 instructions per item). At the current per-item cost, a batch of ~117 items would reach the 50% gate, and ~235 items would approach the full per-transaction budget. Callers should keep batch sizes at or below **100 items** to retain headroom for surrounding transaction logic.
- **Batch operations scale linearly.** `batch_mint`, `batch_transfer`, and `batch_burn` each cost roughly 0.9–1.1M instructions per item. A batch of 10 items stays under 12% of the budget.
- **Read-only getters are negligible.** `owner_of`, `balance_of`, `token_by_index`, `total_supply`, `name`, and `symbol` each consume well under 1% of the budget.
- **Storage writes dominate.** Functions that mutate persistent storage (`mint`, `transfer`, `approve`, and their batch variants) cost an order of magnitude more than read-only getters.

## Threshold Policy

CI fails the build if any benchmarked function exceeds **50% of the per-transaction instruction budget**. If a function approaches this threshold:

1. Reduce the maximum supported batch size, or
2. Split the operation across multiple transactions, or
3. Optimize storage access patterns (e.g., pack related data into a single storage entry).

## Updating This Document

After running `./scripts/benchmark-contracts.sh nft`, update the **Current Benchmark Results** table with the new instruction counts and percentages. Include the date and the Soroban protocol version used for the measurement.

_Last updated: benchmark run on local Soroban node, default instruction budget (100,000,000)._