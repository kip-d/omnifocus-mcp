import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  GuidedReviewPrompt,
  QUEUES_BY_MODE,
  READ_ONLY_INSIGHTS_BY_MODE,
  DECISION_OUTCOMES,
} from '../../../src/prompts/gtd/GuidedReviewPrompt.js';
import { KNOWN_PATTERNS } from '../../../src/tools/unified/OmniFocusAnalyzeTool.js';

// Queues that are NOT pattern_analysis detectors (fetched via separate calls).
const NON_DETECTOR_QUEUES = ['productivity_check'];
import { PromptArgumentError } from '../../../src/prompts/base.js';

const textOf = (p: GuidedReviewPrompt, args: Record<string, unknown>) =>
  p
    .generateMessages(args)
    .map((m) => (m.content.type === 'text' ? m.content.text : ''))
    .join('\n');

describe('GuidedReviewPrompt', () => {
  const prompt = new GuidedReviewPrompt();

  it('is named guided_review and takes only an optional mode argument', () => {
    expect(prompt.name).toBe('guided_review');
    expect(prompt.arguments).toEqual([
      { name: 'mode', description: expect.stringContaining('quick'), required: false },
    ]);
  });

  it('defaults to quick mode and lists the quick queues in order', () => {
    const text = textOf(prompt, {});
    expect(text).toContain('Mode: quick');
    const order = QUEUES_BY_MODE.quick.map((q) => text.indexOf(q));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(text).not.toContain('clarify_candidates');
  });

  it('standard and deep are supersets in the spec order', () => {
    expect(QUEUES_BY_MODE.standard.slice(0, 3)).toEqual(QUEUES_BY_MODE.quick);
    expect(QUEUES_BY_MODE.deep.slice(0, QUEUES_BY_MODE.standard.length)).toEqual(QUEUES_BY_MODE.standard);
    expect(QUEUES_BY_MODE.deep).toEqual([
      'missing_next_actions',
      'deadline_health',
      'waiting_for',
      'dormant_projects',
      'onhold_reactivation',
      'sequential_blocked_far',
      'wip_limits',
      'clarify_candidates',
      'review_gaps',
      'productivity_check',
    ]);
  });

  it('rejects an unknown mode loudly with a PromptArgumentError so the MCP layer maps it to InvalidParams', () => {
    expect(() => prompt.generateMessages({ mode: 'weekly' })).toThrow(PromptArgumentError);
    expect(() => prompt.generateMessages({ mode: 'weekly' })).toThrow(/mode must be one of quick, standard, deep/);
  });

  it('excludes non-detector queues from the pattern_analysis insights array but keeps them in Queue order', () => {
    for (const mode of ['standard', 'deep'] as const) {
      const text = textOf(prompt, { mode });
      const match = text.match(/insights: (\[.*?\])/);
      expect(match).not.toBeNull();
      const insights = JSON.parse(match![1]);
      expect(insights).not.toContain('productivity_check');
      expect(insights).toContain('onhold_reactivation');
      expect(insights).toContain('sequential_blocked_far');

      const queueOrderLine = text.split('\n').find((l) => l.startsWith('Queue order:'));
      if (mode === 'deep') {
        expect(queueOrderLine).toContain('productivity_check');
      }
    }
  });

  it('states the fixed decision-outcome vocabulary and that nothing scans task text', () => {
    const text = textOf(prompt, { mode: 'deep' });
    for (const o of DECISION_OUTCOMES) expect(text).toContain(`\`${o}\``);
    expect(DECISION_OUTCOMES).toEqual(['define', 'hold', 'handoff', 'drop', 'done', 'skip']);
    expect(text).toMatch(/output vocabulary/i);
    expect(text).toMatch(/one (item|decision) at a time/i);
    expect(text).toContain('GTD/Review Log.md');
  });
});

