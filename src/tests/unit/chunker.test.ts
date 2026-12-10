import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { chunkDocument, estimateTokens, runbookYamlToMarkdown } from '../../rag/chunker';

const para = (n: number, word = 'alpha') =>
  Array.from({ length: n }, (_, i) => `${word}${i} saw the connection pool saturate during the batch job.`).join(' ');

const doc = [
  '# Orders DB outage',
  '',
  '## Summary',
  '',
  para(30),
  '',
  para(30, 'beta'),
  '',
  '## Root cause',
  '',
  para(40, 'gamma'),
  '',
  '### Contributing factors',
  '',
  para(25, 'delta'),
].join('\n');

describe('chunkDocument', () => {
  const chunks = chunkDocument(doc, { title: 'PM-42', targetTokens: 200, overlapTokens: 30 });

  it('respects the max size (target) for every chunk body', () => {
    expect(chunks.length).toBeGreaterThan(3);
    for (const c of chunks) expect(estimateTokens(c.body)).toBeLessThanOrEqual(200);
  });

  it('produces no empty chunks and sequential indexes', () => {
    chunks.forEach((c, i) => {
      expect(c.index).toBe(i);
      expect(c.body.trim().length).toBeGreaterThan(0);
    });
  });

  it('overlaps consecutive chunks', () => {
    for (let i = 1; i < chunks.length; i++) {
      const prev = chunks[i - 1].body;
      const head = chunks[i].body.slice(0, 40);
      expect(prev).toContain(head);
    }
  });

  it('is deterministic', () => {
    const again = chunkDocument(doc, { title: 'PM-42', targetTokens: 200, overlapTokens: 30 });
    expect(again).toEqual(chunks);
  });

  it('tracks heading paths and prefixes content with title › headings', () => {
    const rc = chunks.find((c) => c.body.includes('gamma0'));
    expect(rc?.headingPath).toEqual(['Orders DB outage', 'Root cause']);
    expect(rc?.content.startsWith('PM-42 › Orders DB outage › Root cause\n\n')).toBe(true);
    const cf = chunks.find((c) => c.body.includes('delta0'));
    expect(cf?.headingPath).toEqual(['Orders DB outage', 'Root cause', 'Contributing factors']);
  });

  it('hard-splits a giant paragraph with no sentence boundaries', () => {
    const blob = 'x'.repeat(5000);
    const out = chunkDocument(blob, { targetTokens: 100, overlapTokens: 10 });
    expect(out.length).toBeGreaterThan(10);
    for (const c of out) expect(c.body.length).toBeLessThanOrEqual(400);
    // every character is covered
    expect(out.map((c) => c.body).join('').replace(/\s/g, '').length).toBeGreaterThanOrEqual(5000);
  });

  it('does not treat # inside code fences as headings', () => {
    const md = '# Title\n\n```bash\n# not a heading\nkubectl get pods\n```\n';
    const out = chunkDocument(md);
    expect(out).toHaveLength(1);
    expect(out[0].headingPath).toEqual(['Title']);
    expect(out[0].body).toContain('# not a heading');
  });

  it('returns nothing for empty input', () => {
    expect(chunkDocument('   \n\n ')).toEqual([]);
  });
});

describe('runbookYamlToMarkdown', () => {
  it('renders every library runbook and keeps each step intact in one chunk', () => {
    const dir = path.resolve(__dirname, '../../../runbooks');
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.yaml'))) {
      const { title, markdown } = runbookYamlToMarkdown(fs.readFileSync(path.join(dir, f), 'utf8'));
      const chunks = chunkDocument(markdown, { title });
      const stepHeadings = markdown.match(/^## Step \d+: .+$/gm) ?? [];
      expect(stepHeadings.length).toBeGreaterThan(0);
      for (const h of stepHeadings) {
        const stepBody = markdown.split(h)[1].split(/\n## /)[0].trim();
        expect(chunks.some((c) => c.body.includes(stepBody))).toBe(true);
      }
    }
  });

  it('rejects invalid runbooks', () => {
    expect(() => runbookYamlToMarkdown('id: BAD ID\ntitle: x\n')).toThrow();
  });
});
