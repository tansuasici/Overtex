// A project that entered an invite code waits until the co-author enters the answer code: only then can
// it read their copy. What it waits for is kept in the project's .git/overtex/waiting.json (no secret:
// a remote name and the answer code, which holds an address and a public key), so that any window that
// opens the project can go on, and the answer code can be copied again. No vscode import: unit tested.
import * as fs from 'fs';
import * as path from 'path';
import { parseCode } from './inviteCode';

export interface Waiting {
  /** The co-author remote that cannot be read yet. */
  remote: string;
  /** What to call their copy: "ada/paper on GitHub". */
  label: string;
  /** The answer code to send back. */
  answer: string;
  /** When the invite was entered (ms). */
  since: number;
  /** Whether you were told what happens next. */
  told: boolean;
}

/** After this long Overtex stops looking on its own; Check Now still works. */
export const WAIT_FOR = 30 * 24 * 60 * 60_000;

const FILE = 'waiting.json';

export function readWaiting(dir: string): Waiting | undefined {
  try {
    const w = JSON.parse(fs.readFileSync(path.join(dir, FILE), 'utf8'));
    if (typeof w?.remote !== 'string' || !/^coauthor[a-z0-9-]*$/.test(w.remote) || typeof w.label !== 'string' || typeof w.answer !== 'string') {
      return undefined;
    }
    if (parseCode(w.answer).kind !== 'join') {
      return undefined;
    }
    return { remote: w.remote, label: w.label, answer: w.answer, since: Number.isFinite(w.since) ? w.since : 0, told: w.told === true };
  } catch {
    return undefined;
  }
}

export function writeWaiting(dir: string, w: Waiting): void {
  fs.writeFileSync(path.join(dir, FILE), JSON.stringify(w) + '\n');
}

export function clearWaiting(dir: string): void {
  fs.rmSync(path.join(dir, FILE), { force: true });
}

/** Whether Overtex should still look on its own. */
export function stillLooking(w: Waiting, now: number): boolean {
  return now - w.since < WAIT_FOR;
}

/**
 * Why a co-author's copy could not be read, from what git and ssh printed. `waiting` is the expected one:
 * the server does not know the project's key until the co-author enters the answer code.
 */
export type ReadProblem = 'waiting' | 'offline' | 'hostkey' | 'other';

export function readProblem(stderr: string): ReadProblem {
  if (/host key verification failed|remote host identification has changed|no matching host key/i.test(stderr)) {
    return 'hostkey';
  }
  if (/could not resolve|timed? ?out|network is (?:unreachable|down)|no route to host|connection (?:refused|reset|closed)/i.test(stderr)) {
    return 'offline';
  }
  return /permission denied \(/i.test(stderr) ? 'waiting' : 'other';
}
