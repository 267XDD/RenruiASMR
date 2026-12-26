'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { runSegmentPool } = require('../electron/segment-pool');

test('transient segment failures requeue without killing concurrency', async () => {
  const done = new Set();
  const attempts = new Map();
  let inFlight = 0;
  let peakAfterFailures = 0;
  let failuresOccurred = 0;

  await runSegmentPool({
    total: 24,
    concurrency: 6,
    maxRounds: 3,
    retryDelayMs: () => 15,
    fetchSegment: async (i) => {
      const count = (attempts.get(i) || 0) + 1;
      attempts.set(i, count);
      inFlight++;
      if (failuresOccurred >= 6) peakAfterFailures = Math.max(peakAfterFailures, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight--;
      // 前 6 个分片全部在首轮失败，模拟全部 6 个 worker 遭遇瞬时限流
      if (i < 6 && count === 1) {
        failuresOccurred++;
        throw Object.assign(new Error('HTTP 503'), { status: 503 });
      }
      done.add(i);
    }
  });

  assert.equal(done.size, 24);
  assert.ok(peakAfterFailures >= 4, `expected concurrency to survive after 6 failures, got peak=${peakAfterFailures}`);
});

test('unrecoverable 404 stops all workers promptly instead of draining remaining segments', async () => {
  let started = 0;
  await assert.rejects(
    runSegmentPool({
      total: 100,
      concurrency: 4,
      maxRounds: 3,
      retryDelayMs: () => 10,
      fetchSegment: async (i) => {
        started++;
        await new Promise((r) => setTimeout(r, 10));
        if (i === 2) throw Object.assign(new Error('HTTP 404'), { status: 404 });
      }
    }),
    /分片 3\/100 下载失败：HTTP 404/
  );
  assert.ok(started < 20, `expected early abort, but started ${started} segments`);
});
