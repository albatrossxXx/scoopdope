import { createHash } from 'crypto';
import { mkdirSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { Client as PgClient } from 'pg';

/**
 * Contract event replay script.
 *
 * Rehydrates core database state (enrollments, certificate issuances, reward
 * claims) from Soroban contract events. Soroban events are the source of truth
 * for these records, so this script can be used to rebuild the database after
 * data loss or corruption.
 *
 * Usage:
 *   ts-node scripts/replay-chain-events.ts [options]
 *
 * Options:
 *   --dry-run            Fetch and reconcile events without writing to the DB.
 *   --from-ledger <n>    First ledger to scan (default: 0).
 *   --to-ledger <n>      Last ledger to scan (default: latest ledger).
 *   --report <path>      Write the JSON reconciliation report to this path.
 *   --help               Show this help text.
 *
 * Environment:
 *   SOROBAN_RPC_URL            Soroban RPC endpoint (required).
 *   ANALYTICS_CONTRACT_ID      Analytics contract id (required).
 *   CERTIFICATE_CONTRACT_ID    Certificate contract id (required).
 *   TOKEN_CONTRACT_ID          Token contract id (required).
 *   DATABASE_URL               PostgreSQL connection string (required unless --dry-run).
 *   REPLAY_PAGE_LIMIT          Events per getEvents page (default: 100, max: 100).
 */

const EVENT_TYPES = {
  PROGRESS_RECORDED: 'progress_recorded',
  CERTIFICATE_MINTED: 'certificate_minted',
  REWARD_CLAIMED: 'reward_claimed',
} as const;

type EventType = (typeof EVENT_TYPES)[keyof typeof EVENT_TYPES];

interface ReplayOptions {
  dryRun: boolean;
  fromLedger: number;
  toLedger: number | null;
  reportPath: string | null;
  help: boolean;
}

interface SorobanEvent {
  type?: string;
  ledger?: number;
  ledgerClosedAt?: string;
  contractId?: string;
  id?: string;
  pagingToken?: string;
  topic?: unknown[];
  value?: unknown;
  inSuccessfulContractCall?: boolean;
}

interface GetEventsResponse {
  events?: SorobanEvent[];
  latestLedger?: number;
  cursor?: string;
}

interface DecodedEvent {
  type: EventType;
  contractId: string;
  ledger: number;
  ledgerClosedAt: string | null;
  eventId: string;
  pagingToken: string | null;
  payload: Record<string, unknown>;
}

interface ReplayRecord {
  event: DecodedEvent;
  table: string;
  key: string;
  values: Record<string, unknown>;
}

interface Discrepancy {
  eventId: string;
  type: EventType;
  ledger: number;
  reason: string;
}

interface ReconciliationReport {
  generatedAt: string;
  dryRun: boolean;
  ledgerRange: { from: number; to: number | null };
  contracts: {
    analytics: string;
    certificate: string;
    token: string;
  };
  eventsFound: {
    total: number;
    byType: Record<string, number>;
    byContract: Record<string, number>;
  };
  records: {
    planned: number;
    inserted: number;
    updated: number;
    unchanged: number;
    skipped: number;
  };
  discrepancies: Discrepancy[];
}

const PAGE_LIMIT_MAX = 100;
const MAX_PAGES = 100_000;

function printHelp(): void {
  console.log(
    [
      'Replay Soroban contract events into the database.',
      '',
      'Options:',
      '  --dry-run            Fetch and reconcile events without writing to the DB.',
      '  --from-ledger <n>    First ledger to scan (default: 0).',
      '  --to-ledger <n>      Last ledger to scan (default: latest ledger).',
      '  --report <path>      Write the JSON reconciliation report to this path.',
      '  --help               Show this help text.',
      '',
      'Environment:',
      '  SOROBAN_RPC_URL, ANALYTICS_CONTRACT_ID, CERTIFICATE_CONTRACT_ID,',
      '  TOKEN_CONTRACT_ID, DATABASE_URL, REPLAY_PAGE_LIMIT',
    ].join('\n'),
  );
}

function parseArgs(argv: string[]): ReplayOptions {
  const options: ReplayOptions = {
    dryRun: false,
    fromLedger: 0,
    toLedger: null,
    reportPath: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--dry-run':
        options.dryRun = true;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      case '--from-ledger': {
        const value = argv[i + 1];
        if (value === undefined) throw new Error('--from-ledger requires a value');
        options.fromLedger = parseLedger(value, '--from-ledger');
        i += 1;
        break;
      }
      case '--to-ledger': {
        const value = argv[i + 1];
        if (value === undefined) throw new Error('--to-ledger requires a value');
        options.toLedger = parseLedger(value, '--to-ledger');
        i += 1;
        break;
      }
      case '--report': {
        const value = argv[i + 1];
        if (value === undefined) throw new Error('--report requires a value');
        options.reportPath = value;
        i += 1;
        break;
      }
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (options.toLedger !== null && options.toLedger < options.fromLedger) {
    throw new Error('--to-ledger must be greater than or equal to --from-ledger');
  }

  return options;
}

function parseLedger(value: string, flag: string): number {
  if (!/^\d+$/.test(value)) {
    throw new Error(`${flag} must be a non-negative integer, got: ${value}`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`${flag} is out of range: ${value}`);
  }
  return parsed;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value || value.trim() === '') {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value.trim();
}

function getPageLimit(): number {
  const raw = process.env.REPLAY_PAGE_LIMIT;
  if (!raw) return PAGE_LIMIT_MAX;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`REPLAY_PAGE_LIMIT must be a positive integer, got: ${raw}`);
  }
  return Math.min(parsed, PAGE_LIMIT_MAX);
}

