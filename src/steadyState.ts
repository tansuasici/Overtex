// A globalState that does not go back in time. VS Code tells every window about each write, and that
// news can arrive after a newer write of the same window and put the older value back. So what this
// window just wrote counts for a while, and is written again if it was lost. No vscode import.

interface Memento {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Thenable<void>;
}

export class SteadyState {
  private readonly recent = new Map<string, { text: string; until: number }>();
  private readonly timers = new Set<NodeJS.Timeout>();

  constructor(
    private readonly memento: Memento,
    /** How long this window's own write counts over what VS Code gives back. */
    private readonly holdMs = 5000
  ) {}

  /** A copy of the stored value: changing it changes nothing here. */
  get<T>(key: string): T | undefined {
    const mine = this.recent.get(key);
    if (mine && Date.now() < mine.until) {
      return JSON.parse(mine.text) as T;
    }
    const value = this.memento.get<T>(key);
    return value === undefined ? undefined : (JSON.parse(JSON.stringify(value)) as T);
  }

  async update(key: string, value: unknown): Promise<void> {
    const mine = { text: JSON.stringify(value), until: Date.now() + this.holdMs };
    this.recent.set(key, mine);
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (this.recent.get(key) !== mine) {
        return; // Written again since.
      }
      this.recent.delete(key);
      if (JSON.stringify(this.memento.get(key)) !== mine.text) {
        void this.memento.update(key, JSON.parse(mine.text));
      }
    }, this.holdMs);
    this.timers.add(timer);
    await this.memento.update(key, value);
  }

  dispose(): void {
    this.timers.forEach((t) => clearTimeout(t));
  }
}
