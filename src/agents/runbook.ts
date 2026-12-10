import { callAgent } from '../lib/callAgent';
import type { LibraryRunbook } from '../lib/runbookLibrary';
import type { RetrievalSession } from '../rag/agentContext';
import { capConfidence } from '../rag/citations';
import type { IncidentState, Hypothesis, RunbookOutput } from '../types/incident';

export const RUNBOOK_INPUT_FIELDS = [
  'incident',
  'top_hypothesis',
  'available_runbooks',
  'runbook_hints',
  'executor_capabilities',
  'retrieved_context',
] as const;

export function runbookCitables(parsed: unknown) {
  const o = parsed as RunbookOutput;
  return o.steps.map((s) => ({ label: `steps[${s.step_number}]`, item: s }));
}

export function capRunbook(parsed: unknown): RunbookOutput {
  const o = parsed as RunbookOutput;
  return { ...o, confidence: capConfidence(o.confidence) };
}

export async function runRunbook(
  incident: IncidentState,
  topHypothesis: Hypothesis,
  availableRunbooks: LibraryRunbook[] = [],
  runbookHints: string[] = [],
  rag: RetrievalSession | null = null
): Promise<RunbookOutput> {
  return callAgent<RunbookOutput>(
    'runbook',
    {
      incident,
      top_hypothesis: topHypothesis,
      available_runbooks: availableRunbooks.map((rb) => ({
        id: rb.id,
        title: rb.title,
        triggers: rb.triggers,
        step_count: rb.steps.length,
        steps: rb.steps,
      })),
      runbook_hints: runbookHints,
      executor_capabilities: ['kubectl', 'postgres', 'docker', 'bash'],
      retrieved_context: rag ? rag.contextText() : 'RAG_DISABLED: no knowledge-base retrieval for this run; omit citations.',
    },
    incident.alert.incident_id,
    rag ? rag.agentOptions(runbookCitables, capRunbook) : {}
  );
}
