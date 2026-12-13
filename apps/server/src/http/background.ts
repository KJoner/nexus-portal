/**
 * v0.5.1: work that goes on after the answer was sent — the page title of a 收藏到 Nexus save that
 * came without one. A task never throws into the request (or the process): a failure is logged and
 * the work is simply not done. Tasks are counted so tests and shutdown can wait for them, and there
 * is a ceiling: when too many are already running, a new one is skipped (the save itself is done
 * and keeps its host-name title), so a burst of shares cannot pile up outgoing connections.
 */
export class Background {
  private pending = new Set<Promise<void>>();

  constructor(
    private readonly limit = 32,
    private readonly onError: (label: string, e: unknown) => void = (label, e) => console.warn(`[nexus] 后台任务失败（${label}）：${e instanceof Error ? e.message : String(e)}`),
  ) {}

  /** Starts the task unless `limit` tasks are running; true when it was started. */
  run(label: string, task: () => Promise<void>): boolean {
    if (this.pending.size >= this.limit) return false;
    const p: Promise<void> = Promise.resolve()
      .then(task)
      .catch((e: unknown) => this.onError(label, e))
      .finally(() => this.pending.delete(p));
    this.pending.add(p);
    return true;
  }

  get size(): number {
    return this.pending.size;
  }

  /** Resolves when every task (also ones started meanwhile) is done, or after `timeoutMs`. */
  async settle(timeoutMs = Infinity): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.pending.size) {
      const left = deadline - Date.now();
      if (left <= 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = Number.isFinite(left) ? new Promise<void>((ok) => (timer = setTimeout(ok, left))) : null;
      await Promise.race([Promise.allSettled([...this.pending]), ...(timeout ? [timeout] : [])]);
      clearTimeout(timer);
    }
  }
}
