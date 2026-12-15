// Fails when a document in docs/features/ points at a file or symbol that is gone.
// Usage: node scripts/check-feature-docs.mjs [rootDir]
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
// A whole inline code span: `path` or `path#symbol`.
const CODE_REF = /^((?:apps|packages|docs|scripts)\/[^#\s]+)(?:#([$\w]+))?$/;

function hasSymbol(file, symbol) {
  if (!statSync(file).isFile()) return false;
  const name = symbol.replaceAll('$', '\\$');
  return new RegExp(`(?<![$\\w])${name}(?![$\\w])`).test(readFileSync(file, 'utf8'));
}

/** Lines of a Markdown file with fenced blocks blanked, so line numbers stay true. */
function proseLines(file) {
  let fence = null;
  return readFileSync(file, 'utf8').split('\n').map((line) => {
    const [, marker, rest] = /^ {0,3}(`{3,}|~{3,})(.*)/.exec(line) ?? [];
    if (fence) {
      // Closes only on the same character, at least as long, with nothing after it.
      if (marker?.startsWith(fence) && !rest.trim()) fence = null;
      return '';
    }
    if (marker) fence = marker;
    return marker ? '' : line;
  });
}

export function checkFeatureDocs(rootDir = REPO_ROOT) {
  const root = resolve(rootDir);
  const dir = resolve(root, 'docs/features');
  const readme = resolve(dir, 'README.md');
  if (!existsSync(readme)) {
    return { documentCount: 0, errors: [{ file: 'docs/features/README.md', line: 1, message: `not found under ${root}` }] };
  }

  const docs = readdirSync(dir).filter((name) => name.endsWith('.md')).sort();
  const errors = [];
  const linkedFromReadme = new Set();

  for (const name of docs) {
    const path = resolve(dir, name);
    const file = `docs/features/${name}`;
    let references = 0;

    proseLines(path).forEach((text, index) => {
      const report = (message) => errors.push({ file, line: index + 1, message });

      for (const [, span] of text.matchAll(/`([^`]+)`/g)) {
        const match = CODE_REF.exec(span);
        if (!match) continue;
        references += 1;
        const [, target, symbol] = match;
        if (target.split('/').includes('..')) {
          report(`code path must not contain "..": ${target}`);
          continue;
        }
        const absolute = resolve(root, target);
        if (!existsSync(absolute)) report(`code path does not exist: ${target}`);
        else if (symbol && !hasSymbol(absolute, symbol)) report(`symbol "${symbol}" not found in ${target}`);
      }

      // Inline links `](target)` and reference definitions `[id]: target`.
      for (const [, inline, definition] of text.replace(/`[^`]*`/g, '').matchAll(/\]\(\s*((?:[^()\s]|\([^()\s]*\))+)|^ {0,3}\[[^\]]+\]:\s*(\S+)/g)) {
        const link = inline ?? definition;
        if (link.startsWith('#') || /^[a-z][a-z\d+.-]*:/i.test(link)) continue;
        const absolute = resolve(dirname(path), link.split('#')[0]);
        if (path === readme) linkedFromReadme.add(absolute);
        if (!existsSync(absolute)) report(`relative link does not resolve: ${link}`);
      }
    });

    if (path !== readme && references === 0) errors.push({ file, line: 1, message: 'feature document has no code references' });
  }

  for (const name of docs) {
    const path = resolve(dir, name);
    if (path !== readme && !linkedFromReadme.has(path)) {
      errors.push({ file: `docs/features/${name}`, line: 1, message: 'feature document is not linked from docs/features/README.md' });
    }
  }

  errors.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  return { documentCount: docs.length, errors };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { documentCount, errors } = checkFeatureDocs(process.argv[2] ?? REPO_ROOT);
  for (const { file, line, message } of errors) console.error(`${file}:${line}: ${message}`);
  if (errors.length) process.exitCode = 1;
  else console.log(`Checked ${documentCount} feature document(s); no issues found.`);
}
