import { claimWebhookEvent } from '../lib/webhookEvents';
import { enqueueJob, saveIncidentStub } from '../lib/incidentStore';
import type { AlertPayload } from '../types/incident';

export type IngestStatus = 'accepted' | 'duplicate';

export interface IngestDeps {
  claim: typeof claimWebhookEvent;
  saveStub: typeof saveIncidentStub;
  enqueue: typeof enqueueJob;
}

const defaultDeps: IngestDeps = { claim: claimWebhookEvent, saveStub: saveIncidentStub, enqueue: enqueueJob };

/** Thrown when the database is unavailable; the caller must let the sender retry. */
export class IntakeUnavailableError extends Error {}

/**
 * Shared intake for webhooks and the SQS consumer: dedup-claim the event, then make sure
 * the incident stub and its job exist. Both writes are idempotent (ON CONFLICT DO
 * NOTHING; one job per incident), so they are re-applied for duplicates too — a delivery
 * whose claim committed but whose enqueue failed is healed by the sender's retry instead
 * of being dropped as a "duplicate". No second workflow can start.
 */
export async function ingestAlert(
  alert: AlertPayload,
  opts: { signatureVerified: boolean; eventType?: string },
  deps: IngestDeps = defaultDeps
): Promise<IngestStatus> {
  let firstDelivery: boolean;
  try {
    firstDelivery = (await deps.claim(alert, opts)).firstDelivery;
  } catch (err) {
    throw new IntakeUnavailableError(`event claim failed: ${(err as Error).message}`);
  }
  try {
    await deps.saveStub(alert);
    await deps.enqueue(alert.incident_id);
  } catch (err) {
    throw new IntakeUnavailableError(`save/enqueue failed: ${(err as Error).message}`);
  }
  return firstDelivery ? 'accepted' : 'duplicate';
}
