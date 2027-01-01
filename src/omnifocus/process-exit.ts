const MAX_CAUSE_LENGTH = 300;

/**
 * OMN-359: message for an osascript child that closed abnormally.
 *
 * `spawn({ timeout })` kills the child with SIGTERM, and `close` then fires
 * with `(code: null, signal: 'SIGTERM')`. Reporting that as "failed with code
 * null" hid the timeout, so categorizeError never produced SCRIPT_TIMEOUT.
 * A signal can also come from outside (e.g. server shutdown), so a kill only
 * counts as a timeout once the timeout has actually elapsed.
 *
 * osascript puts the reason ("Not authorized to send Apple events…") on stderr,
 * after any system log warnings, so start at its "execution error:" when there is one.
 * It belongs in the message: batch, bulk delete and the analyses pass only that on.
 */
export function describeAbnormalExit(
  code: number | null,
  signal: string | null,
  elapsedMs: number,
  timeoutMs: number,
  stderr: string,
): string {
  if (signal) {
    return elapsedMs >= timeoutMs
      ? `Script timed out after ${timeoutMs}ms (signal ${signal})`
      : `Script terminated by signal ${signal} after ${elapsedMs}ms`;
  }
  const reasonAt = Math.max(0, stderr.indexOf('execution error:'));
  const cause = stderr.slice(reasonAt).trim().slice(0, MAX_CAUSE_LENGTH);
  const message = `Script execution failed with code ${code}`;
  return cause ? `${message}: ${cause}` : message;
}
