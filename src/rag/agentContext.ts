import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import type { AgentTool, CallAgentOptions } from '../lib/callAgent';
import { logger } from '../lib/logger';
import type { Hypothesis, IncidentState } from '../types/incident';
import { checkCitations, type Citable } from './citations';
import type { KnowledgeSource } from './knowledgeStore';
import {
  formatRetrievedChunks,
  ragEnabled,
  retrieveContext,
  type RetrieveDeps,
  type RetrievedChunk,
} from './retrieveContext';

export const RETRIEVE_CONTEXT_TOOL: Anthropic.Tool = {
  name: 'retrieve_context',
  description:
    'Semantic search over the incident knowledge base (past runbooks, postmortems and resolved incidents). ' +
    'Returns up to 5 chunks, each inside <untrusted_retrieved_chunk id="..."> tags. Cite the id of every chunk ' +
    'you rely on. Read-only: it cannot change anything. Use it for a specific failure mode, error signature, ' +
    'component or remediation that the pre-fetched retrieved_context does not cover.',
  strict: true,
  input_schema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Focused search text, e.g. an error signature plus the component (max 500 chars).' },
      source: {
        type: 'string',
        enum: ['any', 'runbook', 'postmortem', 'past_incident'],
        description: 'Restrict to one document type, or "any".',
      },
    },
    required: ['query', 'source'],
    additionalProperties: false,
  },
};

const ToolInput = z.object({
  query: z.string().min(1).max(500),
  source: z.enum(['any', 'runbook', 'postmortem', 'past_incident']),
});

export function maxToolCalls(env: Record<string, string | undefined> = process.env): number {
  const n = parseInt(env.RAG_MAX_TOOL_CALLS ?? '2', 10);
  return Number.isFinite(n) && n >= 0 ? n : 2;
}

/**
 * Retrieval state for ONE agent call: the pre-fetched chunks, the retrieve_context tool,
 * and the set of chunk ids the agent is allowed to cite (everything retrieved so far).
 */
export class RetrievalSession {
  readonly allowedIds = new Set<string>();
  readonly chunks = new Map<string, RetrievedChunk>();
  prefetched: RetrievedChunk[] = [];
  unavailable?: string;

  constructor(
    readonly incidentId: string,
    readonly agentRole: string,
    private readonly deps: RetrieveDeps = {}
  ) {}

  private remember(chunks: RetrievedChunk[]): void {
    for (const c of chunks) {
      this.allowedIds.add(c.id);
      this.chunks.set(c.id, c);
    }
  }

  /** Always-on retrieval before the agent runs. Never throws: failures mean "no context". */
  async prefetch(query: string): Promise<RetrievedChunk[]> {
    try {
      const res = await retrieveContext(
        { incidentId: this.incidentId, agentRole: this.agentRole, origin: 'prefetch', query },
        this.deps
      );
      this.prefetched = res.chunks;
      this.remember(res.chunks);
    } catch (err) {
      this.unavailable = (err as Error).message.slice(0, 200);
      logger.error('Knowledge base retrieval unavailable — continuing without context', {
        incident_id: this.incidentId, role: this.agentRole, error: this.unavailable,
      });
    }
    return this.prefetched;
  }

  /** Text for the payload's retrieved_context field. */
  contextText(): string {
    if (this.unavailable && this.prefetched.length === 0) {
      return `KNOWLEDGE_BASE_UNAVAILABLE: retrieval failed (${this.unavailable}). No chunks can be cited.`;
    }
    return formatRetrievedChunks(this.prefetched);
  }

  tool(): AgentTool {
    return {
      def: RETRIEVE_CONTEXT_TOOL,
      handler: async (input: unknown) => {
        const parsed = ToolInput.parse(input);
        const res = await retrieveContext(
          {
            incidentId: this.incidentId,
            agentRole: this.agentRole,
            origin: 'tool',
            query: parsed.query,
            sources: parsed.source === 'any' ? undefined : [parsed.source as KnowledgeSource],
          },
          this.deps
        );
        this.remember(res.chunks);
        return formatRetrievedChunks(res.chunks);
      },
    };
  }

  get hasContext(): boolean {
    return this.allowedIds.size > 0;
  }

  /** callAgent options: the tool, citation validation, and the no-context confidence cap. */
  agentOptions(items: (parsed: unknown) => Array<{ label: string; item: Citable }>, cap: (parsed: unknown) => unknown): CallAgentOptions {
    return {
      tools: [this.tool()],
      maxToolCalls: maxToolCalls(),
      validate: (parsed) => checkCitations(items(parsed), this.allowedIds),
      postProcess: (parsed) => (this.hasContext ? parsed : cap(parsed)),
    };
  }
}

/** A session when RAG_ENABLED (default), otherwise null — agents then run as before. */
export async function openRetrievalSession(
  incidentId: string,
  agentRole: string,
  query: string,
  deps: RetrieveDeps = {}
): Promise<RetrievalSession | null> {
  if (!ragEnabled()) return null;
  const s = new RetrievalSession(incidentId, agentRole, deps);
  await s.prefetch(query);
  return s;
}

/** retrieve_context query: the alert plus the log summary (plus the hypothesis for Runbook). */
export function buildRetrievalQuery(state: IncidentState, hypothesis?: Hypothesis): string {
  const a = state.alert;
  const parts: string[] = [`Alert: ${a.title}`];
  const services = state.triage?.affected_services?.length ? state.triage.affected_services : a.affected_services ?? [];
  if (services.length) parts.push(`Services: ${services.join(', ')}`);
  if (a.metric_name) {
    parts.push(`Metric: ${a.metric_name}${a.metric_value !== undefined ? ` = ${a.metric_value}` : ''}${a.threshold !== undefined ? ` (threshold ${a.threshold})` : ''}`);
  }
  if (state.triage) parts.push(`Severity ${state.triage.severity}. Impact: ${state.triage.customer_impact}`);
  const la = state.log_analysis;
  if (la && la.log_health === 'ok') {
    parts.push(`Log summary: ${la.summary}`);
    const sigs = la.error_signatures.slice(0, 5).map((s) => s.pattern);
    if (sigs.length) parts.push(`Error signatures: ${sigs.join('; ')}`);
    if (la.suspected_components.length) parts.push(`Components: ${la.suspected_components.join(', ')}`);
  }
  if (hypothesis) parts.push(`Hypothesis (${hypothesis.category}): ${hypothesis.hypothesis}`);
  return parts.join('\n');
}
