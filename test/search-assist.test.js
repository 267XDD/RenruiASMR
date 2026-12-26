'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { history, suggestions } = require('../renderer/search-assist');

test('remembers recent searches across instances, normalizes duplicates, and clears per field', () => {
  const saved = new Map();
  const storage = { getItem: (key) => saved.get(key), setItem: (key, value) => saved.set(key, value) };
  const global = history(storage, 'global');
  const tags = history(storage, 'tags');
  global.add('  Voice A  ');
  global.add('癒し');
  global.add('Ｖｏｉｃｅ　Ａ');
  tags.add('催眠');
  assert.deepEqual(history(storage, 'global').list(), ['Ｖｏｉｃｅ　Ａ', '癒し']);
  assert.deepEqual(history(storage, 'tags').list(), ['催眠']);
  global.clear();
  assert.deepEqual(history(storage, 'global').list(), []);
  assert.deepEqual(history(storage, 'tags').list(), ['催眠']);
  for (let i = 0; i < 15; i++) tags.add(String(i));
  assert.equal(history(storage, 'tags').list().length, 12);
});

test('ranks prefixes and completes multilingual aliases and cross-name words', () => {
  const candidates = [
    { value: '另一位声优', kind: '声优', aliases: ['Other voice'] },
    { value: '声優 A', kind: '声优', aliases: ['Voice A', 'テスト'] },
    { value: '寝取られ（NTR）', kind: '标签', aliases: ['Netorare', '寝取られ'] }
  ];
  assert.deepEqual(suggestions('Ｖｏｉｃｅ', [], candidates).map((x) => x.value), ['声優 A', '另一位声优']);
  assert.deepEqual(suggestions('test Voice', [], candidates), []);
  assert.equal(suggestions('Voice テスト', [], candidates)[0].value, '声優 A');
  assert.equal(suggestions('neto', [], candidates)[0].value, '寝取られ（NTR）');
  assert.deepEqual(suggestions('', ['ASMR', '睡眠'], candidates).map((x) => x.kind), ['最近搜索', '最近搜索']);
});
