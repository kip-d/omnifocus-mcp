/**
 * A date-only reviewDate is a LOCAL day. Read as UTC midnight it is the evening before, west of
 * Greenwich, and the next review date is then counted from the wrong day.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { callTool, fakeOmniFocus, useRealScriptExecution } from '../../../support/fake-omnifocus.js';

vi.mock('node:child_process', async () => (await import('../../../support/fake-omnifocus.js')).childProcessMock());

import { OmniFocusAnalyzeTool } from '../../../../src/tools/unified/OmniFocusAnalyzeTool.js';

const noon = new Date(2027, 2, 1, 12).toISOString();

describe.each([
  ['mark_reviewed, one project', { operation: 'mark_reviewed', projectId: 'x' }],
  ['mark_reviewed, several projects', { operation: 'mark_reviewed', projectIds: ['x', 'y'] }],
  ['set_schedule', { operation: 'set_schedule', projectId: 'x' }],
])('%s', (_name, params) => {
  beforeAll(useRealScriptExecution);

  it.each([
    ['a date alone is noon that day, local time', '2027-03-01', noon],
    ['a local date and time is that time', '2027-03-01 12:00', noon],
    ['an instant is unchanged', '2027-03-01T01:30:00.000Z', '2027-03-01T01:30:00.000Z'],
  ])('%s', async (_case, reviewDate, sent) => {
    fakeOmniFocus.failWith('stop here');
    const { scripts } = await callTool(OmniFocusAnalyzeTool, {
      analysis: { type: 'manage_reviews', params: { ...params, reviewDate } },
    });
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toContain(sent);
  });
});
