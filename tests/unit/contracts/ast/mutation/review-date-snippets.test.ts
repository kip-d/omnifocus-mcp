// tests/unit/contracts/ast/mutation/review-date-snippets.test.ts
// OMN-249 — the two next-review-date snippets (mark_reviewed's typed-instance
// reader and set_schedule's raw-spec reader) share ONE arithmetic body. A
// future date-math fix (month-end clamping, leap years) lands once; these
// parity tests fail if the paths ever diverge again.
import vm from 'node:vm';
import { describe, it, expect } from 'vitest';
import { collectSnippets } from '../../../../../src/contracts/ast/mutation/snippets.js';
import {
  buildMarkProjectReviewedProgram,
  buildSetReviewScheduleProgram,
  emitProgram,
} from '../../../../../src/contracts/ast/mutation/index.js';

/** Load both adapters (and their deps) into one vm context. */
function loadSnippets(): Record<string, (...args: unknown[]) => unknown> {
  const src = collectSnippets(['calculateNextReviewDate', 'calculateNextReviewFromSpec']);
  const ctx: Record<string, unknown> = {};
  vm.runInNewContext(
    `${src}\nthis.calculateNextReviewDate = calculateNextReviewDate;\nthis.calculateNextReviewFromSpec = calculateNextReviewFromSpec;`,
    ctx,
  );
  return ctx as Record<string, (...args: unknown[]) => unknown>;
}

const BASE = '2026-07-01T12:00:00.000Z';

describe('OMN-249 — next-review-date path parity (typed instance vs raw spec)', () => {
  const CASES: Array<{ typedUnit: string; specUnit: string; steps: number; expected: string }> = [
    { typedUnit: 'days', specUnit: 'day', steps: 10, expected: '2026-07-11T12:00:00.000Z' },
    { typedUnit: 'weeks', specUnit: 'week', steps: 3, expected: '2026-07-22T12:00:00.000Z' },
    { typedUnit: 'months', specUnit: 'month', steps: 2, expected: '2026-09-01T12:00:00.000Z' },
    { typedUnit: 'years', specUnit: 'year', steps: 1, expected: '2027-07-01T12:00:00.000Z' },
  ];

  for (const c of CASES) {
    it(`${c.typedUnit}/${c.steps}: both paths produce the same date`, () => {
      const fns = loadSnippets();
      const viaTyped = fns.calculateNextReviewDate({ unit: c.typedUnit, steps: c.steps }, BASE) as Date;
      const viaSpec = fns.calculateNextReviewFromSpec({ unit: c.specUnit, steps: c.steps }, BASE) as Date;
      expect(viaTyped.toISOString()).toBe(c.expected);
      expect(viaSpec.toISOString()).toBe(c.expected);
    });
  }

  it.each([
    ['Jan 31 + 1 month', 'month', 1, [2027, 0, 31], [2027, 1, 28]],
    ['Jan 31 + 1 month in a leap year', 'month', 1, [2028, 0, 31], [2028, 1, 29]],
    ['Aug 31 + 1 month', 'month', 1, [2027, 7, 31], [2027, 8, 30]],
    ['Dec 31 + 2 months', 'month', 2, [2026, 11, 31], [2027, 1, 28]],
    ['Jan 31 + 2 months', 'month', 2, [2027, 0, 31], [2027, 2, 31]],
    ['Feb 29 + 1 year', 'year', 1, [2028, 1, 29], [2029, 1, 28]],
  ] as const)('%s stays in the target month on BOTH paths', (_name, unit, steps, from, to) => {
    const fns = loadSnippets();
    const base = new Date(from[0], from[1], from[2], 12).toISOString();
    const expected = new Date(to[0], to[1], to[2], 12).toISOString();
    expect((fns.calculateNextReviewDate({ unit: `${unit}s`, steps }, base) as Date).toISOString()).toBe(expected);
    expect((fns.calculateNextReviewFromSpec({ unit, steps }, base) as Date).toISOString()).toBe(expected);
  });

  it('unknown units fall back to weekly on BOTH paths (legacy default)', () => {
    const fns = loadSnippets();
    const viaTyped = fns.calculateNextReviewDate({ unit: 'fortnights', steps: 2 }, BASE) as Date;
    const viaSpec = fns.calculateNextReviewFromSpec({ unit: 'fortnights', steps: 2 }, BASE) as Date;
    expect(viaTyped.toISOString()).toBe('2026-07-15T12:00:00.000Z');
    expect(viaSpec.toISOString()).toBe(viaTyped.toISOString());
  });

  it('null typed interval still returns null (mark_reviewed adapter guard)', () => {
    const fns = loadSnippets();
    expect(fns.calculateNextReviewDate(null, BASE)).toBeNull();
  });

  it('spec path without a base date still computes from now (set_schedule adapter guard)', () => {
    const fns = loadSnippets();
    // The snippet advances by calendar days (setDate), so on a DST day "+1 day"
    // is 23 or 25 hours, not 24. Compute the bound the same way.
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const d = fns.calculateNextReviewFromSpec({ unit: 'day', steps: 1 }, null) as Date;
    expect(d.getTime()).toBeGreaterThanOrEqual(tomorrow.getTime() - 5000);
  });
});

describe('OMN-249 — ONE shared arithmetic body', () => {
  /**
   * Extract the full emitted text of a named function via brace counting.
   * Containment/occurrence pins alone can't catch a variant arithmetic block
   * reintroduced at one call site (gate finding, 2026-07-07) — only comparing
   * the emitted bodies byte-for-byte proves both programs carry the SAME math.
   */
  function extractFunction(program: string, name: string): string {
    const start = program.indexOf(`function ${name}(`);
    expect(start).toBeGreaterThan(-1);
    let i = program.indexOf('{', start);
    let depth = 0;
    do {
      const ch = program[i];
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      i++;
    } while (depth > 0 && i < program.length);
    return program.slice(start, i);
  }

  it('both emitted programs carry a byte-identical advanceDateByReviewUnit body, exactly once each', () => {
    const markReviewed = emitProgram(
      buildMarkProjectReviewedProgram({ projectId: 'p1', reviewDate: BASE, updateNextReviewDate: true }),
    );
    const setSchedule = emitProgram(
      buildSetReviewScheduleProgram({
        projectIds: ['p1'],
        reviewInterval: { unit: 'week', steps: 1 },
        nextReviewDate: null,
      }),
    );

    for (const program of [markReviewed, setSchedule]) {
      // Exactly one definition per program — no shadow copy anywhere else.
      const first = program.indexOf('function advanceDateByReviewUnit(');
      expect(first).toBeGreaterThan(-1);
      expect(program.indexOf('function advanceDateByReviewUnit(', first + 1)).toBe(-1);
      // No stray date arithmetic outside the shared body: every setFullYear/
      // setMonth/setDate mutation lives inside the extracted function.
      const body = extractFunction(program, 'advanceDateByReviewUnit');
      const outside = program.replace(body, '');
      expect(outside).not.toMatch(/set(?:FullYear|Month|Date|Hours)\(/);
    }

    // The load-bearing pin: the two call sites emit the SAME arithmetic.
    expect(extractFunction(markReviewed, 'advanceDateByReviewUnit')).toBe(
      extractFunction(setSchedule, 'advanceDateByReviewUnit'),
    );
  });
});
