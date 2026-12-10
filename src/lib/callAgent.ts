import Anthropic from '@anthropic-ai/sdk';
import { TRIAGE_PROMPT } from '../prompts/triage';
import { LOG_ANALYST_PROMPT } from '../prompts/logAnalyst';
import { ROOT_CAUSE_PROMPT } from '../prompts/rootCause';
import { COMMS_PROMPT } from '../prompts/comms';
import { RUNBOOK_PROMPT } from '../prompts/runbook';
import { EXECUTOR_PROMPT } from '../prompts/executor';
import { VALIDATOR_PROMPT } from '../prompts/validator';
import { POSTMORTEM_PROMPT } from '../prompts/postmortem';
import { AGENT_SCHEMAS } from '../types/schemas';
import type { AgentLog } from '../types/incident';
import { logger } from './logger';
import { UNTRUSTED_PREAMBLE } from './untrusted';

// P3.2: Set maxRetries explicitly; SDK will retry 429/529/5xx/network errors
// with exponential backoff.  Default is 2; operator can raise via env.
const SDK_MAX_RETRIES = parseInt(process.env.AGENT_API_MAX_RETRIES ?? '2', 10);

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
  maxRetries: SDK_MAX_RETRIES,
});

const AGENT_TIMEOUT_MS = parseInt(process.env.AGENT_TIMEOUT_MS ?? '300000', 10);

export type AgentRole =
  | 'triage'
  | 'logAnalyst'
  | 'rootCause'
  | 'comms'
  | 'runbook'
  | 'executor'
  | 'validator'
  | 'postmortem';

const PROMPTS: Record<AgentRole, string> = {
  triage:     TRIAGE_PROMPT,
  logAnalyst: LOG_ANALYST_PROMPT,
  rootCause:  ROOT_CAUSE_PROMPT,
  comms:      COMMS_PROMPT,
  runbook:    RUNBOOK_PROMPT,
  executor:   EXECUTOR_PROMPT,
  validator:  VALIDATOR_PROMPT,
  postmortem: POSTMORTEM_PROMPT,
};

const MODEL_MAP: Record<AgentRole, string> = {
  triage:     process.env.MODEL_TRIAGE     ?? 'claude-haiku-4-5',
  logAnalyst: process.env.MODEL_LOG_ANALYST ?? 'claude-haiku-4-5',
  rootCause:  process.env.MODEL_ROOT_CAUSE ?? 'claude-sonnet-4-6',
  comms:      process.env.MODEL_COMMS      ?? 'claude-haiku-4-5',
  runbook:    process.env.MODEL_RUNBOOK    ?? 'claude-sonnet-4-6',
  executor:   process.env.MODEL_EXECUTOR   ?? 'claude-haiku-4-5',
  validator:  process.env.MODEL_VALIDATOR  ?? 'claude-haiku-4-5',
  postmortem: process.env.MODEL_POSTMORTEM ?? 'claude-sonnet-4-6',
};

function extractJson(text: string): string | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1) return null;
  return text.slice(start, end + 1);
}

function fixRequiresApproval<T>(role: AgentRole, parsed: T): T {
  if (role !== 'runbook') return parsed;
  const obj = parsed as Record<string, unknown>;
  const steps = obj.steps as Array<Record<string, unknown>> | undefined;
  if (!Array.isArray(steps)) return parsed;
  obj.steps = steps.map((step) => {
    const risk = step.risk_level as string;
    if (['medium', 'high', 'critical'].includes(risk) && !step.requires_approval) {
      return { ...step, requires_approval: true };
    }
    return step;
  });
  return parsed;
}

/** A client-side tool an agent may call (e.g. retrieve_context). Handlers must be read-only. */
export interface AgentTool {
  def: Anthropic.Tool;
  handler: (input: unknown) => Promise<string>;
}

export interface CallAgentOptions {
  tools?: AgentTool[];
  /** Max tool invocations across the whole call (default 2). */
  maxToolCalls?: number;
  /** Extra checks after schema validation (e.g. citations). Errors trigger the corrective retry. */
  validate?: (parsed: unknown) => string[];
  /** Deterministic fix-ups after validation passes (e.g. confidence caps). */
  postProcess?: (parsed: unknown) => unknown;
}

