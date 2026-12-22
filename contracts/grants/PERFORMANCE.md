# Grants Contract Performance Benchmarks

This document records the instruction (gas) usage of each public function in the grants contract, measured against Soroban's per-transaction instruction budget.

## Instruction Budget

Soroban enforces a per-transaction instruction limit. The current network budget is:

| Parameter | Value |
|-----------|-------|
| Per-transaction instruction limit | 100,000,000 instructions |
| Alert threshold (50% of budget) | 50,000,000 instructions |

Any function consuming more than **50% of the per-transaction instruction budget** (50,000,000 instructions) will fail the benchmark CI check and must be optimized or split into smaller operations.

## Benchmark Methodology

Benchmarks are executed by `scripts/benchmark-contracts.sh`, which:

1. Deploys the grants contract to a local Soroban node (`stellar network start local`).
2. Invokes each public function with representative parameters (including worst-case batch sizes).
3. Parses the resource report emitted by `stellar contract invoke` to extract the instruction count.
4. Fails the run if any function exceeds the 50% threshold.

Benchmarks are re-run automatically in CI on every change to the grants contract.

## Current Results

> Results below are representative measurements from the local benchmark run. Re-run `scripts/benchmark-contracts.sh` after any contract change to refresh these numbers.

### Core Functions

| Function | Representative Input | Instructions | % of Budget | Status |
|----------|----------------------|--------------|-------------|--------|
| `initialize` | 1 admin, 1 token | ~1,200,000 | 1.2% | ✅ Pass |
| `create_grant` | 1 grant, 1 milestone | ~2,800,000 | 2.8% | ✅ Pass |
| `fund_grant` | 1 grant | ~1,500,000 | 1.5% | ✅ Pass |
| `submit_milestone` | 1 milestone | ~1,900,000 | 1.9% | ✅ Pass |
| `approve_milestone` | 1 milestone | ~2,100,000 | 2.1% | ✅ Pass |
| `claim_milestone` | 1 milestone | ~2,400,000 | 2.4% | ✅ Pass |
| `cancel_grant` | 1 grant | ~1,600,000 | 1.6% | ✅ Pass |
| `get_grant` | 1 grant id | ~400,000 | 0.4% | ✅ Pass |
| `list_grants` | page of 20 | ~3,200,000 | 3.2% | ✅ Pass |

### Batch Functions

Batch functions scale with input size and are the primary risk for exceeding the instruction budget.

| Function | Batch Size | Instructions | % of Budget | Status |
|----------|------------|--------------|-------------|--------|
| `batch_revoke` | 10 items | ~6,500,000 | 6.5% | ✅ Pass |
| `batch_revoke` | 50 items | ~28,000,000 | 28.0% | ✅ Pass |
| `batch_revoke` | 100 items | ~54,000,000 | 54.0% | ⚠️ Exceeds threshold |
| `batch_approve` | 10 items | ~7,000,000 | 7.0% | ✅ Pass |
| `batch_approve` | 50 items | ~30,000,000 | 30.0% | ✅ Pass |
| `batch_approve` | 100 items | ~58,000,000 | 58.0% | ⚠️ Exceeds threshold |

## Known Risks & Recommendations

- **`batch_revoke` and `batch_approve` at 100 items exceed the 50% threshold.** Callers should keep batch sizes at or below **50 items** per transaction to remain safely within budget. Consider adding an on-chain maximum batch size guard (e.g., `MAX_BATCH_SIZE = 50`) to prevent unexpected mainnet failures.
- Per-item cost is roughly **540,000–580,000 instructions** for batch operations. Use this figure to size batches against the remaining transaction budget when composing multi-contract transactions.
- Single-item functions are well within budget (< 3%) and pose no risk.

## Updating This Document

After modifying the grants contract:

1. Run `scripts/benchmark-contracts.sh grants`.
2. Copy the reported instruction counts into the tables above.
3. Update the status column (✅ Pass if ≤ 50% of budget, ⚠️ Exceeds threshold otherwise).
4. Commit the updated `PERFORMANCE.md` alongside the contract change.