const test = require('node:test');
const assert = require('node:assert/strict');

const { runPool } = require('../../public/lib/pool.js');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('runPool processes every item exactly once', async () => {
  const items = [1, 2, 3, 4, 5];
  const seen = [];
  await runPool(items, 2, async (item) => {
    seen.push(item);
  });
  assert.deepEqual(seen.slice().sort((a, b) => a - b), items);
});

test('runPool passes each item with its original index', async () => {
  const items = ['a', 'b', 'c'];
  const pairs = [];
  await runPool(items, 3, async (item, index) => {
    pairs.push([item, index]);
  });
  assert.deepEqual(
    pairs.slice().sort((a, b) => a[1] - b[1]),
    [['a', 0], ['b', 1], ['c', 2]]
  );
});

test('runPool never runs more than `concurrency` workers at once', async () => {
  const items = new Array(8).fill(0);
  let active = 0;
  let maxActive = 0;
  await runPool(items, 3, async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    await sleep(15);
    active--;
  });
  assert.ok(maxActive <= 3, `expected max concurrency <= 3, saw ${maxActive}`);
  assert.equal(maxActive, 3, 'expected the pool to actually reach full concurrency, not run serially');
});

test('runPool clamps concurrency to the item count when there are fewer items', async () => {
  const items = [1, 2];
  let active = 0;
  let maxActive = 0;
  await runPool(items, 10, async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    await sleep(10);
    active--;
  });
  assert.equal(maxActive, 2);
});

test('runPool calls onDone once per item with a monotonically increasing completed count', async () => {
  const items = [1, 2, 3, 4];
  const progress = [];
  await runPool(
    items,
    2,
    async () => {
      await sleep(5);
    },
    (completed, total) => progress.push([completed, total])
  );
  assert.equal(progress.length, 4);
  progress.forEach(([, total]) => assert.equal(total, 4));
  const completedValues = progress.map(([completed]) => completed);
  assert.deepEqual(completedValues, [1, 2, 3, 4]);
});

test('runPool resolves immediately for an empty items array', async () => {
  let workerCalls = 0;
  let onDoneCalls = 0;
  await runPool(
    [],
    3,
    async () => {
      workerCalls++;
    },
    () => {
      onDoneCalls++;
    }
  );
  assert.equal(workerCalls, 0);
  assert.equal(onDoneCalls, 0);
});

test('runPool works without an onDone callback', async () => {
  await runPool([1, 2, 3], 2, async () => {});
  // No assertion needed beyond "doesn't throw" — onDone is optional.
});

test('runPool propagates a worker error and does not silently swallow it', async () => {
  await assert.rejects(
    runPool([1, 2, 3], 2, async (item) => {
      if (item === 2) throw new Error('boom');
    }),
    /boom/
  );
});
