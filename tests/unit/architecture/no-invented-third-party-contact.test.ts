// OMN-409 (AUDIT #90): src/ must not invent support contacts or documentation links at
// omnifocus.com, a domain the Omni Group owns. Scans src/ only, so this file may name the domain.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { categorizeError } from '../../../src/utils/error-taxonomy.js';
import { classifyErrorWithContext } from '../../../src/utils/error-recovery.js';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../src');

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

describe('no invented third-party contact (OMN-409)', () => {
  it('no file under src/ mentions omnifocus.com', () => {
    const hits = walk(SRC).filter((f) => /omnifocus\.com/i.test(readFileSync(f, 'utf8')));
    expect(hits.map((f) => path.relative(SRC, f))).toEqual([]);
  });

  it('taxonomy internal-error branch returns no support_contact and no documentation link', () => {
    const result = categorizeError(new Error('something unclassifiable xyzzy'), 'test_op');
    expect(result.errorType).toBe('INTERNAL_ERROR');
    expect(result.support_contact).toBeUndefined();
    expect(result.related_documentation ?? []).toEqual([]);
    expect(result.recovery).toContain('Check that OmniFocus is running and responsive');
  });

  it('permission branch of classifyErrorWithContext returns no documentation link', () => {
    const ctx = classifyErrorWithContext(new Error('Not authorized: permission denied (-1743)'), 'test_op');
    expect(ctx.related_documentation ?? []).toEqual([]);
    expect(ctx.support_contact).toBeUndefined();
    expect(ctx.recovery_suggestions).toContain('Grant OmniFocus automation permissions in System Settings');
  });
});
