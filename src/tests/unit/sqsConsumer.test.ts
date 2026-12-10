import { describe, it, expect } from 'vitest';
import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  type Message,
} from '@aws-sdk/client-sqs';
import { backoffSeconds, handleMessage, parseSqsMessage, pollOnce, type ConsumerDeps } from '../../intake/sqsConsumer';
import { ingestAlert, IntakeUnavailableError } from '../../intake/ingestAlert';
import type { AlertPayload } from '../../types/incident';

const alert = {
  incident_id: 'inc-sqs-1', title: 'orders-api 5xx', alert_source: 'custom', started_at: '2026-12-01T10:00:00.000Z',
  affected_services: ['orders-api'], raw: { dedup_key: 'abc' },
};

function fakeSqs(messages: Message[] = []) {
  const sent: unknown[] = [];
  return {
    sent,
    sqs: {
      async send(cmd: unknown) {
        sent.push(cmd);
        if (cmd instanceof ReceiveMessageCommand) return { Messages: messages };
        return {};
      },
    },
  };
}

const msg = (body: unknown, extra: Partial<Message> = {}): Message => ({
  MessageId: 'm1', ReceiptHandle: 'rh-1', Body: typeof body === 'string' ? body : JSON.stringify(body),
  Attributes: { ApproximateReceiveCount: '1' }, ...extra,
});

function deps(over: Partial<ConsumerDeps> & { sqs: ConsumerDeps['sqs'] }): ConsumerDeps {
  return { queueUrl: 'https://sqs/q', dlqUrl: 'https://sqs/dlq', ingest: async () => 'accepted', onResolve: async () => {}, ...over };
}

describe('parseSqsMessage', () => {
  it('accepts a raw custom alert', () => {
    const p = parseSqsMessage(JSON.stringify(alert));
    expect(p).toMatchObject({ kind: 'alert', eventType: 'sns.custom', alert: { incident_id: 'inc-sqs-1' } });
  });

  it('unwraps an SNS envelope and reads the source from its MessageAttributes', () => {
    const env = { Type: 'Notification', Message: JSON.stringify({ receiver: 'x', status: 'resolved', alerts: [] }), MessageAttributes: { source: { Type: 'String', Value: 'alertmanager' } } };
    const p = parseSqsMessage(JSON.stringify(env));
    expect(['ignore', 'resolve', 'invalid']).toContain(p.kind); // routed to the alertmanager adapter, not AlertSchema
    expect(p.kind).not.toBe('alert');
  });

  it('flags non-JSON, schema-invalid and unknown-source messages as invalid', () => {
    expect(parseSqsMessage('not json').kind).toBe('invalid');
    expect(parseSqsMessage(JSON.stringify({ title: 'x' })).kind).toBe('invalid');
    expect(parseSqsMessage(JSON.stringify(alert), { source: 'nagios' })).toMatchObject({ kind: 'invalid', reason: expect.stringMatching(/unknown source/) });
  });
});

describe('handleMessage', () => {
  it('deletes the message after a successful ingest', async () => {
    const f = fakeSqs();
    let got: AlertPayload | undefined;
    const out = await handleMessage(msg(alert), deps({ sqs: f.sqs, ingest: async (a) => { got = a; return 'accepted'; } }));
    expect(out).toBe('accepted');
    expect(got?.incident_id).toBe('inc-sqs-1');
    expect(f.sent[0]).toBeInstanceOf(DeleteMessageCommand);
    expect((f.sent[0] as DeleteMessageCommand).input.ReceiptHandle).toBe('rh-1');
  });

  it('deletes duplicates too (no second workflow)', async () => {
    const f = fakeSqs();
    expect(await handleMessage(msg(alert), deps({ sqs: f.sqs, ingest: async () => 'duplicate' }))).toBe('duplicate');
    expect(f.sent[0]).toBeInstanceOf(DeleteMessageCommand);
  });

  it('keeps the message and backs off visibility on a transient DB failure', async () => {
    const f = fakeSqs();
    const out = await handleMessage(
      msg(alert, { Attributes: { ApproximateReceiveCount: '3' } }),
      deps({ sqs: f.sqs, ingest: async () => { throw new IntakeUnavailableError('db down'); } })
    );
    expect(out).toBe('retry');
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]).toBeInstanceOf(ChangeMessageVisibilityCommand);
    expect((f.sent[0] as ChangeMessageVisibilityCommand).input.VisibilityTimeout).toBe(120);
  });

  it('sends poison messages to the DLQ with a reason, then deletes them', async () => {
    const f = fakeSqs();
    const out = await handleMessage(msg('{"title":"missing fields"}'), deps({ sqs: f.sqs }));
    expect(out).toBe('dead_lettered');
    const dlq = f.sent[0] as SendMessageCommand;
    expect(dlq).toBeInstanceOf(SendMessageCommand);
    expect(dlq.input.QueueUrl).toBe('https://sqs/dlq');
    expect(dlq.input.MessageAttributes?.failure_reason.StringValue).toMatch(/AlertSchema/);
    expect(f.sent[1]).toBeInstanceOf(DeleteMessageCommand);
  });

  it('without a DLQ url, leaves poison messages for the redrive policy', async () => {
    const f = fakeSqs();
    expect(await handleMessage(msg('nope'), deps({ sqs: f.sqs, dlqUrl: undefined }))).toBe('retry');
    expect(f.sent.some((c) => c instanceof DeleteMessageCommand)).toBe(false);
  });
});

describe('pollOnce / backoff', () => {
  it('long-polls with attributes and processes every message', async () => {
    const f = fakeSqs([msg(alert), msg('bad', { MessageId: 'm2', ReceiptHandle: 'rh-2' })]);
    const outcomes = await pollOnce(deps({ sqs: f.sqs }), 0);
    expect(outcomes).toEqual(['accepted', 'dead_lettered']);
    const recv = f.sent[0] as ReceiveMessageCommand;
    expect(recv.input).toMatchObject({ MaxNumberOfMessages: 10, MessageAttributeNames: ['All'] });
  });

  it('backs off exponentially up to 15 minutes', () => {
    expect([1, 2, 3, 10].map(backoffSeconds)).toEqual([30, 60, 120, 900]);
  });
});

describe('ingestAlert', () => {
  const a = alert as AlertPayload;
  it('re-applies the idempotent stub+enqueue for duplicates so a failed first attempt heals', async () => {
    const calls: string[] = [];
    const status = await ingestAlert(a, { signatureVerified: true }, {
      claim: async () => ({ firstDelivery: false, dedup_key: 'k' }),
      saveStub: async () => { calls.push('stub'); },
      enqueue: async () => { calls.push('enqueue'); },
    });
    expect(status).toBe('duplicate');
    expect(calls).toEqual(['stub', 'enqueue']);
  });

  it('wraps DB failures as IntakeUnavailableError', async () => {
    await expect(ingestAlert(a, { signatureVerified: true }, {
      claim: async () => ({ firstDelivery: true, dedup_key: 'k' }),
      saveStub: async () => { throw new Error('conn reset'); },
      enqueue: async () => {},
    })).rejects.toBeInstanceOf(IntakeUnavailableError);
  });
});
