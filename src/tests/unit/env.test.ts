import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { validateEnv } from '../../lib/env';

const KEYS = ['NODE_ENV', 'ANTHROPIC_API_KEY', 'DATABASE_URL', 'PGHOST', 'PGUSER', 'PGPASSWORD', 'EXECUTION_MODE'];
let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe('validateEnv', () => {
  it('requires the API key and a database', () => {
    expect(() => validateEnv()).toThrow(/ANTHROPIC_API_KEY: missing[\s\S]*DATABASE_URL: missing/);
  });

  it('accepts PG* variables (RDS-managed secret on ECS) instead of DATABASE_URL', () => {
    Object.assign(process.env, { ANTHROPIC_API_KEY: 'k', PGHOST: 'db', PGUSER: 'u', PGPASSWORD: 'p' });
    expect(() => validateEnv()).not.toThrow();
  });

  it('lets intake-only processes run without the model API key', () => {
    process.env.DATABASE_URL = 'postgres://u:p@h/db';
    expect(() => validateEnv({ requireAnthropic: false })).not.toThrow();
    expect(() => validateEnv()).toThrow(/ANTHROPIC_API_KEY/);
  });
});
