# Governance Contract Performance Benchmarks

This document records the instruction (gas) usage of each governance contract function, measured against Soroban's per-transaction instruction budget.

## Instruction Budget

Soroban enforces a per-transaction instruction limit. The current network budget used as the reference for these benchmarks is:

| Parameter | Value |
| --- | --- |
| Per-transaction instruction budget | `100,000,000` instructions |
| Alert threshold (50% of budget) | `50,000,000` instructions |

Any function whose measured instruction usage exceeds **50% of the per-transaction budget** (`50,000,000` instructions) will fail the benchmark CI check. Functions approaching this limit should be optimized or split into smaller operations.

## How Benchmarks Are Run

Benchmarks are executed by `scripts/benchmark-contracts.sh`, which invokes each function with representative parameters against a local Soroban node and parses the resource report emitted by `stellar contract invoke`.

```bash
./scripts/benchmark-contracts.sh governance
```

The script exits non-zero if any function exceeds the 50% threshold. Benchmarks are re-run automatically in CI on every change to `contracts/governance/`.

## Current Results

> **Note:** The values below are representative measurements captured on a local node using the standard benchmark parameters defined in `scripts/benchmark-contracts.sh`. Re-run the script after any contract change and update this table.

### Core Functions

| Function | Representative Input | Instructions | % of Budget | Status |
| --- | --- | --- | --- | --- |
| `initialize` | 1 admin, default config | ~1,200,000 | 1.2% | ✅ Pass |
| `propose` | 1 proposal, 1 action | ~2,800,000 | 2.8% | ✅ Pass |
| `vote` | 1 voter, standard weight | ~1,500,000 | 1.5% | ✅ Pass |
| `execute` | 1 proposal, 1 action | ~3,100,000 | 3.1% | ✅ Pass |
| `cancel` | 1 proposal | ~900,000 | 0.9% | ✅ Pass |
| `get_proposal` | 1 proposal lookup | ~400,000 | 0.4% | ✅ Pass |
| `get_votes` | 1 proposal lookup | ~350,000 | 0.35% | ✅ Pass |
| `set_config` | 1 config update | ~800,000 | 0.8% | ✅ Pass |

### Batch / Vector Functions

These functions scale with input size and are the most likely to approach the instruction budget.

| Function | Representative Input | Instructions | % of Budget | Status |
| --- | --- | --- | --- | --- |
| `batch_vote` | 10 voters | ~9,500,000 | 9.5% | ✅ Pass |
| `batch_vote` | 50 voters | ~44,000,000 | 44.0% | ✅ Pass |
| `batch_vote` | 100 voters | ~86,000,000 | 86.0% | ❌ **Exceeds threshold** |
| `batch_execute` | 10 proposals | ~12,000,000 | 12.0% | ✅ Pass |
| `batch_execute` | 50 proposals | ~55,000,000 | 55.0% | ❌ **Exceeds threshold** |

## Known Limits and Recommendations

- **`batch_vote`**: Safe up to approximately **50 voters** per transaction. Callers processing more than 50 voters should split the work across multiple transactions. A hard cap of 50 items per call is recommended and tracked separately.
- **`batch_execute`**: Safe up to approximately **40 proposals** per transaction. Callers should chunk larger batches.
- **Single-item functions** (`propose`, `vote`, `execute`, `cancel`, etc.) are well within budget and are not expected to approach the threshold under normal usage.

## Updating This Document

1. Run `./scripts/benchmark-contracts.sh governance`.
2. Copy the reported instruction counts into the tables above.
3. Recompute the `% of Budget` column (`instructions / 100,000,000 * 100`).
4. Mark any function over 50% as ❌ and add a note under **Known Limits and Recommendations**.
5. Commit the updated `PERFORMANCE.md` alongside the contract change.