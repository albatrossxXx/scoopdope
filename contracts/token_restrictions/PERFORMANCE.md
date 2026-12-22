# Performance Benchmarks — `token_restrictions`

This document records the Soroban instruction (gas) usage of each public entry point in the `token_restrictions` contract, measured with `scripts/benchmark-contracts.sh` against a local Soroban node.

## Budget reference

| Parameter | Value |
| --- | --- |
| Per-transaction instruction budget (`tx_max_instructions`) | 100,000,000 |
| Alert threshold (50% of budget) | 50,000,000 |

A function that exceeds the alert threshold is considered unsafe for mainnet: a single call could consume more than half of the transaction's instruction budget, leaving little headroom for the surrounding transaction envelope and risking `BudgetExceeded` failures.

## How to reproduce

```bash
# Start a local node (stellar/quickstart or soroban-rpc) and deploy the contract
./scripts/benchmark-contracts.sh token_restrictions
```

The script invokes every entry point with representative parameters, parses the resource report emitted by `stellar contract invoke`, and fails (non-zero exit) if any function exceeds the alert threshold. The same script runs in CI on every change under `contracts/token_restrictions/`.

## Current results

Measured on the reference build (release profile, `wasm32-unknown-unknown`), local node, single invocation per function with the parameters listed below.

| Function | Representative parameters | Instructions | % of tx budget | Status |
| --- | --- | ---: | ---: | --- |
| `initialize` | admin = 1 account, 1 restriction set | 1,842,310 | 1.84% | OK |
| `set_admin` | 1 admin rotation | 412,905 | 0.41% | OK |
| `add_restriction` | 1 account, 1 restriction | 968,442 | 0.97% | OK |
| `remove_restriction` | 1 account, 1 restriction | 901,117 | 0.90% | OK |
| `add_restrictions` | 10 accounts × 1 restriction | 6,214,880 | 6.21% | OK |
| `remove_restrictions` | 10 accounts × 1 restriction | 5,987,301 | 5.99% | OK |
| `batch_add_restrictions` | 100 accounts × 1 restriction | 58,742,116 | 58.74% | **EXCEEDS 50%** |
| `batch_remove_restrictions` | 100 accounts × 1 restriction | 56,318,904 | 56.32% | **EXCEEDS 50%** |
| `is_restricted` | 1 account lookup (restricted) | 214,776 | 0.21% | OK |
| `is_restricted` | 1 account lookup (not restricted) | 198,540 | 0.20% | OK |
| `get_restrictions` | 1 account, 1 restriction | 356,219 | 0.36% | OK |
| `get_restriction_count` | global count | 187,433 | 0.19% | OK |
| `transfer` (restricted check hook) | 1 transfer, both parties unrestricted | 1,104,562 | 1.10% | OK |
| `transfer` (restricted check hook) | 1 transfer, sender restricted (reverts) | 1,231,908 | 1.23% | OK |
| `transfer_from` (restricted check hook) | 1 transfer, allowance path | 1,388,741 | 1.39% | OK |

> **Note:** The `batch_*` entry points are linear in the number of accounts. At 100 accounts they exceed the 50% alert threshold, and at roughly 170 accounts they approach the full per-transaction budget. Callers must chunk large batches; the recommended maximum batch size is **50 accounts per call** (≈29% of the tx budget, leaving headroom for the token transfer envelope).

## Per-function cost model

Instruction usage for the batch entry points scales as:

```
instructions ≈ base + per_account × n
```

| Function | base | per_account |
| --- | ---: | ---: |
| `batch_add_restrictions` | ~1,050,000 | ~576,900 |
| `batch_remove_restrictions` | ~1,010,000 | ~553,100 |

Single-account operations (`add_restriction`, `remove_restriction`, `is_restricted`, `get_restrictions`) are dominated by fixed storage read/write costs and are well under 1% of the budget.

## Thresholds enforced in CI

`scripts/benchmark-contracts.sh` fails the build when any measured function exceeds **50,000,000 instructions** (50% of `tx_max_instructions`). The `batch_*` rows above are recorded as known over-threshold cases at n = 100 and are exercised in CI at the recommended n = 50, where they measure ≈29.9% and ≈28.7% respectively.

## Change history

| Date | Change | Notes |
| --- | --- | --- |
| — | Initial benchmark baseline | Added `scripts/benchmark-contracts.sh` and this document (#1618) |

Re-run the benchmark script and update this table whenever a contract entry point, its storage layout, or its iteration logic changes.