'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('cheerio');
const { collect, cardAge, matches, workRating, tagResultKey, createTagResultCache } = require('../renderer/browse-filters');
const { readCvDirectory } = require('../electron/cv-directory');

test('CV directory keeps aliases separate without inferring age ratings from directory panels', () => {
  const actors = readCvDirectory(load(`
    <nav><a href="#tab1">SFW / 全年齢</a><a href="#tab2">NSFW / 非全年龄</a></nav>
    <div class="ui-tabs-panel" id="tab1"><a class="tag-link-41" href="/tag/a/">First Name 【名前A】</a>
      <a href="/tag/dual/">Dual</a></div>
    <div class="ui-tabs-panel" id="tab2"><a href="/tag/b/">Second Name 【名前B】</a><a href="/tag/dual/">Dual</a></div>
    <section role="tabpanel"><a href="/tag/unknown/">Unknown</a></section>
    <aside><a href="/tag/not-an-actor/">Not an actor</a></aside>`));
  assert.deepEqual([...actors.keys()], ['a', 'dual', 'b', 'unknown']);
  assert.equal(actors.get('a').termId, '41');
  for (const actor of actors.values()) assert.equal(Object.hasOwn(actor, 'ages'), false);
});

test('content ratings and exact WordPress tag ids are used, not title guesses', () => {
  assert.equal(cardAge({ cats: ['全年齢'] }), 'sfw');
  assert.equal(cardAge({ cats: ['rating/r-15'] }), 'r15');
  assert.equal(cardAge({ cats: ['NSFW (R-15)', 'extreme'] }), 'r15');
  assert.equal(workRating(['rating/r-15', 'rating/extreme']), 'r15');
  assert.equal(workRating(['rating/maniax', 'rating/extreme']), 'r18g');
  assert.equal(cardAge({ cats: ['R-18G'] }), 'nsfw');
  assert.equal(cardAge({ cats: ['表名義', '裏名義', '成人向け声優'] }), 'unknown');
  assert.equal(cardAge({ title: 'SFW' }), 'unknown');
  assert.equal(matches({ tagTermIds: ['42'] }, { sources: [{ slug: 'cv', termId: 42 }] }), true);
  assert.equal(matches({ tagKeys: ['%E5%A3%B0%E5%84%AA'] }, { sources: [{ slug: '声優' }] }), true);
});

test('combination scans the complete shortest archive, intersects aliases, and excludes wrong ratings', async () => {
  const groups = [{ sources: [{ slug: 'ntr' }, { slug: 'netorare' }] },
    { sources: [{ slug: 'actor' }], age: 'nsfw' }];
  const distinct = [
    { id: '1', tagKeys: ['ntr'], cats: ['NSFW R18'] },
    { id: '2', tagKeys: ['nearly-ntr'], cats: ['NSFW R18'] },
    { id: '3', tagKeys: ['netorare'], cats: ['SFW'] },
    { id: '4', tagKeys: ['netorare'], cats: ['R-15'] },
    { id: '5', tagKeys: ['netorare'], cats: ['NSFW R18'] },
  ];
  const calls = [];
  const read = async (slug, p) => {
    calls.push([slug, p]);
    if (slug === 'actor') return {
      maxPage: p < 7 ? 7 : 8,
      cards: p === 1 ? distinct.slice(0, 3) : p === 8 ? [distinct[0], ...distinct.slice(3)] : []
    };
    return { maxPage: 30, cards: [] };
  };
  const progress = [];
  const cards = await collect(groups, read, () => true, (done, total, found) => progress.push([done, total, found.length]));
  assert.deepEqual(cards.map((x) => x.id), ['1', '5']);
  assert.deepEqual(progress, Array.from({ length: 8 }, (_, i) => [i + 1, i < 6 ? 7 : 8, i === 7 ? 2 : 1]));
  assert.deepEqual(calls, [['ntr', 1], ['netorare', 1], ...Array.from({ length: 8 }, (_, i) => ['actor', i + 1])]);
});

test('tag cache persists compact complete results, isolates filters, and expires after one hour', () => {
  let data, now = 0;
  const storage = { getItem: () => data, setItem: (_, value) => { data = value; } };
  const filter = [{ sources: [{ slug: '%E5%A3%B0', termId: 22 }] }];
  const key = tagResultKey(filter);
  const cache = createTagResultCache(storage, () => now);
  const cards = Array.from({ length: 252 * 14 }, (_, i) => ({
    id: String(i), title: '作品のテストタイトル'.repeat(6), img: 'https://example.test/cover/' + i,
    link: 'https://example.test/work/' + i, cats: ['SFW'], rj: 'RJ0123456',
    cvTags: [{ jp: '声優 A', slug: 'voice' }], tagKeys: ['extra-metadata']
  }));
  cache.save(key, cards);
  const reopened = createTagResultCache(storage, () => now);
  const saved = reopened.read(key);
  assert.equal(saved.length, cards.length);
  assert.deepEqual(saved[0].cvList, cards[0].cvTags);
  assert.equal(saved[0].tagKeys, undefined);
  assert.equal(reopened.read(tagResultKey([{ ...filter[0], age: 'sfw' }])), undefined);
  assert.equal(reopened.read(tagResultKey([{ sources: [{ slug: '声', termId: '22' }] }])), saved);
  now = 60 * 60_000;
  assert.equal(reopened.read(key), undefined);
});

test('cancelled and failed scans do not return partial matches', async () => {
  const groups = [{ sources: [{ slug: 'ntr' }, { slug: 'netorare' }] }];
  let current = true;
  const calls = [];
  const read = async (slug, page) => {
    calls.push([slug, page]);
    if (page === 2) current = false;
    return { maxPage: 8, cards: [{ id: slug + page }] };
  };
  assert.deepEqual(await collect(groups, read, () => current), []);
  assert.deepEqual(calls, [['ntr', 1], ['netorare', 1], ['ntr', 2]]);
  await assert.rejects(collect(groups, async (slug, page) => {
    if (page === 8) throw new Error('archive fetch failed');
    return { maxPage: 8, cards: [{ id: slug + page }] };
  }), /archive fetch failed/);
});
