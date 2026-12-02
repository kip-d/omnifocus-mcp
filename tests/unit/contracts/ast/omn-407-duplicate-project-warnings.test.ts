/**
 * OMN-407 (AUDIT #88): duplicate-project-name warnings are computed in the OmniJS
 * script and must survive the JXA wrapper and the strict response schemas.
 *
 * Drives the REAL generated scripts (both layers) through `vm` with stubbed OmniFocus
 * globals, so the assertions are on what the wrapper actually returns.
 */
import { describe, it, expect } from 'vitest';
import vm from 'node:vm';
import { buildListTasksScriptV4 } from '../../../../src/omnifocus/scripts/tasks/list-tasks-ast.js';
import { buildFilteredTasksScript, buildTaskCountScript } from '../../../../src/contracts/ast/script-builder.js';
import { QueryCompiler } from '../../../../src/tools/unified/compilers/QueryCompiler.js';
import type { ReadInput } from '../../../../src/tools/unified/schemas/read-schema.js';
import { TaskListMetadataSchema, CountResultSchema } from '../../../../src/omnifocus/response-schemas/read.js';

const Status = { Active: 'Active', Done: 'Done', Dropped: 'Dropped', OnHold: 'OnHold' };

// Real OmniJS API: a Folder's parent is `folder.parent`; only a Project has `parentFolder`.
// The stub deliberately gives Folder NO `parentFolder` key.
interface StubFolder {
  name: string;
  parent: StubFolder | null;
}
const folder = (name: string, parent: StubFolder | null = null): StubFolder => ({ name, parent });

const project = (id: string, name: string, parentFolder: StubFolder | null = null, status = Status.Active) => ({
  id: { primaryKey: id },
  name,
  status,
  parentFolder,
});

function task(id: string, containingProject: unknown) {
  return {
    id: { primaryKey: id },
    name: `task ${id}`,
    completed: false,
    flagged: false,
    taskStatus: 'Available',
    containingProject,
    tags: [],
    project: null,
    inInbox: false,
  };
}

function run(script: string, projects: ReturnType<typeof project>[], tasks: ReturnType<typeof task>[]) {
  const sandbox: Record<string, unknown> = {
    flattenedTasks: tasks,
    inbox: [],
    flattenedProjects: projects,
    Project: {
      Status,
      byIdentifier: (id: string) => projects.find((p) => p.id.primaryKey === id) ?? null,
    },
    Task: { Status: { Dropped: 'Dropped', Available: 'Available', Blocked: 'Blocked' } },
    JSON,
    Date,
    Application: () => ({
      evaluateJavascript: (src: string) => vm.runInNewContext(src, sandbox) as string,
    }),
  };
  return JSON.parse(vm.runInNewContext(script, sandbox) as string) as Record<string, any>;
}

const work = folder('Work');
const home = folder('Home', folder('Personal'));
const misc1 = project('p1', 'Miscellaneous', work);
const misc2 = project('p2', 'Miscellaneous', home);
const unique = project('p3', 'Unique One');
const tasks = [task('t1', misc1), task('t2', misc2), task('t3', unique)];
const all = [misc1, misc2, unique];

