import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { IncidentState, Hypothesis } from '../../types/incident';

// S13: every field an agent sends must be declared in its *_INPUT_FIELDS constant and
// described in its prompt — payloads are captured from the real wrappers via a mocked
// callAgent, so a field added to one side only fails here.

const { calls } = vi.hoisted(() => ({ calls: [] as Array<{ role: string; payload: Record<string, unknown> }> }));
vi.mock('../../lib/callAgent', () => ({
  callAgent: async (role: string, payload: Record<string, unknown>) => {
    calls.push({ role, payload });
    return {};
  },
}));

import { TRIAGE_INPUT_FIELDS, runTriage } from '../../agents/triage';
import { ROOT_CAUSE_INPUT_FIELDS, runRootCause } from '../../agents/rootCause';
import { RUNBOOK_INPUT_FIELDS, runRunbook } from '../../agents/runbook';
import { TRIAGE_PROMPT } from '../../prompts/triage';
import { ROOT_CAUSE_PROMPT } from '../../prompts/rootCause';
import { RUNBOOK_PROMPT } from '../../prompts/runbook';

const state = { alert: { incident_id: 'inc-1', title: 't' } } as unknown as IncidentState;

describe('Prompt/payload parity (S13)', () => {
  beforeEach(() => { calls.length = 0; });

  it('triage payload keys match declared input fields', async () => {
    await runTriage(state.alert, { fetched_at: 'x', custom: {} }, []);
    expect(Object.keys(calls[0].payload).sort()).toEqual([...TRIAGE_INPUT_FIELDS].sort());
    for (const f of TRIAGE_INPUT_FIELDS) expect(TRIAGE_PROMPT).toContain(f);
  });

  it('rootCause payload keys match declared input fields and the prompt', async () => {
    await runRootCause(state, []);
    expect(Object.keys(calls[0].payload).sort()).toEqual([...ROOT_CAUSE_INPUT_FIELDS].sort());
    for (const f of ROOT_CAUSE_INPUT_FIELDS) expect(ROOT_CAUSE_PROMPT).toContain(`- ${f}:`);
  });

  it('runbook payload keys match declared input fields and the prompt', async () => {
    await runRunbook(state, {} as Hypothesis);
    expect(Object.keys(calls[0].payload).sort()).toEqual([...RUNBOOK_INPUT_FIELDS].sort());
    for (const f of RUNBOOK_INPUT_FIELDS) expect(RUNBOOK_PROMPT).toContain(`- ${f}:`);
  });

  it('runbook prompt documents every required step field (incl. rationale, citations)', () => {
    for (const f of ['rationale', 'citations', 'expected_outcome', 'rollback_command']) {
      expect(RUNBOOK_PROMPT).toContain(`"${f}"`);
    }
  });
});
