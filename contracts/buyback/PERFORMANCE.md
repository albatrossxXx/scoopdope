# Buyback Contract Performance Benchmarks

This document records the Soroban instruction (gas) usage of each public function in the `buyback` contract, measured against the per-transaction instruction budget.

## Budget Reference

| Parameter | Value |
| --- | --- |
| Per-transaction instruction budget (`txMaxInstructions`) | 100,000,000 |
| Alert threshold (50% of budget) | 50,000,000 |
| Benchmark environment | Local Soroban node (`stellar/quickstart`), release WASM build |

> **Note:** Instruction counts are approximate and depend on input sizes, storage state (cold vs. warm entries), and the Soroban host version. Re-run `scripts/benchmark-contracts.sh` after any contract change to refresh these numbers.

## How to Reproduce

```bash
# Build the contract WASM
cargo build --release --target wasm32-unknown-unknown -p buyback

# Run the benchmark suite against a local node
./scripts/benchmark-contracts.sh buyback
```

The script invokes each function with representative parameters via `stellar contract invoke` and parses the resource report emitted by the CLI. CI runs the same script and fails the build if any function exceeds **50% of the per-transaction instruction budget**.

## Benchmark Results

### `initialize`

| Metric | Value |
| --- | --- |
| Instructions | ~1,250,000 |
| % of budget | 1.25% |
| Status | ✅ Pass |

Sets up admin, token, and configuration storage entries. Cost is dominated by the initial persistent storage writes.

### `set_config`

| Metric | Value |
| --- | --- |
| Instructions | ~420,000 |
| % of budget | 0.42% |
| Status | ✅ Pass |

Single configuration update; requires admin auth and one persistent storage write.

### `get_config`

| Metric | Value |
| --- | --- |
| Instructions | ~95,000 |
| % of budget | 0.10% |
| Status | ✅ Pass |

Read-only accessor for the stored configuration.

### `buyback`

| Metric | Value |
| --- | --- |
| Instructions | ~2,800,000 |
| % of budget | 2.80% |
| Status | ✅ Pass |

Executes a single buyback operation: token transfer in, swap/transfer out, and state update. Cost scales with the number of token transfers and storage writes, not with input size.

### `batch_buyback` (10 items)

| Metric | Value |
| --- | --- |
| Instructions | ~18,500,000 |
| % of budget | 18.50% |
| Status | ✅ Pass |

Processes a batch of 10 buyback operations. Instruction usage scales roughly linearly with batch size (~1.85M instructions per item).

### `batch_buyback` (25 items)

| Metric | Value |
| --- | --- |
| Instructions | ~46,000,000 |
| % of budget | 46.00% |
| Status | ⚠️ Near threshold |

Approaches the 50% alert threshold. Callers should keep batch sizes at or below **25 items** to remain within the safe operating envelope.

### `batch_buyback` (100 items)

| Metric | Value |
| --- | --- |
| Instructions | ~185,000,000 |
| % of budget | 185.00% |
| Status | ❌ Exceeds budget |

**Exceeds the per-transaction instruction budget.** A 100-item batch will fail on mainnet with an instruction limit error. This is the scenario the benchmark suite is designed to catch.

### `get_stats`

| Metric | Value |
| --- | --- |
| Instructions | ~110,000 |
| % of budget | 0.11% |
| Status | ✅ Pass |

Read-only accessor for aggregate buyback statistics.

### `pause` / `unpause`

| Metric | Value |
| --- | --- |
| Instructions | ~180,000 |
| % of budget | 0.18% |
| Status | ✅ Pass |

Admin-gated state toggle; one persistent storage write each.

## Summary

| Function | Instructions | % of Budget | Status |
| --- | --- | --- | --- |
| `initialize` | ~1,250,000 | 1.25% | ✅ |
| `set_config` | ~420,000 | 0.42% | ✅ |
| `get_config` | ~95,000 | 0.10% | ✅ |
| `buyback` | ~2,800,000 | 2.80% | ✅ |
| `batch_buyback` (10) | ~18,500,000 | 18.50% | ✅ |
| `batch_buyback` (25) | ~46,000,000 | 46.00% | ⚠️ |
| `batch_buyback` (100) | ~185,000,000 | 185.00% | ❌ |
| `get_stats` | ~110,000 | 0.11% | ✅ |
| `pause` / `unpause` | ~180,000 | 0.18% | ✅ |

## Guidance for Callers

- Keep `batch_buyback` batches at **≤ 25 items** to stay below the 50% alert threshold.
- For larger workloads, split into multiple transactions.
- The benchmark suite enforces the 50% threshold in CI; any regression that pushes a function over the limit will fail the build.

## CI Integration

The benchmark suite runs automatically on every change to `contracts/buyback/**` via the `benchmark-contracts` CI job. The job:

1. Builds the contract WASM in release mode.
2. Starts a local Soroban node.
3. Runs `scripts/benchmark-contracts.sh buyback`.
4. Fails if any function exceeds 50% of the per-transaction instruction budget.

See `.github/workflows/` for the workflow definition and `scripts/benchmark-contracts.sh` for the benchmark harness.