async function rpcCall<T>(rpcUrl: string, method: string, params: Record<string, unknown>): Promise<T> {
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Soroban RPC ${method} failed with HTTP ${response.status}: ${body}`);
  }

  const json = (await response.json()) as { result?: T; error?: { code?: number; message?: string } };
  if (json.error) {
    throw new Error(`Soroban RPC ${method} error ${json.error.code ?? ''}: ${json.error.message ?? 'unknown error'}`);
  }
  if (json.result === undefined) {
    throw new Error(`Soroban RPC ${method} returned no result`);
  }
  return json.result;
}

async function getLatestLedger(rpcUrl: string): Promise<number> {
  const result = await rpcCall<{ sequence?: number; latestLedger?: number }>(rpcUrl, 'getLatestLedger', {});
  const sequence = result.sequence ?? result.latestLedger;
  if (typeof sequence !== 'number') {
    throw new Error('getLatestLedger did not return a ledger sequence');
  }
  return sequence;
}

/**
 * Fetches all events for a contract within the ledger range using cursor-based
 * pagination. Soroban RPC caps each page at 100 events, so we loop until the
 * RPC returns an empty page or no new cursor.
 */
async function fetchAllEvents(
  rpcUrl: string,
  contractId: string,
  fromLedger: number,
  toLedger: number,
  pageLimit: number,
): Promise<SorobanEvent[]> {
  const all: SorobanEvent[] = [];
  let cursor: string | undefined;
  let pages = 0;

  while (pages < MAX_PAGES) {
    pages += 1;
    const params: Record<string, unknown> = {
      startLedger: fromLedger,
      filters: [{ type: 'contract', contractIds: [contractId] }],
      pagination: cursor ? { cursor, limit: pageLimit } : { limit: pageLimit },
    };

    const result = await rpcCall<GetEventsResponse>(rpcUrl, 'getEvents', params);
    const events = result.events ?? [];

    for (const event of events) {
      if (typeof event.ledger === 'number' && event.ledger > toLedger) {
        return all;
      }
      all.push(event);
    }

    const nextCursor = result.cursor ?? events[events.length - 1]?.pagingToken;
    if (events.length === 0 || !nextCursor || nextCursor === cursor) {
      return all;
    }
    cursor = nextCursor;
  }

  throw new Error(`Exceeded ${MAX_PAGES} pages while fetching events for ${contractId}`);
}

/**
 * Soroban RPC returns event topics and values as XDR-encoded strings (base64)
 * or as already-decoded JSON depending on the RPC version. This helper
 * normalizes both shapes into plain JS values.
 */
function decodeScVal(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') return value;

  // Already-decoded JSON string.
  const trimmed = value.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // Fall through to raw string handling.
    }
  }

  // Base64-encoded XDR ScVal. We do not ship a full XDR decoder here; instead
  // we attempt to extract printable ASCII runs, which covers the symbol and
  // string payloads emitted by our contracts. Structured payloads are expected
  // to be passed through as JSON by the RPC or decoded by the caller.
  try {
    const buffer = Buffer.from(trimmed, 'base64');
    const printable = buffer
      .toString('utf8')
      .replace(/[^\x20-\x7e]/g, ' ')
      .trim();
    if (printable.length > 0) {
      return printable;
    }
  } catch {
    // Not base64; return as-is.
  }

  return value;
}

function normalizeTopic(topic: unknown): string {
  const decoded = decodeScVal(topic);
  if (typeof decoded === 'string') return decoded;
  if (decoded && typeof decoded === 'object') {
    const record = decoded as Record<string, unknown>;
    for (const key of ['symbol', 'string', 'value', 'name']) {
      if (typeof record[key] === 'string') return record[key] as string;
    }
  }
  return String(decoded ?? '');
}

function normalizePayload(value: unknown): Record<string, unknown> {
  const decoded = decodeScVal(value);
  if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
    return decoded as Record<string, unknown>;
  }
  if (Array.isArray(decoded)) {
    return { values: decoded };
  }
  if (decoded === null || decoded === undefined) {
    return {};
  }
  return { value: decoded };
}

function pickString(payload: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return null;
}

function pickNumber(payload: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '' && /^-?\d+(\.\d+)?$/.test(value.trim())) {
      return Number(value.trim());
    }
  }
  return null;
}

function eventTypeFromTopics(topics: unknown[]): EventType | null {
  for (const topic of topics) {
    const normalized = normalizeTopic(topic).toLowerCase();
    if (normalized === EVENT_TYPES.PROGRESS_RECORDED) return EVENT_TYPES.PROGRESS_RECORDED;
    if (normalized === EVENT_TYPES.CERTIFICATE_MINTED) return EVENT_TYPES.CERTIFICATE_MINTED;
    if (normalized === EVENT_TYPES.REWARD_CLAIMED) return EVENT_TYPES.REWARD_CLAIMED;
  }
  return null;
}

function decodeEvent(event: SorobanEvent, fallbackContractId: string): DecodedEvent | null {
  const topics = Array.isArray(event.topic) ? event.topic : [];
  const type = eventTypeFromTopics(topics);
  if (!type) return null;

  const payload = normalizePayload(event.value);
  const contractId = event.contractId ?? fallbackContractId;
  const ledger = typeof event.ledger === 'number' ? event.ledger : 0;
  const eventId =
    event.id ??
    `${contractId}:${ledger}:${event.pagingToken ?? ''}:${type}:${createHash('sha256')
      .update(JSON.stringify({ topics, value: event.value }))
      .digest('hex')
      .slice(0, 16)}`;

  return {
    type,
    contractId,
    ledger,
    ledgerClosedAt: event.ledgerClosedAt ?? null,
    eventId,
    pagingToken: event.pagingToken ?? null,
    payload,
  };
}

function mapEventToRecord(event: DecodedEvent): { record: ReplayRecord | null; discrepancy?: Discrepancy } {
  switch (event.type) {
    case EVENT_TYPES.PROGRESS_RECORDED: {
      const learner = pickString(event.payload, 'learner', 'student', 'user', 'address', 'account');
      const courseId = pickString(event.payload, 'course_id', 'courseId', 'course');
      const progress = pickNumber(event.payload, 'progress', 'percent', 'completion', 'score');
      if (!learner || !courseId) {
        return {
          record: null,
          discrepancy: {
            eventId: event.eventId,
            type: event.type,
            ledger: event.ledger,
            reason: 'progress_recorded event missing learner or course_id',
          },
        };
      }
      return {
        record: {
          event,
          table: 'enrollments',
          key: `${learner}:${courseId}`,
          values: {
            learner_address: learner,
            course_id: courseId,
            progress: progress ?? 0,
            last_event_ledger: event.ledger,
            last_event_id: event.eventId,
          },
        },
      };
    }
    case EVENT_TYPES.CERTIFICATE_MINTED: {
      const learner = pickString(event.payload, 'learner', 'student', 'user', 'recipient', 'address');
      const courseId = pickString(event.payload, 'course_id', 'courseId', 'course');
      const certificateId = pickString(event.payload, 'certificate_id', 'certificateId', 'token_id', 'tokenId', 'id');
      if (!learner || !courseId) {
        return {
          record: null,
          discrepancy: {
            eventId: event.eventId,
            type: event.type,
            ledger: event.ledger,
            reason: 'certificate_minted event missing learner or course_id',
          },
        };
      }
      return {
        record: {
          event,
          table: 'certificate_issuances',
          key: certificateId ?? `${learner}:${courseId}`,
          values: {
            certificate_id: certificateId ?? `${learner}:${courseId}`,
            learner_address: learner,
            course_id: courseId,
            issued_at_ledger: event.ledger,
            issued_at: event.ledgerClosedAt,
            last_event_id: event.eventId,
          },
        },
      };
    }
    case EVENT_TYPES.REWARD_CLAIMED: {
      const learner = pickString(event.payload, 'learner', 'student', 'user', 'recipient', 'address', 'account');
      const amount = pickNumber(event.payload, 'amount', 'value', 'reward');
      const rewardId = pickString(event.payload, 'reward_id', 'rewardId', 'claim_id', 'claimId', 'id');
      if (!learner || amount === null) {
        return {
          record: null,
          discrepancy: {
            eventId: event.eventId,
            type: event.type,
            ledger: event.ledger,
            reason: 'reward_claimed event missing learner or amount',
          },
        };
      }
      return {
        record: {
          event,
          table: 'reward_claims',
          key: rewardId ?? `${learner}:${event.ledger}:${event.eventId}`,
          values: {
            reward_id: rewardId ?? `${learner}:${event.ledger}`,
            learner_address: learner,
            amount,
            claimed_at_ledger: event.ledger,
            claimed_at: event.ledgerClosedAt,
            last_event_id: event.eventId,
          },
        },
      };
    }
    default:
      return {
        record: null,
        discrepancy: {
          eventId: event.eventId,
          type: event.type,
          ledger: event.ledger,
          reason: `unsupported event type: ${event.type}`,
        },
      };
  }
}

const TABLE_UPSERT_SQL: Record<string, { sql: string; conflictColumns: string[] }> = {
  enrollments: {
    conflictColumns: ['learner_address', 'course_id'],
    sql: `
      INSERT INTO enrollments (learner_address, course_id, progress, last_event_ledger, last_event_id)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (learner_address, course_id) DO UPDATE SET
        progress = GREATEST(enrollments.progress, EXCLUDED.progress),
        last_event_ledger = GREATEST(enrollments.last_event_ledger, EXCLUDED.last_event_ledger),
        last_event_id = EXCLUDED.last_event_id
      RETURNING (xmax = 0) AS inserted
    `,
  },
  certificate_issuances: {
    conflictColumns: ['certificate_id'],
    sql: `
      INSERT INTO certificate_issuances
        (certificate_id, learner_address, course_id, issued_at_ledger, issued_at, last_event_id)
      VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (certificate_id) DO UPDATE SET
        learner_address = EXCLUDED.learner_address,
        course_id = EXCLUDED.course_id,
        issued_at_ledger = LEAST(certificate_issuances.issued_at_ledger, EXCLUDED.issued_at_ledger),
        issued_at = COALESCE(certificate_issuances.issued_at, EXCLUDED.issued_at),
        last_event_id = EXCLUDED.last_event_id
      RETURNING (xmax = 0) AS inserted
    `,
  },
  reward_claims: {
    conflictColumns: ['reward_id'],
    sql: `
      INSERT INTO reward_claims
        (reward_id, learner_address, amount, claimed_at_ledger, claimed_at, last_event_id)
      VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (reward_id) DO UPDATE SET
        learner_address = EXCLUDED.learner_address,
        amount = EXCLUDED.amount,
        claimed_at_ledger = LEAST(reward_claims.claimed_at_ledger, EXCLUDED.claimed_at_ledger),
        claimed_at = COALESCE(reward_claims.claimed_at, EXCLUDED.claimed_at),
        last_event_id = EXCLUDED.last_event_id
      RETURNING (xmax = 0) AS inserted
    `,
  },
};

function orderedValues(table: string, values: Record<string, unknown>): unknown[] {
  switch (table) {
    case 'enrollments':
      return [
        values.learner_address,
        values.course_id,
        values.progress,
        values.last_event_ledger,
        values.last_event_id,
      ];
    case 'certificate_issuances':
      return [
        values.certificate_id,
        values.learner_address,
        values.course_id,
        values.issued_at_ledger,
        values.issued_at,
        values.last_event_id,
      ];
    case 'reward_claims':
      return [
        values.reward_id,
        values.learner_address,
        values.amount,
        values.claimed_at_ledger,
        values.claimed_at,
        values.last_event_id,
      ];
    default:
      throw new Error(`No upsert mapping for table: ${table}`);
  }
}

async function applyRecord(client: PgClient, record: ReplayRecord): Promise<'inserted' | 'updated' | 'unchanged'> {
  const mapping = TABLE_UPSERT_SQL[record.table];
  if (!mapping) {
    throw new Error(`No upsert SQL for table: ${record.table}`);
  }
  const params = orderedValues(record.table, record.values);
  const result = await client.query<{ inserted: boolean }>(mapping.sql, params);
  const row = result.rows[0];
  if (!row) return 'unchanged';
  return row.inserted ? 'inserted' : 'updated';
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }

  const rpcUrl = requireEnv('SOROBAN_RPC_URL');
  const analyticsContractId = requireEnv('ANALYTICS_CONTRACT_ID');
  const certificateContractId = requireEnv('CERTIFICATE_CONTRACT_ID');
  const tokenContractId = requireEnv('TOKEN_CONTRACT_ID');
  const pageLimit = getPageLimit();

  const latestLedger = await getLatestLedger(rpcUrl);
  const toLedger = options.toLedger ?? latestLedger;
  if (options.fromLedger > toLedger) {
    throw new Error(`--from-ledger (${options.fromLedger}) is greater than latest ledger (${toLedger})`);
  }

  const contracts: Array<{ name: string; id: string }> = [
    { name: 'analytics', id: analyticsContractId },
    { name: 'certificate', id: certificateContractId },
    { name: 'token', id: tokenContractId },
  ];

  const report: ReconciliationReport = {
    generatedAt: new Date().toISOString(),
    dryRun: options.dryRun,
    ledgerRange: { from: options.fromLedger, to: toLedger },
    contracts: {
      analytics: analyticsContractId,
      certificate: certificateContractId,
      token: tokenContractId,
    },
    eventsFound: { total: 0, byType: {}, byContract: {} },
    records: { planned: 0, inserted: 0, updated: 0, unchanged: 0, skipped: 0 },
    discrepancies: [],
  };

  const records: ReplayRecord[] = [];

  for (const contract of contracts) {
    console.log(`Fetching events for ${contract.name} contract (${contract.id})...`);
    const events = await fetchAllEvents(rpcUrl, contract.id, options.fromLedger, toLedger, pageLimit);
    report.eventsFound.byContract[contract.name] = events.length;
    report.eventsFound.total += events.length;

    for (const rawEvent of events) {
      const decoded = decodeEvent(rawEvent, contract.id);
      if (!decoded) {
        report.records.skipped += 1;
        continue;
      }
      report.eventsFound.byType[decoded.type] = (report.eventsFound.byType[decoded.type] ?? 0) + 1;

      const { record, discrepancy } = mapEventToRecord(decoded);
      if (discrepancy) {
        report.discrepancies.push(discrepancy);
        report.records.skipped += 1;
        continue;
      }
      if (record) {
        records.push(record);
      }
    }
  }

  report.records.planned = records.length;

  if (options.dryRun) {
    console.log(`Dry run: ${records.length} records would be upserted. No database changes made.`);
  } else {
    const databaseUrl = requireEnv('DATABASE_URL');
    const client = new PgClient({ connectionString: databaseUrl });
    await client.connect();
    try {
      await client.query('BEGIN');
      for (const record of records) {
        try {
          const outcome = await applyRecord(client, record);
          if (outcome === 'inserted') report.records.inserted += 1;
          else if (outcome === 'updated') report.records.updated += 1;
          else report.records.unchanged += 1;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          report.discrepancies.push({
            eventId: record.event.eventId,
            type: record.event.type,
            ledger: record.event.ledger,
            reason: `upsert failed: ${message}`,
          });
          report.records.skipped += 1;
        }
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      await client.end();
    }
  }

  const summary = [
    '',
    '=== Replay Reconciliation Report ===',
    `Mode: ${options.dryRun ? 'dry-run' : 'live'}`,
    `Ledger range: ${options.fromLedger}..${toLedger}`,
    `Events found: ${report.eventsFound.total}`,
    `  by type: ${JSON.stringify(report.eventsFound.byType)}`,
    `  by contract: ${JSON.stringify(report.eventsFound.byContract)}`,
    `Records planned: ${report.records.planned}`,
    `Records inserted: ${report.records.inserted}`,
    `Records updated: ${report.records.updated}`,
    `Records unchanged: ${report.records.unchanged}`,
    `Records skipped: ${report.records.skipped}`,
    `Discrepancies: ${report.discrepancies.length}`,
  ].join('\n');
  console.log(summary);

  if (report.discrepancies.length > 0) {
    console.log('\nDiscrepancies:');
    for (const discrepancy of report.discrepancies) {
      console.log(`  - [${discrepancy.type}] ledger ${discrepancy.ledger} (${discrepancy.eventId}): ${discrepancy.reason}`);
    }
  }

  if (options.reportPath) {
    const reportPath = resolve(options.reportPath);
    mkdirSync(dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`\nReport written to ${reportPath}`);
  }
}

main().catch((error) => {
  console.error('Replay failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});