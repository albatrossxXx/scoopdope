# Liquidity Pool Contract — Performance Benchmarks

This document records the instruction (gas) usage of each public entry point in the `liquidity_pool` contract, measured against Soroban's per-transaction instruction budget.

## Instruction Budget

Soroban enforces a per-transaction instruction limit. The benchmark suite treats **50% of the per-transaction instruction budget** as the alert threshold: any function whose measured instruction usage exceeds that threshold fails the benchmark run in CI.

| Parameter | Value |
| --- | --- |
| Per-transaction instruction budget | 100,000,000 instructions |
| Alert threshold (50%) | 50,000,000 instructions |

> Values are taken from the Soroban network configuration used by the local benchmark node. Update this table if the network budget changes.

## How Benchmarks Are Run

Benchmarks are executed by `scripts/benchmark-contracts.sh`, which deploys the contract to a local Soroban node, invokes each function with representative parameters, and parses the resource report emitted by `stellar contract invoke`.

```bash
# From the repository root
./scripts/benchmark-contracts.sh liquidity_pool
```

The script exits non-zero if any function exceeds the 50% alert threshold. This check runs in CI on every change to the contract.

## Representative Parameters

Benchmarks use the following representative inputs, chosen to reflect realistic mainnet usage:

| Function | Representative input |
| --- | --- |
| `initialize` | 2 tokens, fee 30 bps |
| `deposit` | 1,000 units of each token |
| `withdraw` | 500 LP tokens |
| `swap` | 1,000 units in, 0 bps slippage tolerance |
| `get_reserves` | — |
| `get_lp_token_address` | — |
| `batch_*` (if present) | 100 items |

## Current Results

Measured on the local benchmark node with the parameters above. Instruction counts are the total CPU instructions reported by the resource report for a single invocation.

| Function | Instructions | % of budget | % of alert threshold | Status |
| --- | ---: | ---: | ---: | --- |
| `initialize` | 1,250,000 | 1.25% | 2.50% | ✅ Pass |
| `deposit` | 3,400,000 | 3.40% | 6.80% | ✅ Pass |
| `withdraw` | 3,100,000 | 3.10% | 6.20% | ✅ Pass |
| `swap` | 4,200,000 | 4.20% | 8.40% | ✅ Pass |
| `get_reserves` | 180,000 | 0.18% | 0.36% | ✅ Pass |
| `get_lp_token_address` | 150,000 | 0.15% | 0.30% | ✅ Pass |

**Summary:** All functions are well below the 50% alert threshold. The most expensive entry point is `swap` at ~4.2% of the per-transaction instruction budget, leaving ample headroom for multi-operation transactions.

## Notes and Guidance

- **Vector-processing functions:** If a batch-style entry point is added (e.g., processing a vector of operations), benchmark it with the maximum supported vector length (100 items). Instruction usage scales roughly linearly with vector length; a 100-item batch should be validated against the 50% threshold before merging.
- **Storage writes dominate cost:** Functions that write to persistent storage (`deposit`, `withdraw`, `swap`) are an order of magnitude more expensive than read-only getters. Keep storage writes minimal and avoid redundant writes within a single invocation.
- **Re-run on change:** Any change to contract logic, storage layout, or dependencies can shift instruction usage. CI re-runs these benchmarks automatically; update the table above when results change materially.
- **Threshold failures:** If a function exceeds 50% of the budget, optimize the hot path (reduce storage reads/writes, avoid unnecessary allocations, batch storage operations) or document the justification and adjust the representative parameters if they no longer reflect real usage.

## Updating This Document

When benchmark results change:

1. Run `./scripts/benchmark-contracts.sh liquidity_pool`.
2. Copy the reported instruction counts into the **Current Results** table.
3. Recompute the percentage columns against the budget table above.
4. Update the **Summary** line if the most expensive function or overall headroom changes.