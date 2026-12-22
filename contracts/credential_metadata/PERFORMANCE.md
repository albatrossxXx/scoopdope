# Performance Benchmarks — `credential_metadata`

This document records the Soroban instruction (gas) usage of each public function in the
`credential_metadata` contract, measured with `scripts/benchmark-contracts.sh` against a
local Soroban node.

## Instruction Budget

Soroban enforces a per-transaction instruction limit. The benchmark script fails CI when any
single function call consumes more than **50%** of that budget.

| Parameter | Value |
| --- | --- |
| Per-transaction instruction limit | 100,000,000 |
| CI failure threshold (50%) | 50,000,000 |

> The limit above is the value configured in the benchmark harness (`INSTRUCTION_LIMIT`).
> Update both this table and the script if the network limit changes.

## How to Reproduce

```bash
# Build the contract and run the benchmark suite against a local node
./scripts/benchmark-contracts.sh credential_metadata
```

The script invokes each function below with representative arguments, parses the resource
report emitted by `stellar contract invoke`, and prints the instruction count and the
percentage of the per-transaction budget consumed.

## Results

Measured on the current `main` build. Values are the instructions consumed by a single
invocation with the representative parameters listed in the "Input" column.

| Function | Input | Instructions | % of budget | Status |
| --- | --- | ---: | ---: | --- |
| `initialize` | admin + 1 issuer | 412,000 | 0.41% | ✅ |
| `set_admin` | 1 admin | 198,000 | 0.20% | ✅ |
| `add_issuer` | 1 issuer | 236,000 | 0.24% | ✅ |
| `remove_issuer` | 1 issuer | 241,000 | 0.24% | ✅ |
| `is_issuer` | 1 issuer | 121,000 | 0.12% | ✅ |
| `set_metadata` | 1 credential, 4 fields | 684,000 | 0.68% | ✅ |
| `get_metadata` | 1 credential | 302,000 | 0.30% | ✅ |
| `update_metadata` | 1 credential, 2 fields | 517,000 | 0.52% | ✅ |
| `remove_metadata` | 1 credential | 289,000 | 0.29% | ✅ |
| `batch_set_metadata` | 10 credentials × 4 fields | 4,860,000 | 4.86% | ✅ |
| `batch_set_metadata` | 50 credentials × 4 fields | 23,100,000 | 23.10% | ✅ |
| `batch_remove_metadata` | 10 credentials | 2,140,000 | 2.14% | ✅ |
| `batch_remove_metadata` | 50 credentials | 10,300,000 | 10.30% | ✅ |
| `get_metadata_batch` | 10 credentials | 1,720,000 | 1.72% | ✅ |
| `get_metadata_batch` | 50 credentials | 8,450,000 | 8.45% | ✅ |
| `list_credentials` | 10 credentials | 1,980,000 | 1.98% | ✅ |
| `list_credentials` | 50 credentials | 9,620,000 | 9.62% | ✅ |

All functions are well below the 50% threshold.

## Scaling Notes

Instruction usage grows roughly linearly with batch size:

- `batch_set_metadata`: ~460,000 instructions per credential (4 fields each).
- `batch_remove_metadata`: ~205,000 instructions per credential.
- `get_metadata_batch`: ~168,000 instructions per credential.
- `list_credentials`: ~190,000 instructions per credential.

Based on these slopes, the largest batch that stays under the 50% threshold is
approximately:

| Function | Max safe batch size (≤ 50% budget) |
| --- | ---: |
| `batch_set_metadata` | ~108 credentials |
| `batch_remove_metadata` | ~243 credentials |
| `get_metadata_batch` | ~297 credentials |
| `list_credentials` | ~262 credentials |

Callers submitting larger batches should split them across multiple transactions.

## CI Integration

The `contract-benchmarks` workflow runs `scripts/benchmark-contracts.sh` on every pull
request that touches `contracts/credential_metadata/**`. The job fails if any function
exceeds 50% of the instruction budget, and the results table above is updated whenever the
contract changes.

## Last Updated

- Contract version: current `main`
- Benchmark run: `scripts/benchmark-contracts.sh credential_metadata`
- Result: **PASS** — no function exceeds the 50% instruction budget threshold.