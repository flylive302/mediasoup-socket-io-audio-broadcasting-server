#!/usr/bin/env node
'use strict';

/*
 * Comment rule check, called by architecture-check.sh:
 *   node scripts/comment-check.cjs <exempt-file> <folder>...
 * Exit 0 = clean (stale exempt entries only warn), 1 = hits, 2 = could not run.
 */

const fs = require('node:fs');
const path = require('node:path');

const STANDARDS = '(?:ISO|UTF|SHA|AES|RFC|HTTP|TLS|ECMA|ES|IEEE|CRC|MD|HMAC|PBKDF|WCAG|UTC|GMT)';

// 4+ `=` at one end only: a wrapped `=== false` line is not a banner; `=== X ===` (both ends) is.
const DECORATION = '={4,}|-{3,}|[─═━]{2,}';

// Tailwind colour prefixes: `bg-black/50` is a class, not an epic ticket.
const TAILWIND = /^(?:bg|text|from|via|to|border|ring|fill|stroke|shadow|outline|divide|decoration|placeholder|accent|caret)$/;

const BANNER = [
  /^[=\-─═━~#_*]{3,}$/u,
  new RegExp(`^(?:${DECORATION})\\s*\\S`, 'u'),
  new RegExp(`\\S\\s*(?:${DECORATION})$`, 'u'),
  /^={3,}\s*\S.*\S\s*={3,}$/u,
];

// Trap: two digits after a hyphenated word read as an epic ticket, so `long-press 50 ms`
// trips it. Rephrase or exempt.
const EPIC = /(?<![\w-])([a-z][a-z0-9]+)(?:-[a-z][a-z0-9]+)+([/ ])\d{2}(?![\da-z%]|\.\d)/gu;

// `realtime-22`: a lowercase slug joined to its ticket number. Exactly two digits, so
// `level-1`, `ap-south-1` and `sha-256` stay out.
const SLUG_NUMBER = /(?<![\w-])([a-z][a-z0-9]*)(?:-[a-z][a-z0-9]*)*-\d{2}(?![\da-z%]|\.\d)/gu;
const STANDARD_SLUG = new RegExp(`^${STANDARDS}$`, 'i');

const TAGS = [
  /\btickets?\s+#?\d/iu,
  new RegExp(`(?<![\\w-])(?!${STANDARDS}-)[A-Z][A-Z0-9]+(?:-[A-Z][A-Z0-9]*)*-\\d[0-9A-Z]*\\b`, 'u'),
  // `F-41`: one capital and a number. `N` is left out: `N-1` and `N-2` are counts.
  /(?<![\w-])[A-MO-Z]-\d+\b/u,
  // Sentry short ids end in base-32, so the last part may start with a letter (`…-J8`).
  // Three parts and a digit keep `RSA-SHA256` and `YYYY-MM-DD` out.
  new RegExp(`(?<![\\w-])(?!${STANDARDS}-)[A-Z]{2,}(?:-[A-Z]{2,})+-(?=[A-Z]*\\d)[A-Z0-9]{1,4}\\b`, 'u'),
  // This project's own Sentry prefix, matched whole: such an id can hold no digit at all.
  /(?<![\w-])NODE-MSAB-[A-Z0-9]+\b/u,
  /(?<!\d)20\d\d-(?:0[1-9]|1[0-2])(?!\d)/u,
];

class CannotRun extends Error {}

function isBanner(text) {
  const bare = text.replace(/^\s*(?:\*\s+|\/+\s*)?/u, '').trimEnd();

  return BANNER.some((pattern) => pattern.test(bare));
}

function isTagged(text) {
  const bare = text.replace(/\bADR[- ]\d{4}\b/gu, '');

  for (const epic of bare.matchAll(EPIC)) {
    if (epic[2] !== '/' || !TAILWIND.test(epic[1])) {
      return true;
    }
  }

  for (const slug of bare.matchAll(SLUG_NUMBER)) {
    if (!STANDARD_SLUG.test(slug[1])) {
      return true;
    }
  }

  return TAGS.some((pattern) => pattern.test(bare));
}

function readExempt(file) {
  let rows;

  try {
    rows = fs.readFileSync(file, 'utf8').split('\n');
  } catch {
    throw new CannotRun(`cannot read exempt file ${file}`);
  }

  const exempt = new Map();

  for (const raw of rows) {
    const row = raw.replace(/\r$/, '');

    if (/^\s*(?:#|$)/.test(row)) {
      continue;
    }
    // Only the first `|` splits: the substring itself may hold one.
    const cut = row.indexOf('|');
    const needle = cut < 0 ? '' : row.slice(cut + 1);

    if (needle !== '') {
      const source = row.slice(0, cut);
      exempt.set(source, [...(exempt.get(source) ?? []), needle]);
    }
  }

  return exempt;
}

function sourceFiles(folder) {
  let entries;

  try {
    entries = fs.readdirSync(folder, { withFileTypes: true, recursive: true });
  } catch {
    throw new CannotRun(`not a folder: ${folder}`);
  }

  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => path.posix.join(entry.parentPath.split(path.sep).join('/'), entry.name))
    .sort();
}

/**
 * Comment ranges come from the TypeScript parser, so `//` inside strings, template literals
 * (Lua scripts) or URLs is never read as a comment.
 */
function commentRanges(ts, file, code) {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  if (source.parseDiagnostics.length > 0) {
    throw new CannotRun(`cannot parse ${file}: ${ts.flattenDiagnosticMessageText(source.parseDiagnostics[0].messageText, ' ')}`);
  }

  const comments = new Map();
  const covered = [];
  const collect = (ranges) => (ranges ?? []).forEach((range) => comments.set(range.pos, range));

  (function walk(node) {
    // JSDoc nodes sit inside a comment range that the owning token already reports.
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) {
      return;
    }

    const children = node.getChildren(source);

    if (children.length > 0) {
      children.forEach(walk);

      return;
    }

    collect(ts.getLeadingCommentRanges(code, node.getFullStart()));
    collect(ts.getTrailingCommentRanges(code, node.getEnd()));
    covered.push([node.getStart(source), node.getEnd()]);
  })(source);

  const ranges = [...comments.values()].sort((a, b) => a.pos - b.pos);

  // Every character must be a token, a comment or whitespace — else the walk missed a
  // comment, and a missed comment would read as "no hit".
  covered.push(...ranges.map((range) => [range.pos, range.end]));
  covered.sort((a, b) => a[0] - b[0]);

  let at = code.startsWith('#!') ? (code + '\n').indexOf('\n') : 0;
  let stray = '';

  for (const [from, to] of covered) {
    if (from > at) {
      stray += code.slice(at, from);
    }
    at = Math.max(at, to);
  }
  stray += code.slice(at);

  if (/\S/.test(stray)) {
    throw new CannotRun(`${file}: text that is neither token nor comment: ${JSON.stringify(stray.trim().slice(0, 60))}`);
  }

  return { source, ranges };
}

