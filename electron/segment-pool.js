'use strict';

/**
 * 弹性分片并发池：
 * - 单个分片偶发失败（如 CDN 瞬时限流/断连）不会杀掉 worker，避免并发从 12 逐步退化为 1；
 *   而是把该分片放回队尾并带短暂冷却，等其他分片继续推进后再补下。
 * - 若某个分片跨多轮仍彻底失败，或遇到不可恢复错误（404/410/取消），立刻置位停止所有 worker，
 *   绝不出现「前面已经失败、最后一个 worker 还傻跑十分钟最后才报错」的问题。
 */
async function runSegmentPool({
  total,
  concurrency,
  maxRounds = 3,
  retryDelayMs = (round) => Math.min(8000, 1500 * round),
  shouldStop = () => false,
  waitIfPaused = async () => {},
  fetchSegment,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms))
}) {
  if (!total) return;
  const queue = Array.from({ length: total }, (_, i) => ({ index: i, round: 0, readyAt: 0 }));
  let fatalError = null;

  const takeNext = async () => {
    while (!fatalError && !shouldStop()) {
      await waitIfPaused();
      if (fatalError || shouldStop()) return null;
      if (!queue.length) return null;

      const now = Date.now();
      const readyIdx = queue.findIndex((item) => item.readyAt <= now);
      if (readyIdx !== -1) {
        return queue.splice(readyIdx, 1)[0];
      }

      // 队列里只剩处于冷却期的重试分片：等到最近一个冷却结束
      const soonest = queue.reduce((min, item) => Math.min(min, item.readyAt), Infinity);
      const waitMs = Math.max(20, Math.min(500, soonest - now));
      await sleep(waitMs);
    }
    return null;
  };

  const worker = async () => {
    while (!fatalError && !shouldStop()) {
      const item = await takeNext();
      if (!item) return;
      try {
        await fetchSegment(item.index, item.round);
      } catch (err) {
        if (shouldStop()) return;
        const unrecoverable = err?.status === 404 || err?.status === 410;
        if (!unrecoverable && item.round + 1 < maxRounds) {
          const nextRound = item.round + 1;
          queue.push({
            index: item.index,
            round: nextRound,
            readyAt: Date.now() + retryDelayMs(nextRound)
          });
        } else {
          if (!fatalError) {
            fatalError = new Error(`分片 ${item.index + 1}/${total} 下载失败：${err?.message || err}`);
          }
          return;
        }
      }
    }
  };

  const count = Math.max(1, Math.min(concurrency || 1, total));
  await Promise.all(Array.from({ length: count }, worker));
  if (fatalError) throw fatalError;
}

module.exports = { runSegmentPool };
