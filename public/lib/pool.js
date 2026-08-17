// Shared by app.js (the landing page). See public/lib/time.js for the browser/Node dual
// loading pattern used across public/lib/.

// Runs `worker` over `items` with at most `concurrency` in flight at once —
// a small fixed-size pool, not a full Promise.all burst. `worker` receives
// (item, index) and its return value is ignored; use onDone for progress.
async function runPool(items, concurrency, worker, onDone) {
  let nextIndex = 0;
  let completed = 0;
  const size = Math.min(concurrency, items.length);
  const runners = new Array(size).fill(0).map(async () => {
    while (nextIndex < items.length) {
      const i = nextIndex++;
      await worker(items[i], i);
      completed++;
      if (onDone) onDone(completed, items.length);
    }
  });
  await Promise.all(runners);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { runPool };
}