/** Minimal surface of the SDK client used by the loop — injectable for tests. */
export interface MessagesClient {
  messages: {
    create(
      params: Anthropic.MessageCreateParamsNonStreaming,
      options?: { signal?: AbortSignal }
    ): Promise<Anthropic.Message>;
  };
}

export interface ToolLoopResult {
  text: string;
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  stopReason: string | null;
}

/** Text of the LAST text block (with tools, earlier blocks may be preamble before a tool call). */
export function finalText(content: Anthropic.ContentBlock[]): string {
  for (let i = content.length - 1; i >= 0; i--) {
    const b = content[i];
    if (b.type === 'text') return b.text;
  }
  return '';
}

/**
 * Manual tool-use loop on messages.create. All tool_use blocks in a turn are executed
 * and returned together in one user message. After maxToolCalls, further calls get an
 * is_error result and the next request sets tool_choice "none" so the model must answer.
 */
export async function runToolLoop(
  client: MessagesClient,
  params: Omit<Anthropic.MessageCreateParamsNonStreaming, 'tools' | 'tool_choice'>,
  tools: AgentTool[],
  maxToolCalls: number,
  signal?: AbortSignal
): Promise<ToolLoopResult> {
  const handlers = new Map(tools.map((t) => [t.def.name, t.handler]));
  const messages: Anthropic.MessageParam[] = [...params.messages];
  let inputTokens = 0;
  let outputTokens = 0;
  let toolCalls = 0;
  const maxTurns = maxToolCalls + 3;

  for (let turn = 0; turn < maxTurns; turn++) {
    const exhausted = toolCalls >= maxToolCalls;
    const req: Anthropic.MessageCreateParamsNonStreaming = { ...params, messages };
    if (tools.length) {
      req.tools = tools.map((t) => t.def);
      if (exhausted) req.tool_choice = { type: 'none' };
    }
    const res = await client.messages.create(req, { signal });
    inputTokens += res.usage.input_tokens;
    outputTokens += res.usage.output_tokens;

    const toolUses = res.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
    if (res.stop_reason !== 'tool_use' || toolUses.length === 0) {
      return { text: finalText(res.content), inputTokens, outputTokens, toolCalls, stopReason: res.stop_reason };
    }

    messages.push({ role: 'assistant', content: res.content });
    const results: Anthropic.ToolResultBlockParam[] = await Promise.all(
      toolUses.map(async (tu): Promise<Anthropic.ToolResultBlockParam> => {
        if (toolCalls >= maxToolCalls) {
          return { type: 'tool_result', tool_use_id: tu.id, is_error: true,
            content: 'Tool call limit reached. Answer now using the context you already have.' };
        }
        toolCalls++;
        const handler = handlers.get(tu.name);
        if (!handler) return { type: 'tool_result', tool_use_id: tu.id, is_error: true, content: `Unknown tool ${tu.name}` };
        try {
          return { type: 'tool_result', tool_use_id: tu.id, content: await handler(tu.input) };
        } catch (err) {
          return { type: 'tool_result', tool_use_id: tu.id, is_error: true, content: `Tool error: ${(err as Error).message}` };
        }
      })
    );
    messages.push({ role: 'user', content: results });
  }
  throw new Error(`Tool loop did not finish within ${maxTurns} turns`);
}

async function persistAgentLog(log: AgentLog): Promise<void> {
  try {
    const { saveAgentLog } = await import('./incidentStore');
    await saveAgentLog(log);
  } catch (e) {
    logger.error('Failed to persist agent log', { role: log.agent_role, error: (e as Error).message });
  }
}

