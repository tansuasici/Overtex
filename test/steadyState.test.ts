import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SteadyState } from '../src/steadyState';

function memento() {
  let store: Record<string, unknown> = {};
  return {
    get: <T>(k: string) => store[k] as T | undefined,
    update: async (k: string, v: unknown) => {
      store[k] = v;
    },
    /** What VS Code does when old news arrives late: the whole store goes back. */
    goBackTo: (old: Record<string, unknown>) => {
      store = { ...old };
    },
  };
}

describe('SteadyState', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('keeps what was just written when an older value comes back, and writes it again', async () => {
    const m = memento();
    const s = new SteadyState(m, 1000);
    await s.update('list', ['a']);
    await s.update('list', []);
    m.goBackTo({ list: ['a'] });
    expect(s.get('list')).toEqual([]);
    vi.advanceTimersByTime(1000);
    expect(m.get('list')).toEqual([]);
  });

  it('takes what another window wrote later', async () => {
    const m = memento();
    const s = new SteadyState(m, 1000);
    await s.update('list', ['a']);
    vi.advanceTimersByTime(1000);
    await m.update('list', ['b']);
    expect(s.get('list')).toEqual(['b']);
  });

  it('gives copies, so that changing one does not change what is stored', async () => {
    const m = memento();
    const s = new SteadyState(m, 1000);
    await s.update('x', { pending: [1] });
    s.get<{ pending: number[] }>('x')!.pending.push(2);
    expect(s.get('x')).toEqual({ pending: [1] });
    expect(s.get('nothing')).toBeUndefined();
  });
});
