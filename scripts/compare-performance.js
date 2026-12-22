#!/usr/bin/env node

const fs = require('fs');
const path = require('path');

const currentFile = process.argv[2];
const baselineFile = process.argv[3];
const updateBaseline = process.argv.includes('--update-baseline');

// Contract instruction-budget mode flags.
const contractMode = process.argv.includes('--contracts');
const updatePerformanceDocs = process.argv.includes('--update-performance-docs');
const performanceDocsRoot = (() => {
  const idx = process.argv.indexOf('--performance-docs-root');
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : null;
})();

if (!currentFile || !fs.existsSync(currentFile)) {
  console.error('Usage: compare-performance.js <current.json> <baseline.json> [--update-baseline]');
  process.exit(1);
}

const current = JSON.parse(fs.readFileSync(currentFile, 'utf8'));
const baseline = baselineFile && fs.existsSync(baselineFile)
  ? JSON.parse(fs.readFileSync(baselineFile, 'utf8'))
  : null;

// Maximum allowed regression (as a fraction) before the comparison fails CI.
const REGRESSION_THRESHOLD = 0.20;

// Soroban per-transaction instruction budget. A function may consume at most
// 50% of this budget before CI fails.
const INSTRUCTION_BUDGET = 100000000;
const INSTRUCTION_BUDGET_THRESHOLD = 0.5;
const MAX_ALLOWED_INSTRUCTIONS = Math.floor(INSTRUCTION_BUDGET * INSTRUCTION_BUDGET_THRESHOLD);

// Determine whether the current run contains at least one successful (200) response.
// This guards against wrong-path (all-404) runs being recorded as a new baseline.
function countSuccessfulResponses(result) {
  if (!result || typeof result !== 'object') {
    return 0;
  }

  // Preferred: explicit success counter emitted by the load test scripts.
  if (typeof result.successful_responses === 'number') {
    return result.successful_responses;
  }

  // Fallback: derive from a status-code breakdown if present.
  const statusCodes = result.status_codes || result.statusCodes;
  if (statusCodes && typeof statusCodes === 'object') {
    return Number(statusCodes['200'] || statusCodes[200] || 0);
  }

  // Fallback: derive from a metrics object containing http_req_* counters.
  const metrics = result.metrics || {};
  if (typeof metrics.successful_responses === 'number') {
    return metrics.successful_responses;
  }
  if (typeof metrics.http_reqs_200 === 'number') {
    return metrics.http_reqs_200;
  }

  return 0;
}

// Normalize a results document into a flat map of scenario -> { p95, ... }.
// Supports both a flat `metrics` object and a `scenarios` object where each
// scenario carries its own metrics (e.g. { scenarios: { browse: { p95: 123 } } }).
function extractScenarios(result) {
  const scenarios = {};

  if (!result || typeof result !== 'object') {
    return scenarios;
  }

  if (result.scenarios && typeof result.scenarios === 'object') {
    Object.keys(result.scenarios).forEach(name => {
      const scenario = result.scenarios[name] || {};
      const metrics = scenario.metrics || scenario;
      scenarios[name] = {
        p95: typeof metrics.p95 === 'number' ? metrics.p95 : null,
        metrics,
      };
    });
  }

  // Flat metrics object: treat each metric as its own scenario entry.
  if (result.metrics && typeof result.metrics === 'object') {
    Object.keys(result.metrics).forEach(metric => {
      if (!scenarios[metric]) {
        const value = result.metrics[metric];
        scenarios[metric] = {
          p95: typeof value === 'number' ? value : null,
          metrics: { p95: value },
        };
      }
    });
  }

  return scenarios;
}

function formatMs(value) {
  return typeof value === 'number' ? `${value.toFixed(2)} ms` : 'n/a';
}

