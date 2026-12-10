import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { buildConnectionConfig } from '../../lib/db';

describe('buildConnectionConfig', () => {
  it('uses DATABASE_URL when set', () => {
    const cfg = buildConnectionConfig({ DATABASE_URL: 'postgres://u@h/db' });
    expect(cfg.connectionString).toBe('postgres://u@h/db');
    expect(cfg.ssl).toBeUndefined();
  });

  it('leaves connectionString unset so pg reads PG* env vars (ECS/RDS secret injection)', () => {
    const cfg = buildConnectionConfig({ PGHOST: 'rds.local', PGUSER: 'app', PGPASSWORD: 'x' });
    expect(cfg.connectionString).toBeUndefined();
  });

  it('loads a CA bundle and verifies certificates when PGSSLROOTCERT is set', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-'));
    const ca = path.join(dir, 'ca.pem');
    fs.writeFileSync(ca, '-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----\n');
    const cfg = buildConnectionConfig({ PGHOST: 'rds.local', PGSSLROOTCERT: ca });
    expect(cfg.ssl).toEqual({ ca: expect.stringContaining('BEGIN CERTIFICATE'), rejectUnauthorized: true });
  });
});
