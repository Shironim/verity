export function toCamelCase(str: string): string {
  return str.replace(/-([a-z0-9])/g, (_, char: string) => char.toUpperCase());
}

export const BOOLEAN_FLAGS = new Set([
  'json',
  'version',
  'v',
  'help',
  'h',
  'check',
  'engines',
  'all',
  'latest',
  'claude',
  'codex',
  'opencode',
  'git',
  'staged',
  'summary',
  'only-failed',
  'carry-forward-passed',
]);

export interface ParsedCliArgs {
  flags: Record<string, string | boolean>;
  duplicateFlags: Set<string>;
  positional: string[];
}

export function parseStringFlag(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

export function parseStringList(val: unknown): string[] | undefined {
  if (typeof val !== 'string' || !val.trim()) return undefined;
  const items = val
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

export function hasDisallowedFlags(
  flags: Record<string, string | boolean>,
  allowed: ReadonlySet<string>,
): string | null {
  for (const key of Object.keys(flags)) {
    if (!allowed.has(key)) return key;
  }
  return null;
}

export function hasEmptyStringFlags(
  flags: Record<string, string | boolean>,
  stringKeys: ReadonlyArray<string>,
): string | null {
  for (const key of stringKeys) {
    if (key in flags && !parseStringFlag(flags[key])) {
      return key;
    }
  }
  return null;
}

function isFlagLikeToken(token: string): boolean {
  return token === '--' || token.startsWith('--') || /^-[a-zA-Z]+$/.test(token);
}

export function parseArgs(args: string[]): ParsedCliArgs {
  const flags: Record<string, string | boolean> = {};
  const duplicateFlags = new Set<string>();
  const positional: string[] = [];
  let endOfFlags = false;

  const setFlag = (key: string, val: string | boolean): void => {
    if (key in flags) duplicateFlags.add(key);
    flags[key] = val;
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;

    if (endOfFlags) {
      positional.push(arg);
      continue;
    }

    if (arg === '--') {
      endOfFlags = true;
      continue;
    }

    if (arg === '--json') {
      setFlag('json', true);
    } else if (arg === '--version' || arg === '-v') {
      setFlag('version', true);
      setFlag('v', true);
    } else if (arg === '--help' || arg === '-h') {
      setFlag('help', true);
      setFlag('h', true);
    } else if (arg === '-p') {
      const next = args[i + 1];
      if (next !== undefined && !isFlagLikeToken(next)) {
        setFlag('path', next);
        setFlag('p', next);
        i += 1;
      } else {
        setFlag('path', true);
        setFlag('p', true);
      }
    } else if (arg.startsWith('--no-')) {
      const rawKey = arg.slice(5);
      const fullRaw = `no-${rawKey}`;
      const camelKey = toCamelCase(rawKey);
      setFlag(rawKey, false);
      setFlag(fullRaw, true);
      if (camelKey !== rawKey) {
        setFlag(camelKey, false);
        setFlag(toCamelCase(fullRaw), true);
      }
    } else if (arg.startsWith('--')) {
      const equalsIdx = arg.indexOf('=');
      let key = arg.slice(2);
      let val: string | boolean = true;
      if (equalsIdx > 2) {
        key = arg.slice(2, equalsIdx);
        val = arg.slice(equalsIdx + 1);
      } else if (BOOLEAN_FLAGS.has(key) && !(key === 'engines' && (positional[0] === 'verify' || args[0] === 'verify'))) {
        val = true;
      } else {
        const next = args[i + 1];
        if (next !== undefined && !isFlagLikeToken(next)) {
          val = next;
          i += 1;
        }
      }
      const camelKey = toCamelCase(key);
      setFlag(key, val);
      if (camelKey !== key) {
        setFlag(camelKey, val);
      }
    } else if (arg.startsWith('-')) {
      const flagKey = arg.replace(/^-+/, '');
      setFlag(flagKey, true);
    } else {
      positional.push(arg);
    }
  }

  return { flags, duplicateFlags, positional };
}
