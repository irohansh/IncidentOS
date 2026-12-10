import * as yaml from 'js-yaml';
import { RunbookSchema, type LibraryRunbook } from '../lib/runbookLibrary';

/**
 * Markdown-aware chunker. Token counts are ESTIMATED as chars/4 (no tokenizer
 * dependency); for English prose and Titan/Claude tokenizers this is within ~20%.
 *
 * Splitting order: headings → paragraphs → sentences → hard character split. Units are
 * packed greedily up to the target; each chunk after the first starts with the tail of
 * the previous chunk (overlap) so facts straddling a boundary stay retrievable.
 */

export interface Chunk {
  index: number;
  /** Text that is embedded and shown to agents: context prefix + body. */
  content: string;
  /** Body only (no prefix), used for size accounting and tests. */
  body: string;
  tokenEstimate: number;
  headingPath: string[];
}

export interface ChunkOptions {
  title?: string;
  targetTokens?: number;
  overlapTokens?: number;
}

const CHARS_PER_TOKEN = 4;

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

interface Unit {
  text: string;
  headingPath: string[];
  startsSection: boolean;
}

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;

function toUnits(text: string, maxUnitChars: number): Unit[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const units: Unit[] = [];
  const stack: Array<{ level: number; title: string }> = [];
  let para: string[] = [];
  let startsSection = false;
  let inFence = false;

  const path = () => stack.map((h) => h.title);
  const flushPara = () => {
    const p = para.join('\n').trim();
    para = [];
    if (!p) return;
    for (const piece of splitOversized(p, maxUnitChars)) {
      units.push({ text: piece, headingPath: path(), startsSection });
      startsSection = false;
    }
  };

  for (const line of lines) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    const m = !inFence ? HEADING_RE.exec(line) : null;
    if (m) {
      flushPara();
      const level = m[1].length;
      while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
      stack.push({ level, title: m[2].trim() });
      para.push(line.trim());
      startsSection = true;
      continue;
    }
    if (!inFence && line.trim() === '') {
      // A heading line followed by a blank line stays attached to its first paragraph.
      if (para.length === 1 && HEADING_RE.test(para[0])) continue;
      flushPara();
      continue;
    }
    para.push(line);
  }
  flushPara();
  return units;
}

/** Split a paragraph that exceeds maxChars by sentences, then by hard character cuts. */
function splitOversized(p: string, maxChars: number): string[] {
  if (p.length <= maxChars) return [p];
  const sentences = p.match(/[^.!?\n]+(?:[.!?]+|\n|$)\s*/g) ?? [p];
  const out: string[] = [];
  let cur = '';
  for (const s of sentences) {
    if (s.length > maxChars) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      for (let i = 0; i < s.length; i += maxChars) {
        const piece = s.slice(i, i + maxChars).trim();
        if (piece) out.push(piece);
      }
      continue;
    }
    if (cur.length + s.length > maxChars) {
      if (cur.trim()) out.push(cur.trim());
      cur = s;
    } else {
      cur += s;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Last ~n chars of text, snapped forward to a word boundary. */
function tail(text: string, n: number): string {
  if (n <= 0) return '';
  if (text.length <= n) return text;
  const cut = text.slice(text.length - n);
  const sp = cut.search(/\s/);
  return (sp >= 0 && sp < cut.length - 1 ? cut.slice(sp + 1) : cut).trim();
}

export function chunkDocument(text: string, opts: ChunkOptions = {}): Chunk[] {
  const targetTokens = opts.targetTokens ?? 500;
  const overlapTokens = Math.min(opts.overlapTokens ?? 75, Math.floor(targetTokens / 2));
  const targetChars = targetTokens * CHARS_PER_TOKEN;
  const overlapChars = overlapTokens * CHARS_PER_TOKEN;
  // A unit must fit alongside the carried-over overlap.
  const units = toUnits(text, Math.max(1, targetChars - overlapChars - 2));

  const bodies: Array<{ body: string; headingPath: string[] }> = [];
  let cur: string[] = [];
  let curLen = 0;
  let curPath: string[] = [];
  let hasNew = false; // true once the chunk holds content beyond the carried overlap

  const flush = () => {
    if (!hasNew) return;
    const body = cur.join('\n\n').trim();
    bodies.push({ body, headingPath: curPath });
    const carry = tail(body, overlapChars);
    cur = carry ? [carry] : [];
    curLen = carry.length;
    hasNew = false;
  };

  for (const u of units) {
    const addLen = (cur.length ? 2 : 0) + u.text.length;
    const sectionBreak = u.startsSection && hasNew && curLen >= targetChars / 2;
    if (hasNew && (curLen + addLen > targetChars || sectionBreak)) flush();
    if (!hasNew) curPath = u.headingPath;
    cur.push(u.text);
    curLen += (cur.length > 1 ? 2 : 0) + u.text.length;
    hasNew = true;
  }
  flush();

  return bodies.map((b, index) => {
    const prefixParts = [opts.title, ...b.headingPath].filter((s): s is string => !!s);
    const dedup = prefixParts.filter((s, i) => i === 0 || s !== prefixParts[i - 1]);
    const prefix = dedup.length ? `${dedup.join(' › ')}\n\n` : '';
    return {
      index,
      content: prefix + b.body,
      body: b.body,
      tokenEstimate: estimateTokens(b.body),
      headingPath: b.headingPath,
    };
  });
}

/** Render a YAML runbook as markdown with one section per step, so steps chunk intact. */
export function renderRunbook(rb: LibraryRunbook): string {
  const lines: string[] = [
    `# ${rb.title}`,
    '',
    `Runbook id: ${rb.id}`,
    `Trigger categories: ${rb.triggers.categories.join(', ') || 'any'}`,
    `Trigger services: ${rb.triggers.services.join(', ') || 'any'}`,
    `Trigger keywords: ${rb.triggers.keywords.join(', ') || 'none'}`,
  ];
  rb.steps.forEach((s, i) => {
    lines.push('', `## Step ${i + 1}: ${s.title}`, '');
    const body = [
      `Action: ${s.action}`,
      s.command ? `Command: \`${s.command}\`` : 'Command: (manual step)',
      `Tool: ${s.tool}; Risk: ${s.risk_level}; Requires approval: ${s.requires_approval ? 'yes' : 'no'}`,
      s.rollback_command ? `Rollback: \`${s.rollback_command}\`` : null,
      `Expected outcome: ${s.expected_outcome}`,
      `Timeout: ${s.timeout_seconds}s`,
    ].filter((l): l is string => l !== null);
    lines.push(body.join('\n'));
  });
  return lines.join('\n') + '\n';
}

/** Parse + validate a runbook YAML document and render it to markdown. Throws on invalid input. */
export function runbookYamlToMarkdown(text: string): { title: string; markdown: string } {
  const parsed = RunbookSchema.parse(yaml.load(text));
  return { title: parsed.title, markdown: renderRunbook(parsed) };
}

/** First markdown H1, if any. */
export function markdownTitle(text: string): string | undefined {
  const m = /^#\s+(.+)$/m.exec(text);
  return m ? m[1].trim() : undefined;
}
