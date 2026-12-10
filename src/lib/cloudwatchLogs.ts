import {
  CloudWatchLogsClient,
  GetQueryResultsCommand,
  StartQueryCommand,
  StopQueryCommand,
} from '@aws-sdk/client-cloudwatch-logs';
import type { IntegrationStatus } from '../types/incident';
import { redact } from './redact';

/**
 * Read-only CloudWatch Logs reader for the Log Analyst agent. Uses Logs Insights
 * (StartQuery / GetQueryResults / StopQuery) — the task role needs nothing else.
 * Like metricsClient, it never fabricates data: unconfigured or failing backends are
 * reported through integration_health and the event list stays empty.
 */

export interface LogEvent {
  timestamp: string;
  log_group: string;
  message: string;
}

export interface LogFetchResult {
  fetched_at: string;
  window_start: string;
  window_end: string;
  log_groups: string[];
  events: LogEvent[];
  truncated: boolean;
  integration_health: { cloudwatch: IntegrationStatus; detail?: string };
}

export interface LogReader {
  fetch(services: string[], startedAt: string): Promise<LogFetchResult>;
}

export interface CloudWatchLike {
  send(cmd: StartQueryCommand | GetQueryResultsCommand | StopQueryCommand): Promise<unknown>;
}

export const LOG_QUERY = [
  'fields @timestamp, @message, @log',
  '| filter @message like /(?i)(error|exception|fatal|panic|timeout|timed out|refused|oom|killed|unavailable|denied)/',
  '| sort @timestamp desc',
].join('\n');

