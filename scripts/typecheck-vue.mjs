#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileScript, parse } from '@vue/compiler-sfc';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const webSrcDir = path.join(rootDir, 'web', 'src');
const cacheDir = path.join(rootDir, 'node_modules', '.cache', 'vue-ts');

function walkVueFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkVueFiles(full));
    else if (entry.name.endsWith('.vue')) out.push(full);
  }
  return out.sort();
}

fs.rmSync(cacheDir, { recursive: true, force: true });
fs.mkdirSync(cacheDir, { recursive: true });

const vueFiles = walkVueFiles(webSrcDir);
const generated = [];

for (const file of vueFiles) {
  const src = fs.readFileSync(file, 'utf8');
  const rel = path.relative(rootDir, file);
  const { descriptor, errors } = parse(src, { filename: file });
  if (errors.length) {
    console.error(`[typecheck-vue] Parse errors in ${rel}:`, errors);
    process.exit(1);
  }
  const id = crypto.createHash('sha256').update(rel).digest('hex').slice(0, 8);
  const compiled = compileScript(descriptor, {
    id,
    inlineTemplate: true,
    templateOptions: {
      compilerOptions: {
        expressionPlugins: ['typescript'],
      },
    },
  });
  const outFile = path.join(cacheDir, `${rel}.ts`);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  // Rewrite relative imports so they still resolve to real web/src/* files
  const origDir = path.dirname(file);
  const outDir = path.dirname(outFile);
  const rewritten = compiled.content.replace(
    /(from\s+['"])(\.[^'"]+)(['"])/g,
    (_, pre, spec, post) => {
      if (spec.endsWith('.vue')) {
        const target = path.resolve(origDir, spec);
        const targetRel = path.relative(rootDir, target);
        const mapped = path.relative(outDir, path.join(cacheDir, `${targetRel}.ts`)).replace(/\\/g, '/');
        return `${pre}${mapped.startsWith('.') ? mapped : `./${mapped}`}${post}`;
      }
      const resolved = path.resolve(origDir, spec);
      const relMapped = path.relative(outDir, resolved).replace(/\\/g, '/');
      return `${pre}${relMapped.startsWith('.') ? relMapped : `./${relMapped}`}${post}`;
    },
  );
  fs.writeFileSync(outFile, rewritten, 'utf8');
  generated.push(outFile);
}

const tsconfig = {
  extends: path.join(rootDir, 'tsconfig.web.json'),
  compilerOptions: {
    noEmit: true,
    rootDir: rootDir,
  },
  include: [
    path.join(rootDir, 'shared', '**', '*.ts'),
    path.join(rootDir, 'web', '**', '*.ts'),
    path.join(cacheDir, '**', '*.ts'),
  ],
};
const tsconfigPath = path.join(cacheDir, 'tsconfig.json');
fs.writeFileSync(tsconfigPath, JSON.stringify(tsconfig, null, 2), 'utf8');

const tscBin = path.join(rootDir, 'node_modules', '.bin', 'tsc');
execFileSync(tscBin, ['-p', tsconfigPath, '--noEmit'], { stdio: 'inherit' });
console.log(`[typecheck-vue] Checked ${generated.length} Vue SFCs with zero TypeScript errors`);
