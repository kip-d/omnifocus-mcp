import { describe, expect, it } from 'vitest';
import { describeAbnormalExit } from '../../../src/omnifocus/process-exit.js';

const message = (stderr: string): string => describeAbnormalExit(1, null, 10, 1000, stderr);

describe('describeAbnormalExit names the cause', () => {
  it('finds the execution error behind a long run of warnings', () => {
    const noise = '2027-01-01 osascript[1]: some system log warning\n'.repeat(20);
    expect(message(`${noise}script.js: execution error: Not authorized to send Apple events. (-1743)\n`)).toBe(
      'Script execution failed with code 1: execution error: Not authorized to send Apple events. (-1743)',
    );
  });

  it('otherwise gives the start of stderr, and says nothing extra when stderr is empty', () => {
    expect(message(' osascript: no such file \n')).toBe('Script execution failed with code 1: osascript: no such file');
    expect(message('x'.repeat(1000)).length).toBeLessThan(400);
    expect(message('')).toBe('Script execution failed with code 1');
  });
});