/** @returns {Map<number, {banner: boolean, tag: boolean}>} keyed by 0-based line */
function scanFile(ts, file, code) {
  const { source, ranges } = commentRanges(ts, file, code);
  const found = new Map();

  for (const range of ranges) {
    const block = range.kind === ts.SyntaxKind.MultiLineCommentTrivia;
    const lines = code.slice(range.pos, range.end).split('\n');
    const first = source.getLineAndCharacterOfPosition(range.pos).line;

    lines.forEach((raw, i) => {
      // The comment's own delimiters go first, so a docblock opener or closer is never
      // read as decoration.
      let text = raw.replace(/\r$/, '');

      if (i === 0) {
        text = text.replace(block ? /^\/\*/ : /^\/\//, '');
      }

      if (block && i === lines.length - 1) {
        text = text.replace(/\*\/\s*$/, '');
      }

      const banner = isBanner(text);
      const tag = isTagged(text);

      if (banner || tag) {
        const seen = found.get(first + i);
        found.set(first + i, { banner: banner || (seen?.banner ?? false), tag: tag || (seen?.tag ?? false) });
      }
    });
  }

  return found;
}

function main(args) {
  if (args.length < 2) {
    throw new CannotRun('usage: node comment-check.cjs <exempt-file> <folder>...');
  }

  let ts;

  try {
    ts = require('typescript');
  } catch {
    throw new CannotRun('cannot load the typescript package — run npm ci');
  }

  const [exemptFile, ...folders] = args;
  const exempt = readExempt(exemptFile);
  const used = new Set();
  const banners = [];
  const tags = [];

  for (const folder of folders) {
    for (const file of sourceFiles(folder.replace(/\/+$/, ''))) {
      let code;

      try {
        code = fs.readFileSync(file, 'utf8');
      } catch {
        throw new CannotRun(`cannot read ${file}`);
      }

      const found = scanFile(ts, file, code);

      if (found.size === 0) {
        continue;
      }

      const sourceLines = code.split('\n');

      for (const [at, hit] of [...found].sort((a, b) => a[0] - b[0])) {
        const line = (sourceLines[at] ?? '').replace(/\r$/, '');
        const kept = (exempt.get(file) ?? []).filter((needle) => line.includes(needle));

        if (kept.length > 0) {
          kept.forEach((needle) => used.add(`${file}|${needle}`));

          continue;
        }

        const shown = `${file}:${at + 1}: ${line.trimStart()}`;

        if (hit.banner) {
          banners.push(shown);
        }

        if (hit.tag) {
          tags.push(shown);
        }
      }
    }
  }

  const stale = [];

  for (const [file, needles] of exempt) {
    for (const needle of needles) {
      if (!used.has(`${file}|${needle}`)) {
        stale.push(`${file}|${needle}`);
      }
    }
  }

  const out = [];

  if (banners.length > 0) {
    out.push('FAIL: Banner/divider comment — no banners or section labels; keep a real why, drop the decoration', ...banners);
  }

  if (tags.length > 0) {
    out.push('FAIL: Ticket/epic/bug-id/date tag in a comment — remove the tag, keep the why; git blame links a line to its change (ADR refs are fine)', ...tags);
  }

  if (banners.length > 0 || tags.length > 0) {
    out.push(`      If one must stay, add '<path>|<exact substring of the line>' under a '# reason' line in ${exemptFile}.`);
  }

  if (stale.length > 0) {
    out.push(`WARN: exempt entries that match no comment any more (safe to delete from ${exemptFile}):`, ...stale);
  }

  if (out.length > 0) {
    process.stdout.write(out.join('\n') + '\n');
  }

  return banners.length > 0 || tags.length > 0 ? 1 : 0;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    // An unexpected throw is also "could not run": Node's own exit code for it is 1, which
    // the caller would read as "found a hit".
    process.stderr.write(`comment-check: ${error instanceof CannotRun ? error.message : (error?.stack ?? error)}\n`);
    process.exitCode = 2;
  }
}

module.exports = { isBanner, isTagged };
