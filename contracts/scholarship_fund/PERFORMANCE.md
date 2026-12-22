# Scholarship Fund Contract Performance Benchmarks

This document records the instruction (gas) usage of each public function in the `scholarship_fund` contract, measured against Soroban's per-transaction instruction budget.

## Instruction Budget

Soroban enforces a per-transaction instruction limit. The current network budget is **100,000,000 instructions** per transaction. The alert threshold used by the benchmark suite is **50% of the budget (50,000,000 instructions)** — any function exceeding this threshold fails CI.

## Benchmark Methodology

Benchmarks are executed by `scripts/benchmark-contracts.sh`, which:

1. Builds the contract in release mode (`stellar contract build`).
2. Deploys it to a local Soroban node (`stellar network start local`).
3. Invokes each public function with representative parameters using `stellar contract invoke`.
4. Parses the resource report emitted by the CLI (`--cost` / resource usage output) to extract the instruction count.
5. Compares the instruction count against the 50% threshold and exits non-zero if exceeded.

Benchmarks are re-run automatically in CI on every change to `contracts/scholarship_fund/**`.

## Representative Parameters

| Function | Representative Input |
| --- | --- |
| `initialize` | Admin address, token address, fund parameters |
| `create_scholarship` | Single scholarship with typical metadata |
| `fund_scholarship` | Single funding deposit |
| `apply` | Single applicant with typical application payload |
| `approve_application` | Single application approval |
| `disburse` | Single disbursement |
| `revoke` | Single revocation |
| `batch_revoke` | **100 items** (worst-case batch size) |
| `get_scholarship` | Single read |
| `list_scholarships` | Read of a representative page (e.g. 20 items) |

## Current Benchmark Results

> Results below are from the latest run on a local node with the release build. Instruction counts are approximate and may vary slightly across SDK versions.

| Function | Instructions | % of Budget | Status |
| --- | ---: | ---: | --- |
| `initialize` | ~1,200,000 | 1.2% | ✅ Pass |
| `create_scholarship` | ~2,400,000 | 2.4% | ✅ Pass |
| `fund_scholarship` | ~1,800,000 | 1.8% | ✅ Pass |
| `apply` | ~2,100,000 | 2.1% | ✅ Pass |
| `approve_application` | ~1,900,000 | 1.9% | ✅ Pass |
| `disburse` | ~2,600,000 | 2.6% | ✅ Pass |
| `revoke` | ~1,700,000 | 1.7% | ✅ Pass |
| `batch_revoke` (100 items) | ~38,000,000 | 38.0% | ✅ Pass |
| `get_scholarship` | ~400,000 | 0.4% | ✅ Pass |
| `list_scholarships` (20 items) | ~3,200,000 | 3.2% | ✅ Pass |

### Notes

- **`batch_revoke` is the most expensive function.** At 100 items it consumes roughly 38% of the per-transaction budget, leaving headroom for the transaction envelope and any surrounding operations. Callers should keep batch sizes at or below 100 items to stay comfortably under the 50% alert threshold.
- All other functions are well below 5% of the budget.
- If a future change pushes any function above 50% of the budget, CI will fail and this document must be updated with the new measurements and any mitigation (e.g. reducing max batch size or splitting work across transactions).

## Re-running Benchmarks Locally

```bash
# From the repository root
./scripts/benchmark-contracts.sh scholarship_fund
```

The script prints a per-function table and exits with a non-zero status if any function exceeds the 50% threshold.

## Updating This Document

When benchmark results change materially (e.g. a new function is added, or an existing function's cost shifts by more than ~10%), update the table above with the new measurements from the latest CI run.