describe('OMN-407: duplicate project-name warnings (list path)', () => {
  for (const sort of [undefined, [{ field: 'name' as const, direction: 'asc' as const }]]) {
    const label = sort ? 'sorted' : 'unsorted';

    it(`wrapper surfaces warnings + duplicateProjects in metadata (${label})`, () => {
      const script = buildListTasksScriptV4({ filter: { project: 'Miscellaneous' }, fields: ['id'], sort });
      const out = run(script, all, tasks);
      expect(out.error).toBeUndefined();
      expect(out.metadata.warnings).toHaveLength(1);
      expect(out.metadata.warnings[0]).toBe(
        'Multiple projects named "Miscellaneous" found (2 total). The filter uses the first match only. Use project ID to target a specific one.',
      );
      expect(out.metadata.duplicateProjects).toEqual([
        { id: 'p1', name: 'Miscellaneous', folderPath: 'Work' },
        { id: 'p2', name: 'Miscellaneous', folderPath: 'Personal/Home' },
      ]);
      // The strict schema the read tool validates against accepts the keys.
      expect(TaskListMetadataSchema.safeParse(out.metadata).success).toBe(true);
      // Behaviour unchanged: rows still come from the first match only.
      expect(out.tasks.map((t: { id: string }) => t.id)).toEqual(['t1']);
    });

    it(`both keys are ABSENT when the name is unique (${label})`, () => {
      const script = buildListTasksScriptV4({ filter: { project: 'Unique One' }, fields: ['id'], sort });
      const out = run(script, all, tasks);
      expect('warnings' in out.metadata).toBe(false);
      expect('duplicateProjects' in out.metadata).toBe(false);
      expect(TaskListMetadataSchema.safeParse(out.metadata).success).toBe(true);
    });
  }

  it('keys are absent with no project filter at all', () => {
    const out = run(buildListTasksScriptV4({ filter: {}, fields: ['id'] }), all, tasks);
    expect('warnings' in out.metadata).toBe(false);
    expect('duplicateProjects' in out.metadata).toBe(false);
  });

  it('dead same-named projects do not trigger the warning (live pool only)', () => {
    const dead = project('p9', 'Solo', null, Status.Dropped);
    const live = project('p8', 'Solo');
    const out = run(buildListTasksScriptV4({ filter: { project: 'Solo' }, fields: ['id'] }), [dead, live], []);
    expect('warnings' in out.metadata).toBe(false);
  });

  it('a project id lookup never warns', () => {
    const out = run(buildListTasksScriptV4({ filter: { projectId: 'p1' }, fields: ['id'] }), all, tasks);
    expect('warnings' in out.metadata).toBe(false);
  });
});

describe('OMN-407: folderPath distinguishes same-named projects (nested folders)', () => {
  it('Personal/Home vs Work/Home yield full, different paths (same form as the projects script)', () => {
    const a = project('pa', 'Misc', folder('Home', folder('Personal')));
    const b = project('pb', 'Misc', folder('Home', folder('Work')));
    const out = run(
      buildListTasksScriptV4({ filter: { project: 'Misc' }, fields: ['id'] }),
      [a, b],
      [task('ta', a), task('tb', b)],
    );
    expect(out.metadata.duplicateProjects.map((d: { folderPath: string }) => d.folderPath)).toEqual([
      'Personal/Home',
      'Work/Home',
    ]);
  });

  it('a top-level project in an ambiguous set has folderPath null', () => {
    const a = project('pa', 'Misc');
    const b = project('pb', 'Misc', folder('Work'));
    const out = run(buildListTasksScriptV4({ filter: { project: 'Misc' }, fields: ['id'] }), [a, b], []);
    expect(out.metadata.duplicateProjects[0].folderPath).toBeNull();
    expect(out.metadata.duplicateProjects[1].folderPath).toBe('Work');
  });

  it('duplicateProjects[0] is the project whose rows were returned', () => {
    const a = project('pa', 'Misc', folder('X'));
    const b = project('pb', 'Misc', folder('Y'));
    const out = run(
      buildListTasksScriptV4({ filter: { project: 'Misc' }, fields: ['id'] }),
      [a, b],
      [task('ta', a), task('tb', b)],
    );
    expect(out.metadata.duplicateProjects[0].id).toBe('pa');
    expect(out.tasks.map((t: { id: string }) => t.id)).toEqual(['ta']);
  });
});

