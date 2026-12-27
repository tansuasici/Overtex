import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeCode } from '../src/inviteCode';
import { WAIT_FOR, clearWaiting, readProblem, readWaiting, stillLooking, writeWaiting, type Waiting } from '../src/waiting';

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIFgkwzRnszZU1AVKiUnTlzdOmYymkYRp9XWJfr0zia2';
const code = (kind: 'invite' | 'join') => encodeCode({ kind, repo: { host: 'gitlab.com', path: 'bo/paper' }, key: KEY, id: '0123456789abcdef' });

describe('waiting for a co-author', () => {
  let dir: string;
  const waiting: Waiting = { remote: 'coauthor-ada', label: 'ada/paper on GitHub', answer: code('join'), since: 1000, told: false };
  const put = (x: unknown) => fs.writeFileSync(path.join(dir, 'waiting.json'), JSON.stringify(x));

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'overtex-waiting-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('is kept with the project until it is cleared', () => {
    expect(readWaiting(dir)).toBeUndefined();
    writeWaiting(dir, waiting);
    expect(readWaiting(dir)).toEqual(waiting);
    clearWaiting(dir);
    clearWaiting(dir);
    expect(readWaiting(dir)).toBeUndefined();
  });

  it('ignores a file it did not write', () => {
    for (const bad of [null, {}, { ...waiting, remote: '--upload-pack=x' }, { ...waiting, remote: 'origin' }, { ...waiting, answer: 'x' }, { ...waiting, answer: code('invite') }]) {
      put(bad);
      expect(readWaiting(dir)).toBeUndefined();
    }
  });

  it('stops looking on its own after 30 days', () => {
    expect(stillLooking(waiting, 1000 + WAIT_FOR - 1)).toBe(true);
    expect(stillLooking(waiting, 1000 + WAIT_FOR)).toBe(false);
  });

  it('tells the expected refusal from real problems', () => {
    const tail = '\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.\n';
    expect(readProblem(`git@github.com: Permission denied (publickey).${tail}`)).toBe('waiting');
    expect(readProblem(`Host key verification failed.${tail}`)).toBe('hostkey');
    expect(readProblem(`ssh: Could not resolve hostname github.com: nodename nor servname provided${tail}`)).toBe('offline');
    expect(readProblem(`ssh: connect to host x port 22: Operation timed out${tail}`)).toBe('offline');
    expect(readProblem(`ERROR: Repository not found.${tail}`)).toBe('other');
    expect(readProblem('error: cannot run ssh: No such file or directory')).toBe('other');
  });
});
