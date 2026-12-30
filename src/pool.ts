// Works through the list with at most `slots` at a time. After a failure nothing new starts and the work in flight
// finishes first, so the caller never cleans up while a request still runs.
export async function pooled<T>(list: readonly T[], slots: number, work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...list];
  const errors: unknown[] = [];
  await Promise.all(
    Array.from({ length: Math.min(slots, queue.length) }, async () => {
      while (queue.length && !errors.length) {
        try {
          await work(queue.shift()!);
        } catch (e) {
          errors.push(e);
        }
      }
    }),
  );
  if (errors.length) throw errors[0];
}
