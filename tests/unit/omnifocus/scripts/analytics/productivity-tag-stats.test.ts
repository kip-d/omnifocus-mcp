// tests/unit/omnifocus/scripts/analytics/productivity-tag-stats.test.ts
// tagStats was always {}: the script read tag.availableTaskCount and
// tag.remainingTaskCount, which exist in JXA but not in OmniJS.
import { describe, it, expect } from 'vitest';
import { PRODUCTIVITY_STATS_SCRIPT_V3 } from '../../../../../src/omnifocus/scripts/analytics/productivity-stats-v3.js';
import { PRODUCTIVITY_STATS_V3_SCHEMA } from '../../../../../src/omnifocus/response-schemas/analyze.js';
import { runAnalyticsScript, fakeWorkflowTask, FAKE_TASK_STATUS } from './run-analytics-script.js';

interface FakeTag {
  id: { primaryKey: string };
  name: string;
  parent: FakeTag | null;
}
let nextId = 0;
const tag = (name: string, parent: FakeTag | null = null): FakeTag => ({
  id: { primaryKey: `tag${nextId++}` },
  name,
  parent,
});

const errand = [tag('errand')];

function tagStats(includeTagStats: boolean, extraTasks: unknown[] = []): unknown {
  const parsed = runAnalyticsScript(
    PRODUCTIVITY_STATS_SCRIPT_V3,
    { period: 'week', includeProjectStats: false, includeTagStats },
    {
      flattenedTasks: [
        fakeWorkflowTask({ tags: errand }),
        fakeWorkflowTask({ tags: [...errand, tag('home')], taskStatus: FAKE_TASK_STATUS.Blocked }),
        fakeWorkflowTask({ tags: errand, taskStatus: FAKE_TASK_STATUS.Dropped }),
        fakeWorkflowTask({ tags: errand, completed: true, taskStatus: FAKE_TASK_STATUS.Completed }),
        fakeWorkflowTask({ tags: errand, project: { marker: true } }), // project root row
        ...extraTasks,
      ],
    },
  ) as { data: { tagStats: unknown } };
  expect(PRODUCTIVITY_STATS_V3_SCHEMA.safeParse(parsed).error?.issues ?? []).toEqual([]);
  return parsed.data.tagStats;
}

describe('productivity_stats tagStats', () => {
  it('counts remaining and available tasks per tag, without terminal or project-root rows', () => {
    expect(tagStats(true)).toEqual({
      errand: { available: 1, remaining: 2 },
      home: { available: 0, remaining: 1 },
    });
  });

  it('counts a tag named like a built-in object property', () => {
    const stats = tagStats(true, [fakeWorkflowTask({ tags: [tag('constructor')] })]) as object;
    expect(Object.entries(stats)).toContainEqual(['constructor', { available: 1, remaining: 1 }]);
  });

  it('keeps tags that share a name apart, by full path', () => {
    const work = tag('Online', tag('Work'));
    const play = tag('Online', tag('Play', tag('Home')));
    const stats = tagStats(true, [fakeWorkflowTask({ tags: [work, play] }), fakeWorkflowTask({ tags: [work] })]);
    expect(stats).toMatchObject({
      'Work : Online': { available: 2, remaining: 2 },
      'Home : Play : Online': { available: 1, remaining: 1 },
    });
    expect(stats).not.toHaveProperty('Online');
  });

  it('is empty when not requested', () => {
    expect(tagStats(false)).toEqual({});
  });
});
