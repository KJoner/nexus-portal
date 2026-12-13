import { describe, expect, it } from 'vitest';
import { Background } from './background';

/** v0.5.1: work after the answer — never throws into the caller, bounded, waited for on shutdown. */
describe('Background', () => {
  it('runs a task after the caller returns; a failure is reported, not thrown', async () => {
    const errors: string[] = [];
    const bg = new Background(8, (label, e) => errors.push(`${label}: ${(e as Error).message}`));
    const order: string[] = [];
    expect(bg.run('a', async () => void order.push('task'))).toBe(true);
    order.push('caller');
    expect(bg.run('b', async () => {
      throw new Error('ECONNRESET');
    })).toBe(true);
    await bg.settle();
    expect(order).toEqual(['caller', 'task']);
    expect(errors).toEqual(['b: ECONNRESET']);
    expect(bg.size).toBe(0);
  });

  it('skips new work over the limit; settle() waits, or gives up after its time', async () => {
    const bg = new Background(2, () => {});
    let release!: () => void;
    const gate = new Promise<void>((ok) => (release = ok));
    expect(bg.run('1', () => gate)).toBe(true);
    expect(bg.run('2', () => gate)).toBe(true);
    expect(bg.run('3', () => gate)).toBe(false);
    expect(bg.size).toBe(2);
    const started = Date.now();
    await bg.settle(100);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(bg.size).toBe(2);
    release();
    await bg.settle();
    expect(bg.size).toBe(0);
    expect(bg.run('4', async () => {})).toBe(true);
  });
});
