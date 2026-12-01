import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SQLITE_DDL_STATEMENTS } from '../src/db/schema';

const ROOT = path.resolve(__dirname, '../..');

function collectMarkdownFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectMarkdownFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(full);
    }
  }
  return out;
}

describe('repository anti-drift invariants', () => {
  it('keeps agent/VERSION synchronized across Rust Cargo.toml and Lite scripts', () => {
    const rawVersion = fs.readFileSync(path.join(ROOT, 'agent/VERSION'), 'utf8').trim();
    expect(rawVersion).toMatch(/^v\d+\.\d+\.\d+/);
    const semver = rawVersion.replace(/^v/, '');

    const cargoToml = fs.readFileSync(path.join(ROOT, 'agent-rs/Cargo.toml'), 'utf8');
    expect(cargoToml).toContain(`version = "${semver}"`);

    const openwrtEnv = fs.readFileSync(path.join(ROOT, 'agent/openwrt/lite/01-env.sh'), 'utf8');
    expect(openwrtEnv).toContain(rawVersion);

    const ps1Lite = fs.readFileSync(path.join(ROOT, 'agent/scripts/cslite-agent-lite.ps1'), 'utf8');
    expect(ps1Lite).toContain(rawVersion);
  });

  it('keeps D1 SQL migrations in sync with all SQLITE_DDL_STATEMENTS tables', () => {
    const schemaTables = new Set<string>();
    for (const stmt of SQLITE_DDL_STATEMENTS) {
      const m = /CREATE TABLE IF NOT EXISTS\s+`?([a-zA-Z0-9_]+)`?/i.exec(stmt);
      if (m) schemaTables.add(m[1]);
    }
    expect(schemaTables.size).toBeGreaterThanOrEqual(16);

    const migrationsDir = path.join(ROOT, 'server/migrations');
    const migrationSql = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .map((f) => fs.readFileSync(path.join(migrationsDir, f), 'utf8'))
      .join('\n');

    const migrationTables = new Set<string>();
    for (const m of migrationSql.matchAll(/CREATE TABLE IF NOT EXISTS\s+`?([a-zA-Z0-9_]+)`?/gi)) {
      migrationTables.add(m[1]);
    }

    for (const table of schemaTables) {
      expect(migrationTables.has(table), `Missing table "${table}" in server/migrations/*.sql`).toBe(true);
    }
  });

  it('has zero broken relative links across root READMEs, docs/, and mcp/README.md', () => {
    const mdFiles = [
      path.join(ROOT, 'README.md'),
      path.join(ROOT, 'README.zh-CN.md'),
      path.join(ROOT, 'mcp/README.md'),
      ...collectMarkdownFiles(path.join(ROOT, 'docs')),
    ];

    const linkRe = /!?\[[^\]]*\]\(([^)]+)\)/g;
    const broken: string[] = [];

    for (const file of mdFiles) {
      const text = fs.readFileSync(file, 'utf8');
      const dir = path.dirname(file);
      for (const m of text.matchAll(linkRe)) {
        const rawTarget = m[1].trim().split(/\s+/)[0];
        if (
          !rawTarget ||
          rawTarget.startsWith('http://') ||
          rawTarget.startsWith('https://') ||
          rawTarget.startsWith('mailto:') ||
          rawTarget.startsWith('#')
        ) {
          continue;
        }
        const relPath = rawTarget.split('#')[0];
        if (!relPath) continue;
        const resolved = path.resolve(dir, relPath);
        if (!fs.existsSync(resolved)) {
          broken.push(`${path.relative(ROOT, file)} -> ${rawTarget}`);
        }
      }
    }

    expect(broken).toEqual([]);
  });
});
