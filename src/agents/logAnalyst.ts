import { callAgent } from '../lib/callAgent';
import { formatLogEvents, type LogFetchResult } from '../lib/cloudwatchLogs';
import { wrapUntrusted } from '../lib/untrusted';
import type { IncidentState, LogAnalysisOutput } from '../types/incident';

// Typed constant used by the parity test (S13) to verify agent payload matches prompt.
export const LOG_ANALYST_INPUT_FIELDS = ['incident', 'logs'] as const;

const MAX_LOG_CHARS = 24_000;

/**
 * Summarise CloudWatch error logs. When there is no telemetry (not configured /
 * unavailable) or no error events, the result is produced deterministically without an
 * LLM call so the downstream agents see an honest "no data", never a fabricated summary.
 */
export async function runLogAnalyst(incident: IncidentState, logs: LogFetchResult): Promise<LogAnalysisOutput> {
  const id = incident.alert.incident_id;
  const health = logs.integration_health.cloudwatch;
  if (health !== 'ok') {
    return {
      incident_id: id,
      log_health: health,
      summary: `No log telemetry (${health}${logs.integration_health.detail ? `: ${logs.integration_health.detail}` : ''}). Absence of log data is not evidence of health.`,
      error_signatures: [],
      suspected_components: [],
      confidence: 0,
    };
  }
  if (logs.events.length === 0) {
    return {
      incident_id: id,
      log_health: 'no_errors_found',
      summary: `No error-level events in ${logs.log_groups.join(', ')} between ${logs.window_start} and ${logs.window_end}.`,
      error_signatures: [],
      suspected_components: [],
      confidence: 20,
    };
  }

  const out = await callAgent<LogAnalysisOutput>(
    'logAnalyst',
    {
      incident: { alert: incident.alert, triage: incident.triage },
      logs: {
        integration_health: logs.integration_health,
        window_start: logs.window_start,
        window_end: logs.window_end,
        log_groups: logs.log_groups,
        event_count: logs.events.length,
        truncated: logs.truncated,
        events: wrapUntrusted('log_events', formatLogEvents(logs.events), MAX_LOG_CHARS),
      },
    },
    id
  );
  // Health is a fact about the integration, not something the model decides.
  return { ...out, incident_id: id, log_health: out.log_health === 'no_errors_found' ? 'no_errors_found' : 'ok' };
}
