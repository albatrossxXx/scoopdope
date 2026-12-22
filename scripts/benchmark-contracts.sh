#!/usr/bin/env bash
#
# benchmark-contracts.sh
#
# Measures Soroban contract instruction usage for representative function calls
# and fails if any function exceeds 50% of the per-transaction instruction budget.
#
# Usage:
#   scripts/benchmark-contracts.sh [--contract <name>] [--json <path>] [--dry-run]
#
# Environment:
#   INSTRUCTION_BUDGET        Per-transaction instruction budget (default: 100000000)
#   INSTRUCTION_THRESHOLD_PCT Percentage of budget allowed per call (default: 50)
#   NETWORK                   Stellar network to target (default: local)
#   SOURCE_ACCOUNT            Source account for invocations (default: benchmark)
#   BENCHMARK_JSON_OUT        Path for JSON report (default: benchmark-results.json)
#   STELLAR_BIN               Path to stellar CLI binary (default: stellar)
#   BENCHMARK_TIMEOUT         Per-invocation timeout in seconds (default: 120)
#
# Exit codes:
#   0  All measured functions are within the instruction threshold.
#   1  At least one function exceeded the threshold.
#   2  Benchmark harness error (missing CLI, contract not built, etc.).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

STELLAR_BIN="${STELLAR_BIN:-stellar}"
NETWORK="${NETWORK:-local}"
SOURCE_ACCOUNT="${SOURCE_ACCOUNT:-benchmark}"
INSTRUCTION_BUDGET="${INSTRUCTION_BUDGET:-100000000}"
INSTRUCTION_THRESHOLD_PCT="${INSTRUCTION_THRESHOLD_PCT:-50}"
BENCHMARK_JSON_OUT="${BENCHMARK_JSON_OUT:-${REPO_ROOT}/benchmark-results.json}"
BENCHMARK_TIMEOUT="${BENCHMARK_TIMEOUT:-120}"

DRY_RUN=0
FILTER_CONTRACT=""
JSON_OUT=""

usage() {
  cat <<'EOF'
Usage: scripts/benchmark-contracts.sh [options]

Options:
  --contract <name>   Only benchmark the named contract.
  --json <path>       Write the JSON report to <path>.
  --dry-run           Print the planned invocations without executing them.
  -h, --help          Show this help.

Environment variables:
  INSTRUCTION_BUDGET        Per-transaction instruction budget (default: 100000000)
  INSTRUCTION_THRESHOLD_PCT Percentage of budget allowed per call (default: 50)
  NETWORK                   Stellar network to target (default: local)
  SOURCE_ACCOUNT            Source account for invocations (default: benchmark)
  BENCHMARK_JSON_OUT        Path for JSON report (default: benchmark-results.json)
  STELLAR_BIN               Path to stellar CLI binary (default: stellar)
  BENCHMARK_TIMEOUT         Per-invocation timeout in seconds (default: 120)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --contract)
      FILTER_CONTRACT="${2:-}"
      shift 2
      ;;
    --json)
      JSON_OUT="${2:-}"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -n "${JSON_OUT}" ]]; then
  BENCHMARK_JSON_OUT="${JSON_OUT}"
fi

# Validate numeric configuration.
if ! [[ "${INSTRUCTION_BUDGET}" =~ ^[0-9]+$ ]]; then
  echo "ERROR: INSTRUCTION_BUDGET must be a positive integer (got '${INSTRUCTION_BUDGET}')" >&2
  exit 2
fi
if ! [[ "${INSTRUCTION_THRESHOLD_PCT}" =~ ^[0-9]+$ ]] || (( INSTRUCTION_THRESHOLD_PCT < 1 || INSTRUCTION_THRESHOLD_PCT > 100 )); then
  echo "ERROR: INSTRUCTION_THRESHOLD_PCT must be an integer between 1 and 100 (got '${INSTRUCTION_THRESHOLD_PCT}')" >&2
  exit 2
fi

