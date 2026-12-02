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
      expect(out.metadata.warnings[0]).toContain('Multiple projects named Miscellaneous found (2 total)');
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
    expect(out.warnings[0]).toContain('Multiple projects named Miscellaneous found (2 total)');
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