const MAX_EVENTS = 200;
const MAX_MESSAGE_CHARS = 1000;
const LOG_GROUP_RE = /^[\w./#-]{1,512}$/;

/** service → log groups, from CLOUDWATCH_LOG_GROUP_MAP (JSON) or CLOUDWATCH_LOG_GROUP_PREFIX + service. */
export function resolveLogGroups(services: string[], env: Record<string, string | undefined> = process.env): string[] {
  const groups = new Set<string>();
  let map: Record<string, string | string[]> = {};
  if (env.CLOUDWATCH_LOG_GROUP_MAP) {
    try {
      map = JSON.parse(env.CLOUDWATCH_LOG_GROUP_MAP) as Record<string, string | string[]>;
    } catch {
      throw new Error('CLOUDWATCH_LOG_GROUP_MAP is not valid JSON');
    }
  }
  for (const svc of services) {
    const mapped = map[svc];
    if (mapped) {
      for (const g of Array.isArray(mapped) ? mapped : [mapped]) groups.add(g);
    } else if (env.CLOUDWATCH_LOG_GROUP_PREFIX) {
      groups.add(`${env.CLOUDWATCH_LOG_GROUP_PREFIX}${svc}`);
    }
  }
  return [...groups].filter((g) => LOG_GROUP_RE.test(g)).slice(0, 50);
}

export function isLogsConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return !!(env.CLOUDWATCH_LOG_GROUP_MAP || env.CLOUDWATCH_LOG_GROUP_PREFIX);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export class CloudWatchLogReader implements LogReader {
  private readonly client: CloudWatchLike;
  private readonly env: Record<string, string | undefined>;
  private readonly lookbackMs: number;
  private readonly maxWaitMs: number;
  private readonly pollMs: number;
  private readonly now: () => number;

  constructor(opts: {
    client?: CloudWatchLike;
    env?: Record<string, string | undefined>;
    lookbackMinutes?: number;
    maxWaitMs?: number;
    pollMs?: number;
    now?: () => number;
  } = {}) {
    this.env = opts.env ?? process.env;
    this.client = opts.client ?? new CloudWatchLogsClient({ region: this.env.CLOUDWATCH_REGION ?? this.env.AWS_REGION });
    this.lookbackMs = (opts.lookbackMinutes ?? parseInt(this.env.CLOUDWATCH_LOOKBACK_MINUTES ?? '30', 10)) * 60_000;
    this.maxWaitMs = opts.maxWaitMs ?? 20_000;
    this.pollMs = opts.pollMs ?? 1000;
    this.now = opts.now ?? Date.now;
  }

  async fetch(services: string[], startedAt: string): Promise<LogFetchResult> {
    const endMs = this.now();
    const startRef = Date.parse(startedAt);
    const startMs = Math.min(Number.isFinite(startRef) ? startRef : endMs, endMs) - this.lookbackMs;
    const base: LogFetchResult = {
      fetched_at: new Date(endMs).toISOString(),
      window_start: new Date(startMs).toISOString(),
      window_end: new Date(endMs).toISOString(),
      log_groups: [],
      events: [],
      truncated: false,
      integration_health: { cloudwatch: 'not_configured' },
    };

    if (!isLogsConfigured(this.env)) {
      base.integration_health.detail = 'CLOUDWATCH_LOG_GROUP_MAP / CLOUDWATCH_LOG_GROUP_PREFIX not set';
      return base;
    }
    let groups: string[];
    try {
      groups = resolveLogGroups(services, this.env);
    } catch (err) {
      base.integration_health = { cloudwatch: 'unavailable', detail: (err as Error).message };
      return base;
    }
    base.log_groups = groups;
    if (groups.length === 0) {
      base.integration_health.detail = `no log groups mapped for services: ${services.join(', ') || '(none)'}`;
      return base;
    }

    let queryId: string | undefined;
    try {
      const started = (await this.client.send(
        new StartQueryCommand({
          logGroupNames: groups,
          startTime: Math.floor(startMs / 1000),
          endTime: Math.ceil(endMs / 1000),
          queryString: LOG_QUERY,
          limit: MAX_EVENTS,
        })
      )) as { queryId?: string };
      queryId = started.queryId;
      if (!queryId) throw new Error('StartQuery returned no queryId');

      const deadline = this.now() + this.maxWaitMs;
      for (;;) {
        const res = (await this.client.send(new GetQueryResultsCommand({ queryId }))) as {
          status?: string;
          results?: Array<Array<{ field?: string; value?: string }>>;
        };
        if (res.status === 'Complete') {
          const rows = res.results ?? [];
          base.events = rows.slice(0, MAX_EVENTS).map((fields) => {
            const get = (f: string) => fields.find((x) => x.field === f)?.value ?? '';
            const logField = get('@log');
            return {
              timestamp: toIso(get('@timestamp')),
              log_group: logField.includes(':') ? logField.slice(logField.indexOf(':') + 1) : logField,
              message: redact(get('@message').trim()).slice(0, MAX_MESSAGE_CHARS),
            };
          });
          base.truncated = rows.length >= MAX_EVENTS;
          base.integration_health = { cloudwatch: 'ok' };
          return base;
        }
        if (res.status && ['Failed', 'Cancelled', 'Timeout', 'Unknown'].includes(res.status)) {
          throw new Error(`Logs Insights query ${res.status}`);
        }
        if (this.now() >= deadline) {
          await this.client.send(new StopQueryCommand({ queryId })).catch(() => {});
          throw new Error(`Logs Insights query did not finish within ${this.maxWaitMs}ms`);
        }
        await sleep(this.pollMs);
      }
    } catch (err) {
      base.integration_health = { cloudwatch: 'unavailable', detail: (err as Error).message.slice(0, 300) };
      base.events = [];
      return base;
    }
  }
}

/** Logs Insights returns "YYYY-MM-DD HH:MM:SS.mmm" (UTC). */
function toIso(v: string): string {
  const d = Date.parse(v.includes('T') ? v : `${v.replace(' ', 'T')}Z`);
  return Number.isFinite(d) ? new Date(d).toISOString() : v;
}

export function formatLogEvents(events: LogEvent[]): string {
  return events.map((e) => `${e.timestamp} [${e.log_group}] ${e.message.replace(/\s*\n\s*/g, ' ⏎ ')}`).join('\n');
}

let _reader: LogReader | null = null;
export function getLogReader(): LogReader {
  if (!_reader) _reader = new CloudWatchLogReader();
  return _reader;
}
/** Test / eval hook (e.g. fixture logs). */
export function setLogReader(r: LogReader | null): void {
  _reader = r;
}