export async function callAgent<T>(
  role: AgentRole,
  payload: object,
  incidentId: string,
  opts: CallAgentOptions = {}
): Promise<T> {
  const model = MODEL_MAP[role];
  const fullSystemPrompt = `${UNTRUSTED_PREAMBLE}\n\n${PROMPTS[role]}`;
  const start = Date.now();

  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), AGENT_TIMEOUT_MS);

  let loop: ToolLoopResult;
  try {
    loop = await runToolLoop(
      anthropic,
      {
        model,
        max_tokens: 8192,
        system: fullSystemPrompt,
        messages: [{ role: 'user', content: JSON.stringify(payload) }],
      },
      opts.tools ?? [],
      opts.maxToolCalls ?? 2,
      controller.signal
    );
  } catch (err) {
    throw new Error(`[${role}] API call failed: ${(err as Error).message}`);
  } finally {
    clearTimeout(timeoutHandle);
  }

  const log: AgentLog = {
    incident_id: incidentId,
    agent_role: role,
    model,
    input_tokens: loop.inputTokens,
    output_tokens: loop.outputTokens,
    duration_ms: Date.now() - start,
    timestamp: new Date().toISOString(),
  };
  logger.info('Agent call complete', {
    incident_id: incidentId, role, model,
    input_tokens: loop.inputTokens, output_tokens: loop.outputTokens, duration_ms: log.duration_ms,
    tool_calls: loop.toolCalls,
  });
  await persistAgentLog(log);

  // P3.1: Parse + validate with Zod (+ caller checks); one repair retry on failure.
  return parseAndValidate<T>(role, loop.text, payload, fullSystemPrompt, model, incidentId, opts);
}

async function parseAndValidate<T>(
  role: AgentRole,
  raw: string,
  originalPayload: object,
  systemPrompt: string,
  model: string,
  incidentId: string,
  opts: CallAgentOptions,
  isRetry = false
): Promise<T> {
  const retry = (desc: string) =>
    repairAndRetry<T>(role, raw, originalPayload, systemPrompt, model, incidentId, desc, opts);

  const jsonStr = extractJson(raw);
  if (!jsonStr) {
    if (isRetry) throw new Error(`[${role}] Retry produced no JSON`);
    return retry('Response contained no JSON object');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonStr);
  } catch {
    if (isRetry) throw new Error(`[${role}] Retry produced invalid JSON`);
    return retry('Response contained invalid JSON');
  }

  const schema = AGENT_SCHEMAS[role];
  const result = schema.safeParse(parsed);
  if (!result.success) {
    const zodError = result.error.toString().slice(0, 800);
    logger.warn('Agent output failed schema validation', { role, incidentId, zodError });
    if (isRetry) throw new Error(`[${role}] Schema validation failed after repair: ${zodError}`);
    return retry(`Schema errors:\n${zodError}`);
  }

  const extraErrors = opts.validate ? opts.validate(result.data) : [];
  if (extraErrors.length) {
    const desc = extraErrors.slice(0, 20).join('\n').slice(0, 1500);
    logger.warn('Agent output failed validation', { role, incidentId, errors: desc });
    if (isRetry) throw new Error(`[${role}] Validation failed after repair: ${desc}`);
    return retry(`Validation errors:\n${desc}`);
  }

  const fixed = fixRequiresApproval<T>(role, result.data as T);
  return (opts.postProcess ? opts.postProcess(fixed) : fixed) as T;
}

async function repairAndRetry<T>(
  role: AgentRole,
  previousRaw: string,
  originalPayload: object,
  systemPrompt: string,
  model: string,
  incidentId: string,
  errorDescription: string,
  opts: CallAgentOptions
): Promise<T> {
  logger.info('Attempting schema repair retry', { role, incidentId, errorDescription });
  const start = Date.now();

  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), AGENT_TIMEOUT_MS);

  let retryRaw = '';
  try {
    const retry = await anthropic.messages.create(
      {
        model,
        max_tokens: 8192,
        system: systemPrompt,
        messages: [
          { role: 'user', content: JSON.stringify(originalPayload) },
          { role: 'assistant', content: previousRaw },
          {
            role: 'user',
            content: `Your previous response had the following issues:\n\n${errorDescription}\n\nReturn only valid JSON that fixes these issues. No prose, no markdown.`,
          },
        ],
      },
      { signal: controller.signal }
    );
    clearTimeout(timeoutHandle);
    retryRaw = finalText(retry.content);
    await persistAgentLog({
      incident_id: incidentId, agent_role: role, model,
      input_tokens: retry.usage.input_tokens, output_tokens: retry.usage.output_tokens,
      duration_ms: Date.now() - start, error: 'repair_retry', timestamp: new Date().toISOString(),
    });
  } catch (err) {
    clearTimeout(timeoutHandle);
    throw new Error(`[${role}] Repair retry API call failed: ${(err as Error).message}`);
  }

  return parseAndValidate<T>(role, retryRaw, originalPayload, systemPrompt, model, incidentId, opts, true);
}
