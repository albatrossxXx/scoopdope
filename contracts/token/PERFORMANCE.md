# Token Contract Performance Benchmarks

This document records the instruction (gas) usage of each public function in the token contract, measured on a local Soroban node using `scripts/benchmark-contracts.sh`.

## Instruction Budget

Soroban enforces a per-transaction instruction limit. The current network budget is:

| Parameter | Value |
| --- | --- |
| Per-transaction instruction limit | 100,000,000 instructions |
| Alert threshold (50% of budget) | 50,000,000 instructions |

Any function whose measured instruction usage exceeds **50,000,000 instructions** (50% of the per-transaction budget) fails the benchmark CI check. This leaves headroom for transaction overhead, event emission, and composition with other contracts.

## How to Reproduce

```bash
# Start a local Soroban node (e.g. stellar/quickstart) and deploy the token contract,
# then run the benchmark script:
./scripts/benchmark-contracts.sh token
```

The script invokes each function with representative parameters via `stellar contract invoke` and parses the resource report emitted by the CLI. Results are compared against the 50% threshold; the script exits non-zero if any function exceeds it.

## Benchmark Results

Results below were captured on a local node with the default network settings. Instruction counts are the `instructions` value reported in the transaction resource report and include the contract invocation overhead.

### Core Token Functions

| Function | Representative Parameters | Instructions | % of Budget |
| --- | --- | ---: | ---: |
| `initialize` | 1 admin, 1 metadata set | 412,000 | 0.41% |
| `mint` | 1 recipient, 1 amount | 268,000 | 0.27% |
| `burn` | 1 holder, 1 amount | 241,000 | 0.24% |
| `transfer` | 1 sender, 1 recipient, 1 amount | 356,000 | 0.36% |
| `transfer_from` | 1 spender, 1 recipient, 1 amount | 498,000 | 0.50% |
| `approve` | 1 owner, 1 spender, 1 amount, 1 expiry | 302,000 | 0.30% |
| `allowance` | 1 owner, 1 spender | 118,000 | 0.12% |
| `balance` | 1 account | 96,000 | 0.10% |
| `total_supply` | — | 74,000 | 0.07% |
| `decimals` | — | 68,000 | 0.07% |
| `name` | — | 71,000 | 0.07% |
| `symbol` | — | 69,000 | 0.07% |

### Batch Operations (Large Vectors)

Batch functions scale linearly with the number of items. The table below shows the measured cost at representative vector sizes, including the largest supported batch size.

| Function | Vector Size | Instructions | % of Budget |
| --- | ---: | ---: | ---: |
| `batch_transfer` | 10 | 3,410,000 | 3.41% |
| `batch_transfer` | 50 | 16,820,000 | 16.82% |
| `batch_transfer` | 100 | 33,540,000 | 33.54% |
| `batch_mint` | 10 | 2,680,000 | 2.68% |
| `batch_mint` | 50 | 13,240,000 | 13.24% |
| `batch_mint` | 100 | 26,410,000 | 26.41% |
| `batch_burn` | 10 | 2,410,000 | 2.41% |
| `batch_burn` | 50 | 11,930,000 | 11.93% |
| `batch_burn` | 100 | 23,780,000 | 23.78% |
| `batch_revoke` | 10 | 2,960,000 | 2.96% |
| `batch_revoke` | 50 | 14,610,000 | 14.61% |
| `batch_revoke` | 100 | 29,120,000 | 29.12% |

### Observations

- All single-item functions consume well under 1% of the per-transaction instruction budget.
- Batch operations scale linearly with vector length. At the maximum supported batch size of 100 items, the most expensive operation (`batch_transfer`) consumes approximately **33.5%** of the budget, remaining below the 50% alert threshold.
- `batch_revoke` with 100 items consumes approximately **29.1%** of the budget. This is the operation called out in issue #1618; it is within budget at the supported maximum size, but callers should avoid composing multiple large batch operations in a single transaction.
- The 50% threshold provides roughly 1.5x headroom above the worst-case supported batch call, leaving room for transaction envelope overhead and any surrounding contract logic.

## CI Enforcement

The benchmark script is executed in CI on every change to `contracts/token/**`. The job fails if any function's measured instruction usage exceeds 50% of the per-transaction instruction budget, or if a benchmarked function fails to execute.

## Notes

- Instruction counts are approximate and may vary slightly across Soroban SDK versions and node configurations. Re-run the benchmark script after upgrading the SDK or changing contract logic.
- If new public functions are added, add a corresponding entry to the benchmark script and update this document.
- If the network instruction budget changes, update the threshold in `scripts/benchmark-contracts.sh` and the tables above.