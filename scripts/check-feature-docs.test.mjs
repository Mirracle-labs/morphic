import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkFeatureDocs } from './check-feature-docs.mjs';

const checkerPath = fileURLToPath(new URL('./check-feature-docs.mjs', import.meta.url));
const temporaryRoots = [];

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'feature-docs-check-'));
  temporaryRoots.push(root);
  mkdirSync(join(root, 'docs/features'), { recursive: true });
  return root;
}

function write(root, path, content) {
  const destination = join(root, path);
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, content);
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test('accepts valid code references and relative links while ignoring fences and external links', () => {
  const root = fixture();
  write(root, 'docs/features/README.md', '# Features\n\n[Redemption](redeem.md#usage)\n');
  write(
    root,
    'docs/features/redeem.md',
    [
      '# Redeem',
      '',
      'See `apps/api` and `apps/api/src/redeem.ts#redeemCredits` and `packages/shared/src/credits.ts`.',
      '[Guide](../guide.md) [External](https://example.test) [Email](mailto:team@example.test) [Anchor](#usage)',
      '[Guide with title](../guide.md "Guide title") [Reference][guide]',
      '[guide]: ../guide.md "Reference title"',
      '',
      '```md',
      '`apps/api/src/missing.ts#missingSymbol`',
      '[Broken](missing.md)',
      '```',
      '',
    ].join('\n'),
  );
  write(root, 'apps/api/src/redeem.ts', 'export function redeemCredits() {}\n');
  write(root, 'packages/shared/src/credits.ts', 'export const creditCost = 1;\n');
  write(root, 'docs/guide.md', '# Guide\n');
  mkdirSync(join(root, 'apps/api'), { recursive: true });

  assert.deepEqual(checkFeatureDocs(root), { documentCount: 2, errors: [] });
});

test('reports missing paths, missing whole identifiers, broken links, missing references, and unlinked docs', () => {
  const root = fixture();
  write(root, 'docs/features/README.md', '# Features\n\n[Bad](bad.md) [No refs](no-refs.md) [Missing](missing.md)\n');
  write(
    root,
    'docs/features/bad.md',
    [
      '[Broken](missing-page.md)',
      '`apps/api/src/missing.ts#missingSymbol`',
      '`apps/api/src/nearby.ts#Absent`',
      '',
    ].join('\n'),
  );
  write(root, 'docs/features/no-refs.md', 'This has no inline code path.\n');
  write(root, 'docs/features/unlinked.md', '`scripts/check-feature-docs.mjs`\n');
  write(root, 'apps/api/src/nearby.ts', 'const AbsentExtra = true;\n');
  write(root, 'scripts/check-feature-docs.mjs', 'export function checkFeatureDocs() {}\n');

  const result = checkFeatureDocs(root);
  assert.deepEqual(
    result.errors.map(({ file, line, message }) => `${file}:${line}: ${message}`),
    [
      'docs/features/bad.md:1: relative link does not resolve: missing-page.md',
      'docs/features/bad.md:2: code path does not exist: apps/api/src/missing.ts',
      'docs/features/bad.md:3: symbol "Absent" not found in apps/api/src/nearby.ts',
      'docs/features/no-refs.md:1: feature document has no code references',
      'docs/features/README.md:3: relative link does not resolve: missing.md',
      'docs/features/unlinked.md:1: feature document is not linked from docs/features/README.md',
    ],
  );
});

test('fails when the root has no feature docs, instead of passing on zero documents', () => {
  const root = fixture();
  assert.equal(checkFeatureDocs(root).errors.length, 1);
  assert.equal(checkFeatureDocs(join(root, 'nowhere')).errors.length, 1);
});

test('only a span that is a whole reference is checked', () => {
  const root = fixture();
  write(root, 'docs/features/README.md', '[Feature](feature.md)\n');
  write(root, 'docs/features/feature.md', '`apps` `node apps/gone.mjs` `apps/real.ts`\n');
  write(root, 'apps/real.ts', '');
  assert.deepEqual(checkFeatureDocs(root).errors, []);
});

test('checks reference-style link definitions', () => {
  const root = fixture();
  write(root, 'docs/features/README.md', '[Feature](feature.md)\n');
  write(root, 'docs/features/feature.md', '`apps/real.ts`\n[x][id]\n\n[id]: missing.md\n');
  write(root, 'apps/real.ts', '');
  assert.deepEqual(checkFeatureDocs(root).errors.map((e) => `${e.line}: ${e.message}`), ['4: relative link does not resolve: missing.md']);
});

test('a fence closes only on a bare marker at least as long as the opening one', () => {
  const root = fixture();
  write(root, 'docs/features/README.md', '[Feature](feature.md)\n');
  write(root, 'docs/features/feature.md', '`apps/real.ts`\n````md\n```bash\n`apps/gone.ts`\n```\n````\n');
  write(root, 'apps/real.ts', '');
  assert.deepEqual(checkFeatureDocs(root).errors, []);
});

test('rejects a reference that walks upwards', () => {
  const root = fixture();
  write(root, 'docs/features/README.md', '[Feature](feature.md)\n');
  write(root, 'docs/features/feature.md', '`apps/../docs/features/README.md`\n');
  assert.deepEqual(checkFeatureDocs(root).errors.map((e) => e.message), ['code path must not contain "..": apps/../docs/features/README.md']);
});

test('keeps balanced parentheses in a link target', () => {
  const root = fixture();
  write(root, 'docs/features/README.md', '[Feature](feature.md)\n');
  write(root, 'docs/features/feature.md', '`apps/real.ts` [Guide](guide(v2).md)\n');
  write(root, 'docs/features/guide(v2).md', '`apps/real.ts`\n');
  write(root, 'apps/real.ts', '');
  assert.deepEqual(checkFeatureDocs(root).errors.filter((e) => e.message.startsWith('relative link')), []);
});

test('CLI prints one summary line on success and file:line diagnostics with exit code 1 on failure', () => {
  const validRoot = fixture();
  write(validRoot, 'docs/features/README.md', '[Feature](feature.md)\n');
  write(validRoot, 'docs/features/feature.md', '`scripts/check-feature-docs.mjs#checkFeatureDocs`\n');
  write(validRoot, 'scripts/check-feature-docs.mjs', 'export function checkFeatureDocs() {}\n');

  const success = spawnSync(process.execPath, [checkerPath, validRoot], { encoding: 'utf8' });
  assert.equal(success.status, 0);
  assert.equal(success.stdout, 'Checked 2 feature document(s); no issues found.\n');
  assert.equal(success.stderr, '');

  const invalidRoot = fixture();
  write(invalidRoot, 'docs/features/README.md', '[Feature](feature.md)\n');
  write(invalidRoot, 'docs/features/feature.md', '`apps/missing.ts`\n');
  const failure = spawnSync(process.execPath, [checkerPath, invalidRoot], { encoding: 'utf8' });
  assert.equal(failure.status, 1);
  assert.equal(failure.stdout, '');
  assert.match(failure.stderr, /^docs\/features\/feature\.md:1: code path does not exist: apps\/missing\.ts\n$/);
});
