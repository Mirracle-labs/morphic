import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const roots = [];
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

/** A throwaway repository holding the hook, with a fake pnpm that passes or fails. */
function run({ file, typecheckPasses, input = '{}', output = 'x.ts(1,1): error TS2304: nope', command }) {
  const root = mkdtempSync(join(tmpdir(), 'agent-typecheck-'));
  roots.push(root);
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'bin'));
  copyFileSync(fileURLToPath(new URL('./agent-typecheck.sh', import.meta.url)), join(root, 'scripts/agent-typecheck.sh'));
  writeFileSync(join(root, 'bin/pnpm'), `#!/bin/sh\necho '${output}'\nexit ${typecheckPasses ? 0 : 1}\n`);
  chmodSync(join(root, 'bin/pnpm'), 0o755);
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base'], { cwd: root });
  if (file) writeFileSync(join(root, file), 'x\n');
  const env = { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}` };
  delete env.CLAUDE_PROJECT_DIR;
  const args = command ? ['-c', command] : [join(root, 'scripts/agent-typecheck.sh')];
  return spawnSync('bash', args, { cwd: join(root, 'scripts'), input, encoding: 'utf8', env });
}

test('stays out of the way when no TypeScript changed', () => {
  assert.equal(run({ typecheckPasses: false }).stdout, '');
  assert.equal(run({ file: 'notes.md', typecheckPasses: false }).stdout, '');
});

test('lets the agent stop when the typecheck passes', () => {
  assert.equal(run({ file: 'new.ts', typecheckPasses: true }).stdout, '');
});

test('holds the agent and shows the errors when the typecheck fails', () => {
  const result = run({ file: 'new.ts', typecheckPasses: false });
  assert.equal(result.status, 0);
  const output = JSON.parse(result.stdout);
  assert.equal(output.decision, 'block');
  assert.match(output.reason, /error TS2304/);
});

test('shows the end of the output when no line looks like an error', () => {
  const result = run({ file: 'new.ts', typecheckPasses: false, output: 'something else broke' });
  assert.match(JSON.parse(result.stdout).reason, /something else broke/);
});

test('the configured command finds the script without CLAUDE_PROJECT_DIR', () => {
  const settings = JSON.parse(readFileSync(new URL('../.claude/settings.json', import.meta.url), 'utf8'));
  const { command } = settings.hooks.Stop[0].hooks[0];
  const result = run({ file: 'new.ts', typecheckPasses: false, command });
  assert.equal(JSON.parse(result.stdout).decision, 'block');
});

test('does not loop: a second stop is allowed but reported to the user', () => {
  const result = run({ file: 'new.ts', typecheckPasses: false, input: '{"stop_hook_active": true}' });
  assert.equal(result.status, 0);
  assert.match(JSON.parse(result.stdout).systemMessage, /still failing/);
});
