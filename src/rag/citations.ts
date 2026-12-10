/**
 * Citation enforcement for agent outputs grounded in retrieved knowledge.
 *
 * - If ANY chunk was retrieved during the agent call (prefetch or tool), every item must
 *   cite at least one chunk id, and every cited id must be one that was actually
 *   retrieved (no hallucinated ids).
 * - If nothing was retrieved (empty KB / nothing above threshold / KB unavailable), items
 *   must carry citations: [] and a non-empty no_context_reason; confidence is then capped.
 */

export const NO_CONTEXT_CONFIDENCE_CAP = 40;

export interface Citable {
  citations?: string[];
  no_context_reason?: string;
}

export function checkCitations(items: Array<{ label: string; item: Citable }>, allowedIds: ReadonlySet<string>): string[] {
  const errors: string[] = [];
  const hasContext = allowedIds.size > 0;
  for (const { label, item } of items) {
    const cites = item.citations ?? [];
    if (hasContext) {
      if (cites.length === 0) {
        errors.push(`${label}: missing citations — cite at least one retrieved chunk id (${[...allowedIds].slice(0, 8).join(', ')})`);
      }
      const unknown = cites.filter((c) => !allowedIds.has(c));
      if (unknown.length) {
        errors.push(`${label}: cites ids that were not retrieved in this run: ${unknown.join(', ')}`);
      }
    } else {
      if (cites.length > 0) {
        errors.push(`${label}: no chunks were retrieved, so citations must be [] (got ${cites.join(', ')})`);
      }
      if (!item.no_context_reason || !item.no_context_reason.trim()) {
        errors.push(`${label}: no chunks were retrieved — set no_context_reason explaining that no knowledge-base context was available`);
      }
    }
  }
  return errors;
}

export function capConfidence(value: number, cap = NO_CONTEXT_CONFIDENCE_CAP): number {
  return Math.min(value, cap);
}
