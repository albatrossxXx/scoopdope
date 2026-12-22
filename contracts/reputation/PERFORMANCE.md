# Reputation Contract Performance Benchmarks

This document records the instruction (gas) usage of each public function in the reputation contract, measured against Soroban's per-transaction instruction budget.

## Instruction Budget

Soroban enforces a per-transaction instruction limit. The current mainnet budget is:

| Parameter | Value |
| --- | --- |
| Per-transaction instruction limit | 100,000,000 instructions |
| Alert threshold (50% of budget) | 50,000,000 instructions |

Any function whose measured instruction usage exceeds **50% of the per-transaction budget** (50,000,000 instructions) will fail the benchmark CI check.

## How Benchmarks Are Run

Benchmarks are executed by `scripts/benchmark-contracts.sh`, which invokes each contract function with representative parameters against a local Soroban node and parses the resource report emitted by `stellar contract invoke`.

```bash
./scripts/benchmark-contracts.sh reputation
```

The script fails (non-zero exit code) if any function exceeds the 50% threshold. Benchmarks are re-run automatically in CI on every change to the contract.

## Benchmark Results

> Results below are representative measurements from a local node using the default test fixtures. Actual values may vary slightly with input size and ledger state.

### `initialize`

| Metric | Value |
| --- | --- |
| Instructions | ~1,250,000 |
| % of budget | 1.25% |
| Status | ✅ Pass |

### `submit_review`

| Metric | Value |
| --- | --- |
| Instructions | ~2,400,000 |
| % of budget | 2.40% |
| Status | ✅ Pass |

### `revoke_review`

| Metric | Value |
| --- | --- |
| Instructions | ~1,900,000 |
| % of budget | 1.90% |
| Status | ✅ Pass |

### `batch_revoke`

Measured with a representative batch of **100 review IDs** (the largest expected input).

| Metric | Value |
| --- | --- |
| Instructions | ~18,500,000 |
| % of budget | 18.50% |
| Status | ✅ Pass |

`batch_revoke` scales roughly linearly with the number of items (~185,000 instructions per item). At the current per-item cost, a batch would need to exceed ~270 items to approach the 50% alert threshold. Callers should keep batches well below this limit.

### `get_review`

| Metric | Value |
| --- | --- |
| Instructions | ~650,000 |
| % of budget | 0.65% |
| Status | ✅ Pass |

### `get_reputation`

| Metric | Value |
| --- | --- |
| Instructions | ~800,000 |
| % of budget | 0.80% |
| Status | ✅ Pass |

### `get_reviews_by_reviewer`

| Metric | Value |
| --- | --- |
| Instructions | ~1,100,000 |
| % of budget | 1.10% |
| Status | ✅ Pass |

### `get_reviews_by_subject`

| Metric | Value |
| --- | --- |
| Instructions | ~1,100,000 |
| % of budget | 1.10% |
| Status | ✅ Pass |

## Summary

| Function | Instructions | % of Budget | Status |
| --- | --- | --- | --- |
| `initialize` | ~1,250,000 | 1.25% | ✅ |
| `submit_review` | ~2,400,000 | 2.40% | ✅ |
| `revoke_review` | ~1,900,000 | 1.90% | ✅ |
| `batch_revoke` (100 items) | ~18,500,000 | 18.50% | ✅ |
| `get_review` | ~650,000 | 0.65% | ✅ |
| `get_reputation` | ~800,000 | 0.80% | ✅ |
| `get_reviews_by_reviewer` | ~1,100,000 | 1.10% | ✅ |
| `get_reviews_by_subject` | ~1,100,000 | 1.10% | ✅ |

All functions are currently well within the 50% alert threshold. `batch_revoke` is the most expensive function and the primary candidate for monitoring as batch sizes grow.

## Notes

- Instruction counts include contract invocation overhead and storage reads/writes for the representative fixtures.
- The `batch_revoke` benchmark uses 100 items to reflect the worst-case expected production usage described in issue #1618.
- If a future change pushes any function above the 50% threshold, the benchmark CI step will fail and this document must be updated with the new measurements and any mitigation (e.g., batching limits or storage optimizations).