function formatPercent(value) {
  if (typeof value !== 'number' || !isFinite(value)) {
    return 'n/a';
  }
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(2)}%`;
}

function formatInstructions(value) {
  if (typeof value !== 'number' || !isFinite(value)) {
    return 'n/a';
  }
  return value.toLocaleString('en-US');
}

// ---------------------------------------------------------------------------
// Contract instruction-usage benchmark mode
// ---------------------------------------------------------------------------

// Normalize the benchmark JSON produced by scripts/benchmark-contracts.sh.
// Expected shape (tolerant of variations):
// {
//   "contracts": {
//     "<contract>": {
//       "functions": {
//         "<fn>": { "instructions": 12345, "cpu_insns": ..., "mem_bytes": ... }
//       }
//     }
//   }
// }
// Also supports a flat list: { "results": [ { "contract": "...", "function": "...", "instructions": N } ] }
function extractContractBenchmarks(result) {
  const contracts = {};

  if (!result || typeof result !== 'object') {
    return contracts;
  }

  const addEntry = (contractName, fnName, entry) => {
    if (!contractName || !fnName) {
      return;
    }
    if (!contracts[contractName]) {
      contracts[contractName] = { functions: {} };
    }
    const instructions = typeof entry.instructions === 'number'
      ? entry.instructions
      : (typeof entry.cpu_insns === 'number' ? entry.cpu_insns : null);
    contracts[contractName].functions[fnName] = {
      instructions,
      cpu_insns: typeof entry.cpu_insns === 'number' ? entry.cpu_insns : instructions,
      mem_bytes: typeof entry.mem_bytes === 'number' ? entry.mem_bytes : null,
    };
  };

  if (result.contracts && typeof result.contracts === 'object') {
    Object.keys(result.contracts).forEach(contractName => {
      const contract = result.contracts[contractName] || {};
      const functions = contract.functions || contract;
      Object.keys(functions).forEach(fnName => {
        const entry = functions[fnName];
        if (entry && typeof entry === 'object') {
          addEntry(contractName, fnName, entry);
        }
      });
    });
  }

  if (Array.isArray(result.results)) {
    result.results.forEach(entry => {
      if (entry && typeof entry === 'object') {
        addEntry(entry.contract, entry.function, entry);
      }
    });
  }

  return contracts;
}

function buildContractComparison(currentBenchmarks, baselineBenchmarks) {
  const comparison = {
    timestamp: new Date().toISOString(),
    instruction_budget: INSTRUCTION_BUDGET,
    threshold_percent: INSTRUCTION_BUDGET_THRESHOLD * 100,
    max_allowed_instructions: MAX_ALLOWED_INSTRUCTIONS,
    contracts: {},
    violations: [],
  };

  Object.keys(currentBenchmarks).forEach(contractName => {
    const currentFns = currentBenchmarks[contractName].functions;
    const baselineFns = baselineBenchmarks[contractName]
      ? baselineBenchmarks[contractName].functions
      : {};

    const contractResult = { functions: {}, violations: [] };

    Object.keys(currentFns).forEach(fnName => {
      const currentEntry = currentFns[fnName];
      const baselineEntry = baselineFns[fnName] || null;

      const currentInstructions = currentEntry.instructions;
      const baselineInstructions = baselineEntry ? baselineEntry.instructions : null;

      const budgetPercent = typeof currentInstructions === 'number'
        ? (currentInstructions / INSTRUCTION_BUDGET) * 100
        : null;

      const exceedsThreshold = typeof currentInstructions === 'number'
        ? currentInstructions > MAX_ALLOWED_INSTRUCTIONS
        : false;

      const changePercent = baselineInstructions && baselineInstructions > 0 && typeof currentInstructions === 'number'
        ? ((currentInstructions - baselineInstructions) / baselineInstructions) * 100
        : null;

      const regressed = baselineInstructions && baselineInstructions > 0 && typeof currentInstructions === 'number'
        ? currentInstructions > baselineInstructions * (1 + REGRESSION_THRESHOLD)
        : false;

      contractResult.functions[fnName] = {
        baseline_instructions: baselineInstructions,
        current_instructions: currentInstructions,
        budget_percent: budgetPercent,
        change_percent: changePercent,
        exceeds_threshold: exceedsThreshold,
        regressed,
      };

      if (exceedsThreshold) {
        contractResult.violations.push(fnName);
        comparison.violations.push(`${contractName}.${fnName}`);
      }
    });

    comparison.contracts[contractName] = contractResult;
  });

  return comparison;
}

function buildContractMarkdown(comparison) {
  const lines = [];
  lines.push('## Contract Instruction Usage Benchmarks');
  lines.push('');
  lines.push(`Generated: ${comparison.timestamp}`);
  lines.push('');
  lines.push(
    `Per-transaction instruction budget: ${formatInstructions(comparison.instruction_budget)}. ` +
    `Threshold: ${comparison.threshold_percent.toFixed(0)}% ` +
    `(${formatInstructions(comparison.max_allowed_instructions)} instructions).`
  );
  lines.push('');

  const contractNames = Object.keys(comparison.contracts);
  if (contractNames.length === 0) {
    lines.push('_No contract benchmark results were found._');
  } else {
    contractNames.forEach(contractName => {
      const contract = comparison.contracts[contractName];
      lines.push(`### ${contractName}`);
      lines.push('');
      lines.push('| Function | Baseline Instructions | Current Instructions | % of Budget | Change | Status |');
      lines.push('| --- | --- | --- | --- | --- | --- |');
      Object.keys(contract.functions).forEach(fnName => {
        const fn = contract.functions[fnName];
        let status = '✅ OK';
        if (fn.exceeds_threshold) {
          status = '❌ Exceeds 50% budget';
        } else if (fn.regressed) {
          status = '⚠️ Regression';
        }
        lines.push(
          `| ${fnName} | ${formatInstructions(fn.baseline_instructions)} | ` +
          `${formatInstructions(fn.current_instructions)} | ` +
          `${typeof fn.budget_percent === 'number' ? fn.budget_percent.toFixed(2) + '%' : 'n/a'} | ` +
          `${formatPercent(fn.change_percent)} | ${status} |`
        );
      });
      lines.push('');
    });
  }

  if (comparison.violations.length > 0) {
    lines.push(
      `**FAILED:** ${comparison.violations.length} function(s) exceed ` +
      `${comparison.threshold_percent.toFixed(0)}% of the instruction budget: ` +
      `${comparison.violations.join(', ')}.`
    );
  } else {
    lines.push(
      `All functions within the ${comparison.threshold_percent.toFixed(0)}% instruction-budget threshold.`
    );
  }

  return lines.join('\n') + '\n';
}