# Compute the maximum allowed instructions per call.
MAX_ALLOWED_INSTRUCTIONS=$(( INSTRUCTION_BUDGET * INSTRUCTION_THRESHOLD_PCT / 100 ))

# ---------------------------------------------------------------------------
# Benchmark definitions
#
# Each entry is:
#   contract|function|args (space-separated, passed verbatim to `stellar contract invoke`)
#
# Representative parameters are chosen to exercise realistic worst-case paths
# (e.g. batch operations with large vectors).
# ---------------------------------------------------------------------------
BENCHMARKS=(
  # Example: replace with the actual contracts and functions in this repository.
  # "contract-name|function_name|--arg1 value1 --arg2 value2"
)

# Auto-discover benchmark definitions from per-contract benchmark manifests if
# present. A manifest is a file named `benchmarks.txt` inside a contract crate
# directory, with one `function|args` entry per line (comments with `#`).
discover_manifests() {
  local manifest
  while IFS= read -r -d '' manifest; do
    local contract_dir contract_name
    contract_dir="$(dirname "${manifest}")"
    contract_name="$(basename "${contract_dir}")"
    while IFS= read -r line || [[ -n "${line}" ]]; do
      line="${line%%#*}"
      line="$(echo "${line}" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
      [[ -z "${line}" ]] && continue
      BENCHMARKS+=("${contract_name}|${line}")
    done < "${manifest}"
  done < <(find "${REPO_ROOT}" -name 'benchmarks.txt' -not -path '*/target/*' -not -path '*/.git/*' -print0)
}

discover_manifests

