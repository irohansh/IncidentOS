import { describe, it, expect } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { runToolLoop, finalText, type AgentTool, type MessagesClient } from '../../lib/callAgent';

type Resp = Pick<Anthropic.Message, 'content' | 'stop_reason'>;

function scripted(responses: Resp[]) {
  const requests: Anthropic.MessageCreateParamsNonStreaming[] = [];
  let i = 0;
  const client: MessagesClient = {
    messages: {
      async create(params) {
        requests.push(JSON.parse(JSON.stringify(params)));
        const r = responses[Math.min(i++, responses.length - 1)];
        return { ...r, usage: { input_tokens: 10, output_tokens: 5 } } as unknown as Anthropic.Message;
      },
    },
  };
  return { client, requests };
}

const text = (t: string) => ({ type: 'text', text: t, citations: null }) as Anthropic.TextBlock;
const use = (id: string, query: string) =>
  ({ type: 'tool_use', id, name: 'retrieve_context', input: { query } }) as unknown as Anthropic.ToolUseBlock;

function retrieveTool(log: string[]): AgentTool {
  return {
    def: { name: 'retrieve_context', description: 'd', input_schema: { type: 'object', properties: { query: { type: 'string' } } } },
    handler: async (input) => {
      const q = (input as { query: string }).query;
      log.push(q);
      if (q === 'boom') throw new Error('kaboom');
      return `chunks for ${q}`;
    },
  };
}

const base = { model: 'm', max_tokens: 100, system: 's', messages: [{ role: 'user' as const, content: 'payload' }] };

describe('runToolLoop', () => {
  it('returns directly with no tools and sends no tools param', async () => {
    const s = scripted([{ content: [text('{"a":1}')], stop_reason: 'end_turn' }]);
    const r = await runToolLoop(s.client, base, [], 2);
    expect(r).toMatchObject({ text: '{"a":1}', toolCalls: 0, inputTokens: 10, outputTokens: 5 });
    expect(s.requests[0].tools).toBeUndefined();
  });

  it('executes a tool call and feeds the result back, summing tokens', async () => {
    const log: string[] = [];
    const s = scripted([
      { content: [text('let me look'), use('t1', 'pool exhausted')], stop_reason: 'tool_use' },
      { content: [text('{"done":true}')], stop_reason: 'end_turn' },
    ]);
    const r = await runToolLoop(s.client, base, [retrieveTool(log)], 2);
    expect(log).toEqual(['pool exhausted']);
    expect(r).toMatchObject({ text: '{"done":true}', toolCalls: 1, inputTokens: 20, outputTokens: 10 });
    const second = s.requests[1].messages;
    expect(second).toHaveLength(3);
    expect(second[2]).toMatchObject({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'chunks for pool exhausted' }] });
  });

  it('returns all parallel tool results in a single user message', async () => {
    const log: string[] = [];
    const s = scripted([
      { content: [use('a', 'q1'), use('b', 'q2')], stop_reason: 'tool_use' },
      { content: [text('{}')], stop_reason: 'end_turn' },
    ]);
    await runToolLoop(s.client, base, [retrieveTool(log)], 2);
    const results = s.requests[1].messages[2].content as Anthropic.ToolResultBlockParam[];
    expect(results.map((r) => r.tool_use_id)).toEqual(['a', 'b']);
  });

  it('enforces the call limit with is_error results and then forces tool_choice none', async () => {
    const log: string[] = [];
    const s = scripted([
      { content: [use('a', 'q1'), use('b', 'q2'), use('c', 'q3')], stop_reason: 'tool_use' },
      { content: [text('{"final":1}')], stop_reason: 'end_turn' },
    ]);
    const r = await runToolLoop(s.client, base, [retrieveTool(log)], 2);
    expect(log).toEqual(['q1', 'q2']);
    const results = s.requests[1].messages[2].content as Anthropic.ToolResultBlockParam[];
    expect(results[2]).toMatchObject({ tool_use_id: 'c', is_error: true });
    expect(s.requests[0].tool_choice).toBeUndefined();
    expect(s.requests[1].tool_choice).toEqual({ type: 'none' });
    expect(r.toolCalls).toBe(2);
  });

  it('reports handler failures as is_error tool results instead of throwing', async () => {
    const s = scripted([
      { content: [use('a', 'boom')], stop_reason: 'tool_use' },
      { content: [text('{}')], stop_reason: 'end_turn' },
    ]);
    await runToolLoop(s.client, base, [retrieveTool([])], 2);
    const results = s.requests[1].messages[2].content as Anthropic.ToolResultBlockParam[];
    expect(results[0]).toMatchObject({ is_error: true, content: 'Tool error: kaboom' });
  });

  it('extracts the last text block', () => {
    expect(finalText([text('first'), use('x', 'q') as unknown as Anthropic.ContentBlock, text('second')])).toBe('second');
    expect(finalText([])).toBe('');
  });
});
