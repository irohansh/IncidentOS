/**
 * SNS → SQS alert intake. Long-polls the queue, normalises each message with the same
 * adapters as the webhook server, and hands it to ingestAlert (dedup + incident stub +
 * Postgres job). The pipeline itself still runs in the worker.
 *
 *   accepted / duplicate / ignored  → DeleteMessage
 *   transient (DB) failure          → keep, back off visibility; SQS redrive moves it to
 *                                     the DLQ after maxReceiveCount
 *   invalid payload (poison)        → SendMessage to the DLQ with failure_reason, delete
 *
 * Authentication: publishers are restricted by the SNS topic policy (IAM), so events are
 * recorded as signature_verified=true.
 */
import 'dotenv/config';
import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
  type Message,
} from '@aws-sdk/client-sqs';
import { logger } from '../lib/logger';
import { getIncidentIdByExternalId, updateIncidentStatus } from '../lib/incidentStore';
import { AlertSchema } from '../webhook/validation';
import { adaptPagerDuty } from '../webhook/adapters/pagerduty';
import { adaptGrafana } from '../webhook/adapters/grafana';
import { adaptAlertmanager } from '../webhook/adapters/alertmanager';
import type { AdapterResult } from '../webhook/adapters/types';
import type { AlertPayload } from '../types/incident';
import { ingestAlert, IntakeUnavailableError, type IngestStatus } from './ingestAlert';

export type AlertSource = 'pagerduty' | 'grafana' | 'alertmanager' | 'custom';

export type ParsedMessage =
  | { kind: 'alert'; alert: AlertPayload; eventType: string }
  | { kind: 'resolve'; source: AlertSource; externalId: string }
  | { kind: 'ignore'; reason: string }
  | { kind: 'invalid'; reason: string };

const SOURCES: readonly AlertSource[] = ['pagerduty', 'grafana', 'alertmanager', 'custom'];

/** Accepts raw delivery or an SNS envelope ({Type:"Notification", Message, MessageAttributes}). */
export function parseSqsMessage(body: string | undefined, attributes: Record<string, string | undefined> = {}): ParsedMessage {
  if (!body) return { kind: 'invalid', reason: 'empty body' };
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return { kind: 'invalid', reason: 'body is not JSON' };
  }
  let attrs = { ...attributes };
  const env = json as { Type?: string; Message?: unknown; MessageAttributes?: Record<string, { Value?: string }> };
  if (env && env.Type === 'Notification' && typeof env.Message === 'string') {
    for (const [k, v] of Object.entries(env.MessageAttributes ?? {})) attrs[k] = attrs[k] ?? v?.Value;
    try {
      json = JSON.parse(env.Message);
    } catch {
      return { kind: 'invalid', reason: 'SNS Message is not JSON' };
    }
  }
  const src = (attrs.source ?? 'custom').toLowerCase() as AlertSource;
  if (!SOURCES.includes(src)) return { kind: 'invalid', reason: `unknown source attribute "${attrs.source}"` };

  if (src === 'custom') {
    const parsed = AlertSchema.safeParse(json);
    if (!parsed.success) return { kind: 'invalid', reason: `AlertSchema: ${parsed.error.message.slice(0, 400)}` };
    return { kind: 'alert', alert: parsed.data as AlertPayload, eventType: 'sns.custom' };
  }

  let result: AdapterResult;
  try {
    result = src === 'pagerduty' ? adaptPagerDuty(json) : src === 'grafana' ? adaptGrafana(json) : adaptAlertmanager(json);
  } catch (err) {
    return { kind: 'invalid', reason: `${src} adapter: ${(err as Error).message.slice(0, 300)}` };
  }
  if (result.kind === 'ignore') return { kind: 'ignore', reason: `${src} event ignored` };
  if (result.kind === 'resolve') return { kind: 'resolve', source: src, externalId: result.externalId };
  if (!result.alert) return { kind: 'invalid', reason: `${src} adapter produced no alert` };
  return { kind: 'alert', alert: result.alert, eventType: `sns.${src}` };
}

export interface SqsLike {
  send(cmd: ReceiveMessageCommand | DeleteMessageCommand | ChangeMessageVisibilityCommand | SendMessageCommand): Promise<unknown>;
}

export interface ConsumerDeps {
  sqs: SqsLike;
  queueUrl: string;
  dlqUrl?: string;
  ingest?: (alert: AlertPayload, opts: { signatureVerified: boolean; eventType?: string }) => Promise<IngestStatus>;
  onResolve?: (source: AlertSource, externalId: string) => Promise<void>;
}

export type MessageOutcome = 'accepted' | 'duplicate' | 'ignored' | 'resolved' | 'retry' | 'dead_lettered';

