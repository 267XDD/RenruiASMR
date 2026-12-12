'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const workPage = require('../electron/work-pages');

test('16-card pages preserve all records including partial final pages', async () => {
  for (let n = 0; n <= 240; n++) {
    const records = Array.from({ length: n }, (_, i) => i);
    const read = async p => ({ cards: records.slice((p-1)*14, p*14), maxPage: Math.max(1, Math.ceil(n/14)) });
    const pages = Math.max(1, Math.ceil(n/16));
    for (let p = 1; p <= pages; p++) {
      const result = await workPage(p, read);
      assert.equal(result.maxPage, pages);
      assert.deepEqual(result.cards, records.slice((p-1)*16, p*16));
    }
  }
});