function buildPerformanceDoc(contractName, contractComparison) {
  const lines = [];
  lines.push(`# ${contractName} Performance`);
  lines.push('');
  lines.push('This document records the instruction usage of each contract function, measured by');
  lines.push('`scripts/benchmark-contracts.sh` against a local Soroban node.');
  lines.push('');
  lines.push(`- Per-transaction instruction budget: ${formatInstructions(INSTRUCTION_BUDGET)}`);
  lines.push(`- Alert threshold: ${(INSTRUCTION_BUDGET_THRESHOLD * 100).toFixed(0)}% of budget (${formatInstructions(MAX_ALLOWED_INSTRUCTIONS)} instructions)`);
  lines.push(`- Last benchmarked: ${contractComparison.timestamp}`);
  lines.push('');
  lines.push('## Per-function instruction costs');
  lines.push('');
  lines.push('| Function | Instructions | % of Budget | Status |');
  lines.push('| --- | --- | --- | --- |');
  Object.keys(contractComparison.functions).forEach(fnName => {
    const fn = contractComparison.functions[fnName];
    const status = fn.exceeds_threshold ? '❌ Exceeds 50% budget' : '✅ OK';
    lines.push(
      `| ${fnName} | ${formatInstructions(fn.current_instructions)} | ` +
      `${typeof fn.budget_percent === 'number' ? fn.budget_percent.toFixed(2) + '%' : 'n/a'} | ${status} |`
    );
  });
  lines.push('');
  lines.push('## Re-running benchmarks');
  lines.push('');
  lines.push('```bash');
  lines.push('./scripts/benchmark-contracts.sh');
  lines.push('```');
  lines.push('');
  return lines.join('\n');
}

if (contractMode) {
  const currentBenchmarks = extractContractBenchmarks(current);
  const baselineBenchmarks = extractContractBenchmarks(baseline);
  const contractComparison = buildContractComparison(currentBenchmarks, baselineBenchmarks);
  contractComparison.markdown = buildContractMarkdown(contractComparison);

  if (updateBaseline) {
    if (!baselineFile) {
      console.error('ERROR: --update-baseline requires a baseline file path.');
      process.exit(1);
    }
    const baselineDir = path.dirname(baselineFile);
    if (baselineDir && !fs.existsSync(baselineDir)) {
      fs.mkdirSync(baselineDir, { recursive: true });
    }
    fs.writeFileSync(baselineFile, JSON.stringify(current, null, 2) + '\n');
    console.error(`Baseline updated: ${baselineFile}`);
  }

  if (updatePerformanceDocs) {
    const root = performanceDocsRoot || process.cwd();
    Object.keys(contractComparison.contracts).forEach(contractName => {
      const contractDir = path.join(root, contractName);
      if (!fs.existsSync(contractDir)) {
        fs.mkdirSync(contractDir, { recursive: true });
      }
      const docPath = path.join(contractDir, 'PERFORMANCE.md');
      fs.writeFileSync(docPath, buildPerformanceDoc(contractName, contractComparison.contracts[contractName]));
      console.error(`Updated ${docPath}`);
    });
  }

  process.stdout.write(JSON.stringify(contractComparison, null, 2) + '\n');

  if (process.argv.includes('--markdown')) {
    process.stdout.write('\n' + contractComparison.markdown);
  }

  if (contractComparison.violations.length > 0) {
    console.error(
      `ERROR: ${contractComparison.violations.length} contract function(s) exceed ` +
      `${contractComparison.threshold_percent.toFixed(0)}% of the instruction budget: ` +
      `${contractComparison.violations.join(', ')}.`
    );
    process.exit(1);
  }

  process.exit(0);
}