describe('OMN-407: duplicate project-name warnings (emitted script text)', () => {
  it('emits warnings only when non-empty and collects the folder path of each match', () => {
    const { script } = buildFilteredTasksScript({ project: 'Miscellaneous' }, { limit: 10 });
    expect(script).toContain('warnings: __warnings.length > 0 ? __warnings : undefined');
    expect(script).toContain('duplicateProjects: __duplicateProjects.length > 0 ? __duplicateProjects : undefined');
    expect(script).toContain('folderPath');
  });

  it('count script embeds the warning assembly and emits both keys conditionally', () => {
    const { script } = buildTaskCountScript({ project: 'Miscellaneous' });
    expect(script).toContain('__warnings');
    expect(script).toContain('warnings: __warnings.length > 0 ? __warnings : undefined');
    expect(script).toContain('duplicateProjects: __duplicateProjects.length > 0 ? __duplicateProjects : undefined');
  });

  it('count script has no warning assembly without a project filter', () => {
    const { script } = buildTaskCountScript({ flagged: true });
    expect(script).not.toContain('__warnings');
  });
});

describe('OMN-407: duplicate project-name warnings (count path)', () => {
  it('count result carries warnings + duplicateProjects and passes CountResultSchema', () => {
    const out = run(buildTaskCountScript({ project: 'Miscellaneous' }).script, all, tasks);
    expect(out.error).toBeUndefined();
    expect(out.count).toBe(1);
    expect(out.warnings[0]).toBe(
      'Multiple projects named "Miscellaneous" found (2 total). The filter uses the first match only. Use project ID to target a specific one.',
    );
    expect(out.duplicateProjects).toHaveLength(2);
    expect(CountResultSchema.safeParse(out).success).toBe(true);
  });

  it('count result omits both keys for a unique name', () => {
    const out = run(buildTaskCountScript({ project: 'Unique One' }).script, all, tasks);
    expect('warnings' in out).toBe(false);
    expect('duplicateProjects' in out).toBe(false);
    expect(CountResultSchema.safeParse(out).success).toBe(true);
  });
});

// Project filters that are NOT the single top-level one: each `project` comparison gets its own
// `__projectTarget_N`, and every target must be checked, named from its own matches.
describe('OMN-407: project filters inside OR branches', () => {
  const sentence = (name: string, n: number) =>
    `Multiple projects named "${name}" found (${n} total). The filter uses the first match only. Use project ID to target a specific one.`;
  const someday = project('p4', 'Someday/Maybe');
  const misc3 = project('p5', 'Miscellaneous');
  const dbl = [project('d1', 'Dup', folder('A')), project('d2', 'Dup', folder('B'))];
  const projects = [...all, someday, misc3, ...dbl];
  const entry = (p: ReturnType<typeof project>) => ({
    id: p.id.primaryKey,
    name: p.name,
    folderPath: p.parentFolder ? (p.parentFolder as StubFolder).name : null,
  });
  const miscGroup = [misc1, misc2, misc3].map((p) => ({
    id: p.id.primaryKey,
    name: p.name,
    folderPath: p === misc1 ? 'Work' : p === misc2 ? 'Personal/Home' : null,
  }));
  const dupGroup = dbl.map(entry);

  const listOut = (filter: Record<string, unknown>) =>
    run(buildListTasksScriptV4({ filter, fields: ['id'] }), projects, []);
  const countOut = (filter: Record<string, unknown>) => run(buildTaskCountScript(filter).script, projects, []);

  const cases: Array<[string, Record<string, unknown>, string[], unknown[]]> = [
    [
      'ambiguous name in an OR branch beside a non-project branch (name never empty)',
      { orBranches: [{ project: 'Miscellaneous' }, { flagged: true }] },
      [sentence('Miscellaneous', 3)],
      miscGroup,
    ],
    [
      'unique name first, ambiguous name second',
      { orBranches: [{ project: 'Someday/Maybe' }, { project: 'Miscellaneous' }] },
      [sentence('Miscellaneous', 3)],
      miscGroup,
    ],
    [
      'two different ambiguous names: two warnings, groups in target order',
      { orBranches: [{ project: 'Miscellaneous' }, { project: 'Dup' }] },
      [sentence('Miscellaneous', 3), sentence('Dup', 2)],
      [...miscGroup, ...dupGroup],
    ],
    [
      'the same ambiguous name in two OR branches: one warning, no repeated entries',
      { orBranches: [{ project: 'Miscellaneous' }, { project: 'Miscellaneous', flagged: true }] },
      [sentence('Miscellaneous', 3)],
      miscGroup,
    ],
  ];

  for (const [label, filter, warnings, dupes] of cases) {
    it(`list: ${label}`, () => {
      const out = listOut(filter);
      expect(out.error).toBeUndefined();
      expect(out.metadata.warnings).toEqual(warnings);
      expect(out.metadata.duplicateProjects).toEqual(dupes);
      expect(TaskListMetadataSchema.safeParse(out.metadata).success).toBe(true);
    });
  }

  for (const [label, filter, warnings, dupes] of cases.slice(0, 2)) {
    it(`count: ${label}`, () => {
      const out = countOut(filter);
      expect(out.error).toBeUndefined();
      expect(out.warnings).toEqual(warnings);
      expect(out.duplicateProjects).toEqual(dupes);
      expect(CountResultSchema.safeParse(out).success).toBe(true);
    });
  }

  it('an OR of unique names warns about nothing', () => {
    const out = listOut({ orBranches: [{ project: 'Someday/Maybe' }, { project: 'Unique One' }] });
    expect('warnings' in out.metadata).toBe(false);
    expect('duplicateProjects' in out.metadata).toBe(false);
  });
});

