# Contract Size Budget

Soroban contracts are compiled to WebAssembly (WASM) and deployed on-chain. Stellar enforces hard limits on contract size, and larger binaries cost more in fees and resources. To keep deployments reliable and fees predictable, this repository enforces a **64 KB (65,536 bytes) size budget** for every compiled contract WASM.

## Why 64 KB?

- **Deployment limits:** Stellar imposes an absolute maximum on contract WASM size. A contract that grows past the limit cannot be deployed at all — and discovering that at deploy time is expensive.
- **Fee cost:** Larger WASM binaries increase the cost of uploading and instantiating contracts. Stellar's recommended guideline for optimal fee cost is 64 KB.
- **Early warning:** Binary size grows silently as features are added. Enforcing a budget in CI surfaces growth immediately, while the change is still small and easy to address.

## How the check works

The `contracts.yml` CI workflow builds the contracts and then runs a size check over every `*.wasm` file in `target/wasm32-unknown-unknown/release/`. The check:

1. Prints the size of each contract WASM.
2. Fails the build if any binary exceeds 64 KB.
3. Writes a size report to the CI step summary so contributors can track size trends over time.

## Running the check locally

Build the contracts and run the size check with:

```bash
make check-contract-sizes
```

This compiles the contracts for `wasm32-unknown-unknown` in release mode and reports the size of each WASM binary, failing if any exceeds 64 KB.

You can also run the size check directly against already-built binaries:

```bash
MAX_SIZE=65536
for wasm in target/wasm32-unknown-unknown/release/*.wasm; do
  size=$(wc -c < "$wasm")
  echo "$(basename "$wasm"): ${size} bytes"
  if [ "$size" -gt "$MAX_SIZE" ]; then
    echo "ERROR: $(basename "$wasm") exceeds 64 KB (${size} bytes)"
    exit 1
  fi
done
```

## What to do if a contract exceeds the budget

If a contract grows past 64 KB, consider:

- **Removing unused code and dependencies** — check `Cargo.toml` for crates that are no longer needed.
- **Enabling size optimizations** — ensure release profile settings such as `opt-level = "z"` (or `"s"`), `lto = true`, and `codegen-units = 1` are enabled for the contract crate.
- **Splitting functionality** — move rarely used logic into a separate contract if the design allows.
- **Avoiding unnecessary generics and formatting** — generic monomorphization and formatting machinery (e.g. `format!`) can bloat binaries significantly.

If the budget genuinely needs to change, update the limit in both the CI workflow and the `check-contract-sizes` Makefile target, and document the rationale here.