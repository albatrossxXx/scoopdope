# Certificate Contract Performance Benchmarks

This document tracks the Soroban instruction (gas) usage of each public function in the `certificate` contract.

## Instruction Budget

Soroban enforces a per-transaction instruction limit. The current mainnet budget is:

| Parameter | Value |
|-----------|-------|
| Per-transaction instruction limit | `100,000,000` instructions |
| Alert threshold (50% of budget) | `50,000,000` instructions |

Any function consuming more than **50% of the per-transaction instruction budget** will fail the CI benchmark check (see `scripts/benchmark-contracts.sh`).

## How Benchmarks Are Run

Benchmarks are executed against a local Soroban node using the `stellar contract invoke` command, which reports resource usage (including instruction count) for each invocation. The benchmark script parses this report and compares each function's instruction usage against the alert threshold.

```bash
# Run all contract benchmarks
./scripts/benchmark-contracts.sh

# Run benchmarks for the certificate contract only
./scripts/benchmark-contracts.sh certificate
```

Benchmarks are re-run automatically in CI on every change to the contract source.

## Representative Parameters

Each function is benchmarked with representative inputs that reflect realistic production usage, including worst-case batch sizes where applicable.

## Current Benchmark Results

> **Note:** The values below are placeholders and must be refreshed by running `./scripts/benchmark-contracts.sh certificate` against the current contract build. Update this table whenever the contract changes.

| Function | Representative Input | Instructions Used | % of Budget | Status |
|----------|----------------------|-------------------|-------------|--------|
| `initialize` | admin address, contract config | _TBD_ | _TBD_ | _TBD_ |
| `issue` | single certificate issuance | _TBD_ | _TBD_ | _TBD_ |
| `revoke` | single certificate revocation | _TBD_ | _TBD_ | _TBD_ |
| `batch_revoke` | 100 certificate IDs | _TBD_ | _TBD_ | _TBD_ |
| `renew` | single certificate renewal | _TBD_ | _TBD_ | _TBD_ |
| `verify` | single certificate verification | _TBD_ | _TBD_ | _TBD_ |
| `get_certificate` | single certificate lookup | _TBD_ | _TBD_ | _TBD_ |
| `list_certificates` | paginated listing (page size 20) | _TBD_ | _TBD_ | _TBD_ |
| `transfer` | single certificate transfer | _TBD_ | _TBD_ | _TBD_ |
| `update_metadata` | single metadata update | _TBD_ | _TBD_ | _TBD_ |

### Status Legend

- **PASS** — Instruction usage is at or below 50% of the per-transaction budget.
- **WARN** — Instruction usage is between 50% and 75% of the budget; review for optimization.
- **FAIL** — Instruction usage exceeds 50% of the budget; CI will fail and the function must be optimized or the batch size reduced.

## Notes on Batch Operations

Functions that accept a batch of items (such as `batch_revoke`) scale linearly with the number of items. The benchmark uses a batch size of **100** as the representative worst case. If `batch_revoke` with 100 items approaches or exceeds the alert threshold, callers should split large batches across multiple transactions, and the contract should document a recommended maximum batch size.

## Updating This Document

1. Build the contract: `cargo build --release --target wasm32-unknown-unknown`
2. Run the benchmark script: `./scripts/benchmark-contracts.sh certificate`
3. Copy the reported instruction counts into the table above.
4. Commit the updated `PERFORMANCE.md` alongside the contract change.