// End to end: the client's `filters.OR` goes through QueryCompiler (which rewrites it to orBranches)
// into the real generated list and count scripts.
describe('OMN-407: filters.OR through QueryCompiler into the generated scripts', () => {
  const sentence = (name: string, n: number) =>
    `Multiple projects named "${name}" found (${n} total). The filter uses the first match only. Use project ID to target a specific one.`;
  const m1 = project('p1', 'Miscellaneous', folder('Work'));
  const m2 = project('p2', 'Miscellaneous', folder('Home', folder('Personal')));
  const u = project('p3', 'Unique One');
  const projs = [m1, m2, u];
  const group = [
    { id: 'p1', name: 'Miscellaneous', folderPath: 'Work' },
    { id: 'p2', name: 'Miscellaneous', folderPath: 'Personal/Home' },
  ];
  const compileFilters = (filters: Record<string, unknown>, countOnly = false) => {
    const input: ReadInput = {
      query: { type: 'tasks', filters, ...(countOnly ? { countOnly: true } : {}) },
    } as ReadInput;
    const compiled = new QueryCompiler().compile(input);
    if (compiled.type !== 'tasks') throw new Error('expected a tasks query');
    return compiled.filters;
  };
  const taskRows = [task('t1', m1), task('t2', m2), task('t3', u)];

  const shapes: Array<[string, Record<string, unknown>]> = [
    ['unique first, ambiguous second', { OR: [{ project: 'Unique One' }, { project: 'Miscellaneous' }] }],
    ['ambiguous beside a non-project branch', { OR: [{ project: 'Miscellaneous' }, { flagged: true }] }],
  ];
  for (const [label, filters] of shapes) {
    it(`list: ${label}`, () => {
      const out = run(buildListTasksScriptV4({ filter: compileFilters(filters), fields: ['id'] }), projs, taskRows);
      expect(out.metadata.warnings).toEqual([sentence('Miscellaneous', 2)]);
      expect(out.metadata.duplicateProjects).toEqual(group);
    });
    it(`count: ${label}`, () => {
      const out = run(buildTaskCountScript(compileFilters(filters, true)).script, projs, taskRows);
      expect(out.warnings).toEqual([sentence('Miscellaneous', 2)]);
      expect(out.duplicateProjects).toEqual(group);
    });
  }
});
