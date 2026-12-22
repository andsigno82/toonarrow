import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';

/**
 * Apple Foundation Models through the `fm` command of macOS 27 (`man fm`): the on-device model only, so nothing leaves
 * the machine. Optional and never in the request path: one model queue is shared by every app of the Mac, so a call can
 * take far longer than usual. `TOONARROW_FM` points elsewhere in tests.
 */
export const FM_BIN = process.env.TOONARROW_FM ?? '/usr/bin/fm';
const TIMEOUT_MS = 60_000;

export interface FmRequest {
  instructions: string;
  input: string;
  /** JSON schema of a structured answer (guided generation). */
  schema?: object;
}

export type FmRespond = (request: FmRequest) => Promise<string>;

interface Run {
  stdout: string;
  stderr: string;
  error: Error | null;
}

const run = (bin: string, args: string[], input: string, timeout: number): Promise<Run> =>
  new Promise((resolve) => {
    const child = execFile(bin, args, { timeout, killSignal: 'SIGKILL' }, (error, stdout, stderr) => resolve({ stdout, stderr, error }));
    // A child that fails to start or exits early closes the pipe: the callback reports it.
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });

/** One answer of the on-device model; rejects on any failure (guardrails, context size, timeout, `fm` missing). */
export async function fmRespond({ instructions, input, schema }: FmRequest, bin: string = FM_BIN, timeoutMs: number = TIMEOUT_MS): Promise<string> {
  // --model system: the user's `fm config` may set a remote default. Permissive guardrails are Apple's mode for
  // transforming given text into text; structured answers keep the default ones.
  const args = ['respond', '--model', 'system', '--no-stream', '--greedy', '--guardrails', 'permissive-content-transformations', '--instructions', instructions];
  if (schema) args.push('--schema', JSON.stringify(schema));
  const { stdout, stderr, error } = await run(bin, args, input, timeoutMs);
  if (error) throw new Error(stderr.trim() || error.message);
  return stdout.trim();
}

/** Why the on-device model cannot be used here, or `undefined` when it can. */
export async function fmUnavailable(bin: string = FM_BIN, platform: NodeJS.Platform = process.platform): Promise<string | undefined> {
  if (platform !== 'darwin' || !existsSync(bin)) return `macOS 27 or later is required (${bin})`;
  // `fm models` exits non-zero when any model is missing (Private Cloud Compute from a background process): read the
  // line of the on-device one.
  const { stdout, stderr, error } = await run(bin, ['models'], '', TIMEOUT_MS);
  if (/\u2713\s+system\b/.test(stdout)) return undefined;
  if ((error as { code?: unknown } | null)?.code === 69) return 'accept Apple\'s terms first: sudo fm license';
  return /\u2717\s+system\b.*/.exec(stdout)?.[0] ?? (stderr.trim() || error?.message || 'the on-device model is not available');
}
