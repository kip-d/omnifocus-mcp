/**
 * No string a caller supplies may change the structure of a generated script.
 *
 * Text spliced raw into a program breaks out of its quotes at the first `"`, backtick or newline: a syntax
 * error at best, someone's task name running as code at worst (OMN-65, 149, 332, 334). This builds every
 * script with each free-text argument set to an ordinary string, then to one that attacks every kind of
 * quoting and comment, and requires the same sequence of tokens. Only the contents of string literals may differ.
 */
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  SAMPLE_ARGS,
  buildScriptText,
  captureBridgePrograms,
  discoverScripts,
  type ScriptBuilder,
} from '../../support/generated-scripts.js';

const ORDINARY = 'ordinary';
/** Ends every kind of quote, a line comment (newline) and a block comment, with code after each. */
const HOSTILE = 'a"b\'c`d${e}\\f\n;g()*/;h()//';

/** Constants our own code passes; no tool parameter reaches them. */
const INTERNAL = ['performanceMode'];

type Path = (string | number)[];
type Container = Record<string | number, unknown>;

function textLeaves(value: unknown, at: Path = []): Path[] {
  if (typeof value === 'string') return [at];
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) => textLeaves(child, [...at, key]));
}

function withText(args: unknown[], at: Path, text: string): unknown[] {
  const copy = structuredClone(args);
  const parent = at.slice(0, -1).reduce<unknown>((node, key) => (node as Container)[key], copy) as Container;
  parent[at[at.length - 1]] = text;
  return copy;
}

/** Token kinds with every string literal alike, whichever quotes it uses. */
function structure(source: string): string {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, source);
  const kinds: ts.SyntaxKind[] = [];
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
    const slash = kind === ts.SyntaxKind.SlashToken || kind === ts.SyntaxKind.SlashEqualsToken;
    kinds.push(slash ? scanner.reScanSlashToken() : kind);
  }
  return kinds.map((kind) => (kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral ? 11 : kind)).join(' ');
}

/** The script and the programs it sends, as token structure. Undefined when the builder refuses the text. */
async function outcome(build: ScriptBuilder, args: unknown[]): Promise<string | undefined> {
  let script: string;
  try {
    script = await buildScriptText(build, args);
  } catch {
    return undefined;
  }
  try {
    const programs = captureBridgePrograms(script);
    // An outer script may differ only inside its literals too, so compare it along with what it sends.
    return [script, ...programs].map(structure).join('\n');
  } catch (error) {
    return `does not run: ${(error as Error).message}`;
  }
}

const builders = (await discoverScripts()).filter(({ name, build }) => build && SAMPLE_ARGS[name]);

describe('a hostile string stays inside its string literal', () => {
  it.each(builders.map((source) => [source.name, source] as const))('%s', async (name, source) => {
    const build = source.build as ScriptBuilder;
    const unsafe: string[] = [];
    for (const [i, args] of SAMPLE_ARGS[name].entries()) {
      for (const at of textLeaves(args)) {
        if (INTERNAL.includes(String(at.at(-1)))) continue;
        const hostile = await outcome(build, withText(args, at, HOSTILE));
        const ordinary = await outcome(build, withText(args, at, ORDINARY));
        // Refused, or an option chosen by name, for which any other text is one and the same.
        if (hostile === undefined) continue;
        if (hostile !== ordinary) unsafe.push(`call ${i}: ${at.join('.')}`);
      }
    }
    expect(unsafe).toEqual([]);
  });

  it('notices raw text in either kind of quote', () => {
    const raw = (text: string): string => structure(`const a = "${text}"; const b = 1;`);
    expect(raw(HOSTILE)).not.toBe(raw(ORDINARY));
    const escaped = (text: string): string => structure(`const a = ${JSON.stringify(text)}; const b = 1;`);
    expect(escaped(HOSTILE)).toBe(escaped(ORDINARY));
  });

  it.each([
    ['a line comment', (text: string) => `// name: ${text}\nconst b = 1;`],
    ['a comment after code', (text: string) => `const a = 1; // ${text}\nconst b = 1;`],
    ['a block comment', (text: string) => `/* ${text} */ const b = 1;`],
  ])('notices raw text in %s', (_where, splice) => {
    expect(structure(splice(HOSTILE))).not.toBe(structure(splice(ORDINARY)));
  });
});