// OMN-426: PR #322 removed bunching from deadline_health, the only place a
// guided review received it. due_date_bunching is requested in the same call
// and read, never walked: a bunched date is not a task or a project, so no
// decision outcome applies to it.
describe('due_date_bunching is requested and read, not walked (OMN-426)', () => {
  const prompt = new GuidedReviewPrompt();
  const insightsOf = (mode: string): string[] => {
    const match = textOf(prompt, { mode }).match(/insights: (\[.*?\])/);
    expect(match).not.toBeNull();
    return JSON.parse(match![1]) as string[];
  };
  const queueOrderLineOf = (mode: string) =>
    textOf(prompt, { mode })
      .split('\n')
      .find((l) => l.startsWith('Queue order:'));

  it.each(['standard', 'deep'])('%s requests it in the one pattern_analysis call', (mode) => {
    expect(insightsOf(mode)).toContain('due_date_bunching');
    expect(textOf(prompt, { mode }).match(/type: "pattern_analysis"/g)).toHaveLength(1);
  });

  it.each(['standard', 'deep'])('%s keeps it out of the walked queue order', (mode) => {
    expect(queueOrderLineOf(mode)).toBeDefined();
    expect(queueOrderLineOf(mode)).not.toContain('due_date_bunching');
    expect(QUEUES_BY_MODE[mode as 'standard' | 'deep']).not.toContain('due_date_bunching');
  });

  it.each(['standard', 'deep'])('%s says where the result lives and that it takes no outcome', (mode) => {
    const text = textOf(prompt, { mode });
    expect(text).toContain('data.due_date_bunching.items.bunched_dates[]');
    expect(text).toContain('{date, taskCount, projects}');
    expect(text).toMatch(/After the deadline_health queue/);
    expect(text).toMatch(/not a decision item/);
    expect(text).toMatch(/more than 8/);
    // The detector counts every incomplete task with a due date, so a bunched day can be in the past.
    expect(text).toMatch(/date in the past means those tasks are overdue together/);
  });

  it('quick neither requests nor mentions it', () => {
    expect(insightsOf('quick')).toEqual(['missing_next_actions', 'deadline_health', 'waiting_for']);
    expect(textOf(prompt, { mode: 'quick' })).not.toContain('due_date_bunching');
    expect(READ_ONLY_INSIGHTS_BY_MODE.quick).toEqual([]);
  });

  it('the walked queues keep their position at the head of the insights array', () => {
    const standard = insightsOf('standard');
    expect(standard.slice(0, QUEUES_BY_MODE.standard.length)).toEqual(QUEUES_BY_MODE.standard);
  });

  it('the canonical skill reference requests and documents the same insight', () => {
    // Whitespace-normalized: the reference is prose that prettier rewraps.
    const reference = readFileSync(
      resolve(__dirname, '../../../docs/skills/omnifocus-assistant/references/workflow-guided-review.md'),
      'utf8',
    ).replace(/\s+/g, ' ');
    const fetchBlock = reference.slice(reference.indexOf('## Step 1'), reference.indexOf('Where each queue'));
    expect(fetchBlock).toContain('"due_date_bunching"');
    expect(reference).toContain('data.due_date_bunching.items.bunched_dates[]');
    expect(reference).toMatch(/not a decision item/);
    expect(reference).toMatch(/date in the past means those tasks are overdue together/);
  });
});

describe('detector vocabulary drift guard (OMN-313 high-gate finding 3)', () => {
  it('every detector name in QUEUES_BY_MODE exists in the analyze tool KNOWN_PATTERNS', () => {
    // The retired next_actions -> clarify_candidates rename once broke callers
    // silently; this turns the next rename into a red test instead.
    for (const queues of Object.values(QUEUES_BY_MODE)) {
      for (const q of queues) {
        if (NON_DETECTOR_QUEUES.includes(q)) continue;
        expect(KNOWN_PATTERNS).toContain(q);
      }
    }
  });

  it('every read-only insight name exists in KNOWN_PATTERNS (OMN-426)', () => {
    for (const insights of Object.values(READ_ONLY_INSIGHTS_BY_MODE)) {
      for (const name of insights) expect(KNOWN_PATTERNS).toContain(name);
    }
  });
});
