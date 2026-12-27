import { describe, expect, it } from 'vitest';
import { readSent, withSent, withoutSent, type SentInvite } from '../src/sentInvites';

const invite = (n: number): SentInvite => ({
  id: n.toString(16).padStart(16, '0'),
  root: '/p/paper',
  dir: '/p/paper/.git/overtex',
  code: `overtex-invite:${n}`,
  since: n,
});

describe('sent invites', () => {
  it('reads back what was stored and drops anything else', () => {
    const good = invite(1);
    expect(readSent([good, null, 'x', { ...good, id: '../../x' }, { ...good, code: 'overtex-join:1' }, { ...good, since: 'now' }])).toEqual([good]);
    expect(readSent(undefined)).toEqual([]);
  });

  it('adds, replaces and removes by id, and keeps the newest hundred', () => {
    expect(withSent([invite(1)], { ...invite(1), since: 9 })).toEqual([{ ...invite(1), since: 9 }]);
    expect(withoutSent([invite(1), invite(2)], invite(1).id)).toEqual([invite(2)]);
    const many = Array.from({ length: 120 }, (_, i) => invite(i)).reduce(withSent, [] as SentInvite[]);
    expect(many).toHaveLength(100);
    expect(many[0]).toEqual(invite(20));
  });
});
