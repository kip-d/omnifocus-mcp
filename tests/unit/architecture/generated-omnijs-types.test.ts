/**
 * Type-check the OmniJS this server generates against OmniFocus's own API export.
 *
 * OmniJS returns `undefined` for a property that does not exist, and tsc sees generated programs only
 * as strings, so a wrong name ships as a silently empty value (OMN-81, 224, 251, 270; most recently
 * `reviewInterval.unit.name`, which stopped mark_reviewed from ever advancing the next review date).
 *
 * Uses the official export ONLY. OmniFocus-extensions.d.ts declares JXA names such as `numberOfTasks`
 * as real OmniJS members, which is the mistake behind OMN-270.
 */
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  SAMPLE_ARGS,
  buildScriptText,
  captureBridgePrograms,
  discoverScripts,
  fillTemplate,
} from '../../support/generated-scripts.js';

const API_FILE = path.resolve(import.meta.dirname, '../../../src/omnifocus/api/OmniFocus.d.ts');
const GLOBALS_FILE = '/generated/globals.d.ts';

/** Pure JXA: these send no OmniJS program. */
const NO_BRIDGE = new Set(['GET_VERSION_SCRIPT']);

/** Unknown name or member, wrong arity, not callable. Other codes are untyped-JS noise. */
const REPORTED_CODES = new Set([2304, 2339, 2349, 2351, 2551, 2552, 2554, 2576]);

/**
 * Generated helpers take untyped parameters, which would make every read off them `any` and hide the
 * bug. A parameter with one of these names is checked as the OmniFocus class it always holds.
 */
const PARAMETER_TYPES: Record<string, string> = {
  task: 'Task',
  project: 'Project',
  proj: 'Project',
  folder: 'Folder',
  tag: 'Tag',
  reviewInterval: 'Project.ReviewInterval',
  repetitionRule: 'Task.RepetitionRule',
};

const COMPILER_OPTIONS: ts.CompilerOptions = {
  allowJs: true,
  checkJs: true,
  noEmit: true,
  strict: false,
  lib: ['lib.es2022.d.ts'],
  target: ts.ScriptTarget.ES2022,
  types: [],
  skipLibCheck: true,
};

function annotateParameters(program: string): string {
  const source = ts.createSourceFile('program.js', program, ts.ScriptTarget.ES2022, true);
  const inserts: Array<{ at: number; text: string }> = [];
  const visit = (node: ts.Node): void => {
    // `x => …` has no parentheses to hold a JSDoc type; callbacks are contextually typed anyway.
    if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) {
      for (const parameter of node.parameters) {
        const type = PARAMETER_TYPES[parameter.name.getText()];
        if (type) inserts.push({ at: parameter.getStart(), text: `/** @type {${type}} */ ` });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return inserts.reduceRight((text, { at, text: note }) => text.slice(0, at) + note + text.slice(at), program);
}

function createChecker(): (program: string) => string[] {
  // The export declares `class TaskArray extends Array`, whose elements are `any`; give them a type.
  const api = fs
    .readFileSync(API_FILE, 'utf8')
    .replace(/class (\w+)Array extends Array \{/g, (_match, item: string) => {
      return `class ${item}Array extends Array<${item === 'Section' ? 'any' : item}> {`;
    });

  // OmniJS exposes every Database member (flattenedTasks, inbox, …) as a global.
  const globals: string[] = [];
  ts.createSourceFile(API_FILE, api, ts.ScriptTarget.ES2022, true).forEachChild((node) => {
    if (!ts.isClassDeclaration(node) || node.name?.text !== 'Database') return;
    for (const member of node.members) {
      const name = member.name?.getText();
      if (name) globals.push(`declare const ${name}: Database['${name}'];`);
    }
  });

  const virtual = new Map([
    [API_FILE, api],
    [GLOBALS_FILE, [...new Set(globals)].join('\n')],
  ]);
  const parsed = new Map<string, ts.SourceFile | undefined>();
  const host = ts.createCompilerHost(COMPILER_OPTIONS);
  const { getSourceFile, fileExists, readFile } = host;
  host.fileExists = (file) => virtual.has(file) || fileExists(file);
  host.readFile = (file) => virtual.get(file) ?? readFile(file);
  host.getSourceFile = (file, languageVersion, ...rest) => {
    if (!parsed.has(file)) {
      const text = virtual.get(file);
      parsed.set(
        file,
        text === undefined
          ? getSourceFile(file, languageVersion, ...rest)
          : ts.createSourceFile(file, text, languageVersion, true),
      );
    }
    return parsed.get(file);
  };

  let count = 0;
  return (program) => {
    const file = `/generated/program-${count++}.js`;
    virtual.set(file, annotateParameters(program));
    const compiled = ts.createProgram([API_FILE, GLOBALS_FILE, file], COMPILER_OPTIONS, host);
    const source = compiled.getSourceFile(file);
    if (!source) throw new Error(`Could not load ${file}`);
    const syntax = compiled.getSyntacticDiagnostics(source);
    const semantic = compiled.getSemanticDiagnostics(source).filter((d) => REPORTED_CODES.has(d.code));
    return [...syntax, ...semantic].map((d) => {
      const { line } = source.getLineAndCharacterOfPosition(d.start ?? 0);
      const code = source.text.split('\n')[line]?.trim().slice(0, 120);
      return `${ts.flattenDiagnosticMessageText(d.messageText, ' ')} at \`${code}\``;
    });
  };
}

describe('generated OmniJS type-checks against the OmniFocus API', () => {
  const programs: Array<{ name: string; program: string }> = [];
  const unsampled: string[] = [];
  let check: (program: string) => string[];

  beforeAll(async () => {
    vi.stubEnv('SANDBOX_GUARD_ENABLED', 'false');
    check = createChecker();
    const add = (name: string, script: string): void => {
      const captured = captureBridgePrograms(script);
      if (captured.length === 0 && !NO_BRIDGE.has(name)) unsampled.push(`${name}: reached no OmniJS program`);
      for (const program of captured) programs.push({ name, program });
    };
    for (const source of await discoverScripts()) {
      if (!source.build) {
        add(source.name, fillTemplate(source));
        continue;
      }
      const samples = SAMPLE_ARGS[source.name];
      if (!samples) unsampled.push(`${source.name}: no SAMPLE_ARGS entry in tests/support/generated-scripts.ts`);
      for (const [index, args] of (samples ?? []).entries()) {
        try {
          add(source.name, await buildScriptText(source.build, args));
        } catch (error) {
          unsampled.push(`${source.name}[${index}]: ${(error as Error).message}`);
        }
      }
    }
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  it('samples every script template and builder', () => {
    expect(unsampled).toEqual([]);
    expect(programs.length).toBeGreaterThan(40);
  });

  it('uses only names and members the API export declares', () => {
    const problems = new Set(programs.flatMap(({ name, program }) => check(program).map((p) => `${name}: ${p}`)));
    expect([...problems]).toEqual([]);
  });

  it.each([
    ['a missing property', 'flattenedTasks.forEach(t => t.numberOfTasks)', /numberOfTasks/],
    ['a missing property on a helper parameter', 'function f(project) { return project.folder; }', /folder/],
    ['a missing property of a nested value', 'flattenedProjects[0].reviewInterval.unit.name', /name/],
    ['a method that does not exist', 'Task.RepetitionRule.fromString("FREQ=DAILY")', /fromString/],
    ['a missing global', 'folderNamed2("x")', /folderNamed2/],
    ['a syntax error', 'const a = ;', /Expression expected/],
  ])('reports %s', (_label, program, message) => {
    expect(check(program).join('\n')).toMatch(message);
  });
});
