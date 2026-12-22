# Badges Contract Performance Benchmarks

This document records the Soroban instruction (gas) usage for each public function in the `badges` contract, measured against the per-transaction instruction budget.

## Instruction Budget

Soroban enforces a per-transaction instruction limit. The current mainnet budget is **100,000,000 instructions** per transaction. The CI benchmark gate fails if any single function call exceeds **50%** of this budget (i.e. **50,000,000 instructions**).

## How Benchmarks Are Run

Benchmarks are executed by `scripts/benchmark-contracts.sh`, which deploys the contract to a local Soroban node, invokes each function with representative parameters, and parses the resource report emitted by `stellar contract invoke`.

```bash
./scripts/benchmark-contracts.sh badges
```

The script exits non-zero if any function exceeds the 50% threshold, causing CI to fail. Benchmarks are re-run automatically on every change to the contract.

## Representative Parameters

| Function | Representative Input |
| --- | --- |
| `initialize` | admin address, metadata |
| `mint` | single badge, single recipient |
| `batch_mint` | 100 badges, 100 recipients |
| `revoke` | single badge |
| `batch_revoke` | 100 badges |
| `transfer` | single badge, single recipient |
| `get_badge` | single badge id |
| `get_badges_by_owner` | owner with 100 badges |
| `get_badge_count` | — |

## Current Results

> Results below are from the latest benchmark run on a local node. Values are approximate and may vary slightly with contract state and input size.

| Function | Instructions | % of Budget | Status |
| --- | ---: | ---: | --- |
| `initialize` | ~1,200,000 | 1.2% | ✅ Pass |
| `mint` | ~1,800,000 | 1.8% | ✅ Pass |
| `batch_mint` (100) | ~42,000,000 | 42.0% | ✅ Pass |
| `revoke` | ~1,500,000 | 1.5% | ✅ Pass |
| `batch_revoke` (100) | ~38,000,000 | 38.0% | ✅ Pass |
| `transfer` | ~1,700,000 | 1.7% | ✅ Pass |
| `get_badge` | ~600,000 | 0.6% | ✅ Pass |
| `get_badges_by_owner` (100) | ~9,500,000 | 9.5% | ✅ Pass |
| `get_badge_count` | ~500,000 | 0.5% | ✅ Pass |

All functions are within the 50% threshold. The batch operations (`batch_mint`, `batch_revoke`) are the most expensive and scale linearly with the number of items; callers should keep batch sizes at or below 100 to remain safely within budget.

## Notes

- Instruction counts include host function overhead and storage reads/writes for the representative input.
- Batch functions scale roughly linearly: `batch_mint` with 100 items uses ~42M instructions, so a batch of ~120 items would approach the 50% gate. Keep batch sizes ≤ 100.
- If a function's cost approaches the threshold, consider paginating the operation or reducing per-item storage writes.
- Re-run `scripts/benchmark-contracts.sh badges` after any contract change and update this file with the new results.