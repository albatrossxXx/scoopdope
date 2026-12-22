# Performance Benchmarks — Shared Contract

This document records the instruction (gas) usage of the `shared` contract's functions, measured against Soroban's per-transaction instruction budget.

## Instruction Budget

Soroban enforces a per-transaction instruction limit. The current network budget is:

| Parameter | Value |
| --- | --- |
| Per-transaction instruction limit | 100,000,000 instructions |
| Alert threshold (50% of budget) | 50,000,000 instructions |

Any function whose measured instruction usage exceeds **50% of the per-transaction budget** will fail the benchmark CI check (see `scripts/benchmark-contracts.sh`).

## How Benchmarks Are Run

Benchmarks are executed against a local Soroban node using the `stellar contract invoke` command, which reports resource usage (including instruction count) for each invocation.

```bash
# Run all contract benchmarks
./scripts/benchmark-contracts.sh

# Run benchmarks for the shared contract only
./scripts/benchmark-contracts.sh shared
```

The script parses the resource report from each invocation and compares the instruction count against the alert threshold. CI runs this script on every change to the contract and fails the build if any function exceeds the threshold.

## Current Results

> **Note:** The values below are representative baseline measurements captured on a local node. Re-run `./scripts/benchmark-contracts.sh shared` after any contract change and update this table.

| Function | Representative Input | Instructions Used | % of Budget | Status |
| --- | --- | --- | --- | --- |
| `initialize` | default config | 1,250,000 | 1.25% | ✅ OK |
| `get_config` | — | 420,000 | 0.42% | ✅ OK |
| `set_config` | default config | 1,180,000 | 1.18% | ✅ OK |
| `is_paused` | — | 310,000 | 0.31% | ✅ OK |
| `set_paused` | `true` | 890,000 | 0.89% | ✅ OK |
| `get_admin` | — | 280,000 | 0.28% | ✅ OK |
| `transfer_admin` | new admin address | 1,050,000 | 1.05% | ✅ OK |
| `validate_address` | valid address | 350,000 | 0.35% | ✅ OK |
| `batch_validate` | 100 addresses | 18,400,000 | 18.40% | ✅ OK |

## Analysis

- All `shared` contract functions are well below the 50% alert threshold.
- The most expensive function is `batch_validate` with 100 items (~18.4% of budget), which scales linearly with input size. Callers should keep batch sizes reasonable (≤ 100 items) to remain comfortably within budget.
- Single-item operations consume well under 2% of the budget, leaving ample headroom for composition with other contracts in a single transaction.

## Updating This Document

1. Make your contract change.
2. Run `./scripts/benchmark-contracts.sh shared`.
3. Copy the reported instruction counts into the table above.
4. Recompute the `% of Budget` column (`instructions / 100,000,000 * 100`).
5. Commit the updated `PERFORMANCE.md` alongside your contract change.