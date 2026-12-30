import { expect, test } from "bun:test";
import { pooled } from "../src/pool";

test("a pool never exceeds its slots and works through the whole list", async () => {
  let live = 0;
  let peak = 0;
  const done: number[] = [];
  await pooled([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
    peak = Math.max(peak, ++live);
    await Bun.sleep(1);
    live--;
    done.push(n);
  });
  expect(peak).toBe(3);
  expect(done.sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
  await pooled([], 3, async () => { throw new Error("never"); });
});

test("after a failure nothing new starts and the work in flight finishes before the error arrives", async () => {
  const started: number[] = [];
  const finished: number[] = [];
  const run = pooled([1, 2, 3, 4], 2, async (n) => {
    started.push(n);
    if (n === 1) throw new Error("first");
    await Bun.sleep(5);
    finished.push(n);
  });
  await expect(run).rejects.toThrow("first");
  expect(started).toEqual([1, 2]);
  expect(finished).toEqual([2]);
});
