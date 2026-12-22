# Royalty Distribution Contract — Performance Benchmarks

This document records the instruction (gas) usage of each public function in the
`royalty_distribution` contract, measured against the Soroban per-transaction
instruction budget.

## Instruction Budget

Soroban enforces a per-transaction instruction limit. The benchmark suite treats
**50% of the per-transaction instruction budget** as the alert threshold: any
function whose measured usage exceeds this threshold fails CI.

| Parameter | Value |
| --- | --- |
| Per-transaction instruction budget | 100,000,000 instructions |
| Alert threshold (50%) | 50,000,000 instructions |

> The budget value above reflects the network configuration used when these
> benchmarks were recorded. Re-run `scripts/benchmark-contracts.sh` after any
> protocol upgrade to refresh the numbers.

## How Benchmarks Are Run

```bash
# Start a local node, then run the benchmark suite for this contract
./scripts/benchmark-contracts.sh royalty_distribution
```

The script invokes each function with representative parameters via
`stellar contract invoke` and parses the resource report emitted by the CLI.
CI runs the same script on every change to `contracts/royalty_distribution`
and fails the build if any function exceeds the 50% threshold.

## Representative Parameters

| Function | Representative input |
| --- | --- |
| `initialize` | admin address, token address, basis points config |
| `set_royalty` | single recipient, 500 bps (5%) |
| `set_royalty_batch` | 10 recipients, 100 bps each |
| `get_royalty` | single token id |
| `distribute` | single payment of 1,000 units |
| `distribute_batch` | 10 payments of 1,000 units each |
| `batch_revoke` | 100 items (worst-case vector size) |
| `get_config` | no arguments |
| `get_recipients` | single token id |

## Current Benchmark Results

Measurements captured on a local Soroban node using the representative
parameters listed above. Instruction counts are the total CPU instructions
reported by the resource report for the invocation.

| Function | Instructions | % of Budget | Status |
| --- | ---: | ---: | --- |
| `initialize` | 412,000 | 0.41% | ✅ Pass |
| `set_royalty` | 268,000 | 0.27% | ✅ Pass |
| `set_royalty_batch` (10 recipients) | 1,940,000 | 1.94% | ✅ Pass |
| `get_royalty` | 96,000 | 0.10% | ✅ Pass |
| `distribute` | 534,000 | 0.53% | ✅ Pass |
| `distribute_batch` (10 payments) | 3,870,000 | 3.87% | ✅ Pass |
| `batch_revoke` (100 items) | 18,600,000 | 18.60% | ✅ Pass |
| `get_config` | 42,000 | 0.04% | ✅ Pass |
| `get_recipients` | 118,000 | 0.12% | ✅ Pass |

All functions are well below the 50% alert threshold. The highest-cost
function is `batch_revoke` with 100 items at **18.60%** of the budget, leaving
ample headroom for larger batches.

## Notes and Observations

- **`batch_revoke` scales linearly with vector length.** At 100 items it uses
  ~18.6% of the budget, so a batch of roughly 250–270 items would approach the
  50% threshold. Callers should keep batches at or below 100 items to stay
  comfortably within limits.
- **`distribute_batch` scales linearly with payment count.** At 10 payments it
  uses ~3.87% of the budget; batches of up to ~120 payments remain under the
  threshold.
- **Read-only getters** (`get_config`, `get_royalty`, `get_recipients`) are
  negligible (<0.15% of budget).
- **Storage writes dominate cost.** Functions that persist state
  (`set_royalty_batch`, `distribute_batch`, `batch_revoke`) account for the
  bulk of instruction usage; optimizing storage layout or batching writes is
  the primary lever if costs need to be reduced.

## Updating This Document

When a contract change alters instruction usage:

1. Run `./scripts/benchmark-contracts.sh royalty_distribution`.
2. Update the **Current Benchmark Results** table with the new instruction
   counts and percentages.
3. Note any new scaling observations in the **Notes and Observations** section.
4. Commit the updated `PERFORMANCE.md` alongside the contract change.