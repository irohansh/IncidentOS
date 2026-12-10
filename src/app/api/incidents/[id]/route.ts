import { NextRequest, NextResponse } from 'next/server';
import {
  getIncident,
  getRunbookSteps,
  getAgentLogs,
  getTriageSummary,
  getTopHypothesis,
  getPostmortem,
  getAllApprovals,
  getLogAnalysis,
  getRetrievals,
  getChunksByIds,
} from '../../../../dashboard/lib/db';

export const dynamic = 'force-dynamic';

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  // Authentication enforced by proxy.ts.
  try {
    const { id } = await params;
    const [incident, steps, triage, hypothesis, postmortem, logs, approvals, logAnalysis, retrievals] = await Promise.all([
      getIncident(id),
      getRunbookSteps(id),
      getTriageSummary(id),
      getTopHypothesis(id),
      getPostmortem(id),
      getAgentLogs(id),
      getAllApprovals(id),
      getLogAnalysis(id),
      getRetrievals(id),
    ]);

    const citedIds = new Set<string>([
      ...((hypothesis?.citations as string[] | null) ?? []),
      ...steps.flatMap((s) => s.citations ?? []),
      ...retrievals.flatMap((r) => r.chunk_ids),
    ]);
    const chunks = await getChunksByIds([...citedIds]);

    return NextResponse.json({
      incident, steps, approvals, triage, hypothesis, postmortem, logs,
      log_analysis: logAnalysis, retrievals, chunks,
    });
  } catch {
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}
