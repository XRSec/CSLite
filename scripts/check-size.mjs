#!/usr/bin/env node
// Purpose: Enforce file line-count thresholds for scripts and source modules.
// Context: Prevents monolithic script/route/view growth after modularization.
// Usage: node scripts/check-size.mjs [--json] [--strict] [--help]
// Requires: node 18+, git

import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.on('unhandledRejection', (err) => {
  console.error('[ERROR]', err instanceof Error ? err.message : String(err));
  process.exit(1);
});

const ASSEMBLED_OR_GENERATED = new Set([
  'agent/openwrt/cslite-agent-lite.sh',
  'agent/scripts/install.sh',
  'agent/scripts/upgrade.sh',
  'server/src/ui-bundle.ts',
  'server/src/scripts-bundle.ts',
]);

function isAgentRuntimeScript(rel) {
  return rel.startsWith('agent/') && /\.(sh|ps1)$/.test(rel);
}

function printHelp() {
  console.log(`Usage: node scripts/check-size.mjs [options]

Options:
  --json     Emit machine-readable JSON report to stdout
  --strict   Fail on any non-test source file > 600 lines (in addition to script > 500 / source > 800)
  -h, --help Show this help message`);
}

function parseArgs(argv) {
  let json = false;
  let strict = false;
  for (const arg of argv) {
    if (arg === '--json') json = true;
    else if (arg === '--strict') strict = true;
    else if (arg === '-h' || arg === '--help') {
      printHelp();
      process.exit(0);
    } else {
      console.error(`Unknown option: ${arg}`);
      process.exit(2);
    }
  }
  return { json, strict };
}

function listTrackedAndUntrackedFiles(rootDir) {
  const out = execSync('git ls-files -co --exclude-standard', {
    cwd: rootDir,
    encoding: 'utf8',
  });
  return out
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((f) => /\.(ts|vue|go|sh|ps1|mjs)$/.test(f))
    .filter((f) => !/(^|\/)(dist|node_modules|\.oil-ui)\//.test(f))
    .filter((f) => !ASSEMBLED_OR_GENERATED.has(f));
}

function countLines(filePath) {
  const text = fs.readFileSync(filePath, 'utf8');
  return text === '' ? 0 : text.split(/\r?\n/).length;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const files = listTrackedAndUntrackedFiles(rootDir);

  const violations = [];
  const warnings = [];

  for (const rel of files) {
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs)) continue;
    const lines = countLines(abs);
    const isScript = /\.(sh|ps1|mjs)$/.test(rel);
    const isTest = /(_test\.go|\.test\.ts)$/.test(rel);
    const isVue = /\.vue$/.test(rel);

    if (isScript) {
      if (!isAgentRuntimeScript(rel) && lines > 500) {
        violations.push({ file: rel, lines, limit: 500, kind: 'script' });
      }
    } else if (!isTest) {
      const hardLimit = isVue ? (opts.strict ? 950 : 1200) : (opts.strict ? 600 : 800);
      const warnLimit = isVue ? 850 : 500;
      if (lines > hardLimit) {
        violations.push({ file: rel, lines, limit: hardLimit, kind: isVue ? 'vue' : 'source' });
      } else if (lines > warnLimit) {
        warnings.push({ file: rel, lines, limit: warnLimit, kind: isVue ? 'vue' : 'source' });
      }
    } else if (lines > 900) {
      warnings.push({ file: rel, lines, limit: 900, kind: 'test' });
    }
  }

  const report = {
    checked: files.length,
    violations,
    warnings,
    ok: violations.length === 0,
  };

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`[check-size] checked ${files.length} files: ${violations.length} violations, ${warnings.length} warnings`);
    for (const v of violations) {
      console.error(`  FAIL (${v.kind}): ${v.file} (${v.lines} > ${v.limit} lines)`);
    }
    for (const w of warnings) {
      console.log(`  WARN (${w.kind}): ${w.file} (${w.lines} > ${w.limit} lines)`);
    }
  }

  process.exit(violations.length > 0 ? 1 : 0);
}

main();