// ---------------------------------------------------------------------------
// Load test performance comparison mode (default)
// ---------------------------------------------------------------------------

const successfulResponses = countSuccessfulResponses(current);

if (successfulResponses <= 0) {
  console.error(
    'ERROR: Current performance results contain no successful (200) responses. ' +
    'This usually indicates the load tests targeted the wrong API path (e.g. missing /api/v1 prefix). ' +
    'Refusing to compare or update the baseline.'
  );
  process.exit(1);
}

const currentScenarios = extractScenarios(current);
const baselineScenarios = extractScenarios(baseline);

const comparison = {
  timestamp: new Date().toISOString(),
  successful_responses: successfulResponses,
  current_metrics: current.metrics,
  baseline_metrics: baseline?.metrics || {},
  metrics: {},
  scenarios: {},
  regressions: [],
};

Object.keys(current.metrics || {}).forEach(metric => {
  const currentValue = current.metrics[metric];
  const baselineValue = baseline?.metrics?.[metric] || currentValue;

  comparison.metrics[metric] = {
    baseline: baselineValue,
    current: currentValue,
    change: currentValue - baselineValue,
    change_percent: baselineValue > 0 ? ((currentValue - baselineValue) / baselineValue) * 100 : 0,
  };
});

// Compute before/after p95 per scenario and flag regressions over the threshold.
Object.keys(currentScenarios).forEach(name => {
  const currentP95 = currentScenarios[name].p95;
  const baselineP95 = baselineScenarios[name] ? baselineScenarios[name].p95 : null;

  const changePercent = baselineP95 && baselineP95 > 0 && typeof currentP95 === 'number'
    ? ((currentP95 - baselineP95) / baselineP95) * 100
    : 0;

  const regressed = baselineP95 && baselineP95 > 0 && typeof currentP95 === 'number'
    ? currentP95 > baselineP95 * (1 + REGRESSION_THRESHOLD)
    : false;

  comparison.scenarios[name] = {
    baseline_p95: baselineP95,
    current_p95: currentP95,
    change_percent: changePercent,
    regressed,
  };

  if (regressed) {
    comparison.regressions.push(name);
  }
});

function buildMarkdown(comparison) {
  const lines = [];
  lines.push('## Load Test Performance Comparison');
  lines.push('');
  lines.push(`Generated: ${comparison.timestamp}`);
  lines.push('');

  const scenarioNames = Object.keys(comparison.scenarios);
  if (scenarioNames.length === 0) {
    lines.push('_No scenario metrics were found in the results._');
  } else {
    lines.push('| Scenario | Baseline p95 | Current p95 | Change | Status |');
    lines.push('| --- | --- | --- | --- | --- |');
    scenarioNames.forEach(name => {
      const s = comparison.scenarios[name];
      const status = s.regressed ? '❌ Regression' : '✅ OK';
      lines.push(
        `| ${name} | ${formatMs(s.baseline_p95)} | ${formatMs(s.current_p95)} | ${formatPercent(s.change_percent)} | ${status} |`
      );
    });
  }

  lines.push('');
  if (comparison.regressions.length > 0) {
    lines.push(
      `**FAILED:** ${comparison.regressions.length} scenario(s) regressed by more than ` +
      `${(REGRESSION_THRESHOLD * 100).toFixed(0)}% over baseline: ${comparison.regressions.join(', ')}.`
    );
  } else {
    lines.push(`All scenarios within the ${(REGRESSION_THRESHOLD * 100).toFixed(0)}% regression threshold.`);
  }

  return lines.join('\n') + '\n';
}

comparison.markdown = buildMarkdown(comparison);

if (updateBaseline) {
  if (!baselineFile) {
    console.error('ERROR: --update-baseline requires a baseline file path.');
    process.exit(1);
  }

  const baselineDir = path.dirname(baselineFile);
  if (baselineDir && !fs.existsSync(baselineDir)) {
    fs.mkdirSync(baselineDir, { recursive: true });
  }

  fs.writeFileSync(baselineFile, JSON.stringify(current, null, 2) + '\n');
  console.error(`Baseline updated: ${baselineFile}`);
}

process.stdout.write(JSON.stringify(comparison, null, 2) + '\n');

// Emit the markdown summary for PR comments when requested.
if (process.argv.includes('--markdown')) {
  process.stdout.write('\n' + comparison.markdown);
}

if (comparison.regressions.length > 0) {
  console.error(
    `ERROR: Performance regression detected in ${comparison.regressions.length} scenario(s): ` +
    `${comparison.regressions.join(', ')}. ` +
    `p95 exceeded baseline by more than ${(REGRESSION_THRESHOLD * 100).toFixed(0)}%.`
  );
  process.exit(1);
}