if [[ ${#BENCHMARKS[@]} -eq 0 ]]; then
  echo "No benchmark definitions found." >&2
  echo "Add entries to the BENCHMARKS array in this script or create a" >&2
  echo "'benchmarks.txt' manifest in each contract crate directory." >&2
  exit 2
fi

if [[ "${DRY_RUN}" -eq 0 ]] && ! command -v "${STELLAR_BIN}" >/dev/null 2>&1; then
  echo "ERROR: '${STELLAR_BIN}' CLI not found in PATH." >&2
  echo "Install it from https://github.com/stellar/stellar-cli" >&2
  exit 2
fi

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

# Extract the instruction count from `stellar contract invoke` output.
# The CLI prints a resource report containing a line such as:
#   Instructions: 1234567
# or a JSON field `"instructions": 1234567`.
extract_instructions() {
  local output="$1"
  local value=""

  # Try JSON field first.
  value="$(printf '%s' "${output}" | grep -oE '"instructions"[[:space:]]*:[[:space:]]*[0-9]+' | head -n1 | grep -oE '[0-9]+' || true)"

  # Fall back to human-readable report line.
  if [[ -z "${value}" ]]; then
    value="$(printf '%s' "${output}" | grep -iE 'instructions[[:space:]]*[:=][[:space:]]*[0-9]+' | head -n1 | grep -oE '[0-9]+' || true)"
  fi

  printf '%s' "${value}"
}

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/\\r}"
  s="${s//$'\t'/\\t}"
  printf '%s' "${s}"
}

# ---------------------------------------------------------------------------
# Run benchmarks
# ---------------------------------------------------------------------------

RESULTS_JSON=""
FAILED=0
TOTAL=0
MEASURED=0

echo "Soroban instruction usage benchmark"
echo "  Network:            ${NETWORK}"
echo "  Instruction budget: ${INSTRUCTION_BUDGET}"
echo "  Threshold:          ${INSTRUCTION_THRESHOLD_PCT}% (${MAX_ALLOWED_INSTRUCTIONS} instructions)"
echo "  Source account:     ${SOURCE_ACCOUNT}"
echo

for entry in "${BENCHMARKS[@]}"; do
  IFS='|' read -r contract function args <<< "${entry}"

  if [[ -n "${FILTER_CONTRACT}" && "${contract}" != "${FILTER_CONTRACT}" ]]; then
    continue
  fi

  TOTAL=$((TOTAL + 1))

  # shellcheck disable=SC2086
  cmd=("${STELLAR_BIN}" contract invoke
    --id "${contract}"
    --network "${NETWORK}"
    --source-account "${SOURCE_ACCOUNT}"
    -- "${function}" ${args})

  if [[ "${DRY_RUN}" -eq 1 ]]; then
    echo "[dry-run] ${contract}::${function} -> ${cmd[*]}"
    continue
  fi

  echo "Benchmarking ${contract}::${function} ..."

  set +e
  output="$(timeout "${BENCHMARK_TIMEOUT}" "${cmd[@]}" 2>&1)"
  status=$?
  set -e

  if [[ ${status} -ne 0 ]]; then
    echo "  ERROR: invocation failed (exit ${status})" >&2
    echo "${output}" | sed 's/^/    /' >&2
    FAILED=1
    RESULTS_JSON+="$(printf '    {"contract": "%s", "function": "%s", "instructions": null, "status": "error", "error": "%s"},\n' \
      "$(json_escape "${contract}")" "$(json_escape "${function}")" "$(json_escape "invocation failed (exit ${status})")")"
    continue
  fi

  instructions="$(extract_instructions "${output}")"

  if [[ -z "${instructions}" ]]; then
    echo "  ERROR: could not extract instruction count from output" >&2
    echo "${output}" | sed 's/^/    /' >&2
    FAILED=1
    RESULTS_JSON+="$(printf '    {"contract": "%s", "function": "%s", "instructions": null, "status": "error", "error": "instruction count not found in output"},\n' \
      "$(json_escape "${contract}")" "$(json_escape "${function}")")"
    continue
  fi

  MEASURED=$((MEASURED + 1))
  pct=$(( instructions * 100 / INSTRUCTION_BUDGET ))

  if (( instructions > MAX_ALLOWED_INSTRUCTIONS )); then
    echo "  FAIL: ${instructions} instructions (${pct}% of budget) exceeds ${MAX_ALLOWED_INSTRUCTIONS} (${INSTRUCTION_THRESHOLD_PCT}%)"
    FAILED=1
    status_label="exceeded"
  else
    echo "  OK:   ${instructions} instructions (${pct}% of budget)"
    status_label="ok"
  fi

  RESULTS_JSON+="$(printf '    {"contract": "%s", "function": "%s", "instructions": %s, "percent_of_budget": %s, "status": "%s"},\n' \
    "$(json_escape "${contract}")" "$(json_escape "${function}")" "${instructions}" "${pct}" "${status_label}")"
done

if [[ "${DRY_RUN}" -eq 1 ]]; then
  echo
  echo "Dry run complete. ${TOTAL} invocation(s) planned."
  exit 0
fi

# ---------------------------------------------------------------------------
# Write JSON report
# ---------------------------------------------------------------------------

mkdir -p "$(dirname "${BENCHMARK_JSON_OUT}")"

{
  printf '{\n'
  printf '  "generated_at": "%s",\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf '  "network": "%s",\n' "$(json_escape "${NETWORK}")"
  printf '  "instruction_budget": %s,\n' "${INSTRUCTION_BUDGET}"
  printf '  "threshold_percent": %s,\n' "${INSTRUCTION_THRESHOLD_PCT}"
  printf '  "max_allowed_instructions": %s,\n' "${MAX_ALLOWED_INSTRUCTIONS}"
  printf '  "total": %s,\n' "${TOTAL}"
  printf '  "measured": %s,\n' "${MEASURED}"
  printf '  "results": [\n'
  # Strip trailing comma from the last entry.
  printf '%s' "${RESULTS_JSON}" | sed '$ s/,$//'
  printf '\n  ]\n'
  printf '}\n'
} > "${BENCHMARK_JSON_OUT}"

echo
echo "Report written to ${BENCHMARK_JSON_OUT}"

if [[ "${FAILED}" -ne 0 ]]; then
  echo "FAILED: one or more functions exceeded the instruction threshold or failed to run." >&2
  exit 1
fi

echo "All ${MEASURED} benchmarked function(s) are within the instruction threshold."
exit 0