/** Visibility backoff for retries: 30s, 60s, 120s, ... capped at 15 min. */
export function backoffSeconds(receiveCount: number): number {
  return Math.min(30 * 2 ** Math.max(0, receiveCount - 1), 900);
}

async function defaultOnResolve(source: AlertSource, externalId: string): Promise<void> {
  if (source !== 'pagerduty') return;
  const id = await getIncidentIdByExternalId(`pagerduty:${externalId}`);
  if (id) await updateIncidentStatus(id, 'resolved');
}

export async function handleMessage(msg: Message, deps: ConsumerDeps): Promise<MessageOutcome> {
  const attrs: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(msg.MessageAttributes ?? {})) attrs[k] = v.StringValue;
  const parsed = parseSqsMessage(msg.Body, attrs);
  const del = () => deps.sqs.send(new DeleteMessageCommand({ QueueUrl: deps.queueUrl, ReceiptHandle: msg.ReceiptHandle }));

  if (parsed.kind === 'invalid') {
    logger.warn('Invalid alert message', { messageId: msg.MessageId, reason: parsed.reason });
    if (!deps.dlqUrl) return retry(msg, deps); // no DLQ url: let the redrive policy move it
    await deps.sqs.send(
      new SendMessageCommand({
        QueueUrl: deps.dlqUrl,
        MessageBody: msg.Body ?? '',
        MessageAttributes: {
          failure_reason: { DataType: 'String', StringValue: parsed.reason.slice(0, 1000) },
          original_message_id: { DataType: 'String', StringValue: msg.MessageId ?? 'unknown' },
        },
      })
    );
    await del();
    return 'dead_lettered';
  }

  if (parsed.kind === 'ignore') {
    await del();
    return 'ignored';
  }

  try {
    if (parsed.kind === 'resolve') {
      await (deps.onResolve ?? defaultOnResolve)(parsed.source, parsed.externalId);
      await del();
      return 'resolved';
    }
    const status = await (deps.ingest ?? ingestAlert)(parsed.alert, { signatureVerified: true, eventType: parsed.eventType });
    await del();
    logger.info('SQS alert ingested', { messageId: msg.MessageId, incident_id: parsed.alert.incident_id, status });
    return status;
  } catch (err) {
    const transient = err instanceof IntakeUnavailableError;
    logger.error('SQS message processing failed — will retry', {
      messageId: msg.MessageId, transient, error: (err as Error).message,
    });
    return retry(msg, deps);
  }
}

async function retry(msg: Message, deps: ConsumerDeps): Promise<'retry'> {
  const count = parseInt(msg.Attributes?.ApproximateReceiveCount ?? '1', 10);
  await deps.sqs
    .send(new ChangeMessageVisibilityCommand({
      QueueUrl: deps.queueUrl, ReceiptHandle: msg.ReceiptHandle, VisibilityTimeout: backoffSeconds(count),
    }))
    .catch((e: Error) => logger.warn('ChangeMessageVisibility failed', { error: e.message }));
  return 'retry';
}

/** One long-poll receive + process. Returns per-message outcomes. */
export async function pollOnce(deps: ConsumerDeps, waitSeconds = 20): Promise<MessageOutcome[]> {
  const res = (await deps.sqs.send(
    new ReceiveMessageCommand({
      QueueUrl: deps.queueUrl,
      MaxNumberOfMessages: 10,
      WaitTimeSeconds: waitSeconds,
      MessageAttributeNames: ['All'],
      MessageSystemAttributeNames: ['ApproximateReceiveCount'],
    })
  )) as { Messages?: Message[] };
  const out: MessageOutcome[] = [];
  for (const m of res.Messages ?? []) out.push(await handleMessage(m, deps));
  return out;
}

export async function runConsumer(deps: ConsumerDeps, shouldStop: () => boolean): Promise<void> {
  logger.info('SQS intake consumer started', { queue: deps.queueUrl, dlq: deps.dlqUrl ?? '(redrive only)' });
  while (!shouldStop()) {
    try {
      await pollOnce(deps);
    } catch (err) {
      logger.error('SQS receive failed', { error: (err as Error).message });
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

if (require.main === module) {
  const queueUrl = process.env.SQS_QUEUE_URL;
  if (!queueUrl) {
    logger.error('SQS_QUEUE_URL is not set');
    process.exit(1);
  }
  let stopping = false;
  const stop = (sig: string) => {
    logger.info('SQS intake consumer stopping', { signal: sig });
    stopping = true;
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
  runConsumer({ sqs: new SQSClient({}), queueUrl, dlqUrl: process.env.SQS_DLQ_URL }, () => stopping)
    .then(async () => {
      const { closePool } = await import('../lib/db');
      await closePool();
      process.exit(0);
    })
    .catch((err) => {
      logger.error('SQS intake consumer crashed', { error: (err as Error).message });
      process.exit(1);
    });
}
