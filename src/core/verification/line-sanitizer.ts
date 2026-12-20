/**
 * Lightweight single-pass line sanitizer for diff-level static heuristics.
 * Strips quoted string literals, template literals, regex literals, and
 * optionally comments so test fixtures and rule-definition literals do not
 * produce false-positive integrity warnings.
 */

const REGEX_PRECEDER_RE = /(?:^|[\s=(,:;\[!?&|{}~+\-*%/<>^])$/;

function isRegexLiteralStart(line: string, index: number): boolean {
  const next = line[index + 1];
  if (!next || next === '/' || next === '*' || next === ' ') return false;
  const before = line.slice(0, index);
  if (REGEX_PRECEDER_RE.test(before)) return true;
  return /\b(?:return|throw|case|in|of|typeof|void|delete|yield|await)\s*$/.test(before);
}

export function stripNonCodeSegments(
  line: string,
  options: { stripComments?: boolean } = {},
): string {
  const stripComments = options.stripComments ?? true;
  let out = '';
  let i = 0;

  while (i < line.length) {
    const ch = line[i];
    const next = line[i + 1];

    // Single-line JS/TS/Go/Rust/PHP comment
    if (ch === '/' && next === '/') {
      if (stripComments) break;
      out += line.slice(i);
      break;
    }

    // Inline block comment /* ... */
    if (ch === '/' && next === '*') {
      const end = line.indexOf('*/', i + 2);
      if (stripComments) {
        out += ' ';
        i = end === -1 ? line.length : end + 2;
      } else {
        const stop = end === -1 ? line.length : end + 2;
        out += line.slice(i, stop);
        i = stop;
      }
      continue;
    }

    // Python / Ruby / Shell comment (ignore Rust #[attr] attributes)
    if (ch === '#' && next !== '[') {
      const trimmedBefore = line.slice(0, i).trim();
      if (trimmedBefore.length === 0) {
        if (stripComments) break;
        out += line.slice(i);
        break;
      }
    }

    // Quoted strings and template literals
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += `${quote}${quote}`;
      i++;
      while (i < line.length) {
        const inner = line[i];
        if (inner === '\\') {
          i += 2;
          continue;
        }
        if (inner === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // Regex literal /pattern/flags
    if (ch === '/' && isRegexLiteralStart(line, i)) {
      let j = i + 1;
      let inCharClass = false;
      let closed = false;
      while (j < line.length) {
        const r = line[j];
        if (r === '\\') {
          j += 2;
          continue;
        }
        if (r === '[') {
          inCharClass = true;
        } else if (r === ']') {
          inCharClass = false;
        } else if (r === '/' && !inCharClass) {
          closed = true;
          j++;
          while (j < line.length && /[a-z]/i.test(line[j]!)) j++;
          break;
        }
        j++;
      }
      if (closed) {
        out += '/_/';
        i = j;
        continue;
      }
    }

    out += ch ?? '';
    i++;
  }

  return out;
}

export function stripStringAndRegexLiterals(line: string): string {
  return stripNonCodeSegments(line, { stripComments: false });
}
