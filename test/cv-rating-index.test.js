'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('cheerio');
const { archiveMaxPage, createRatingIndex } = require('../electron/cv-rating-index');

test('reads actual source pagination, rejecting redirects and unrelated links', () => {
  const base = 'https://japaneseasmr.com/category/rating/r-15/';
  const $ = load(`<body class="archive category-r-15"><nav class="navigation pagination">
    <span aria-current="page" class="page-numbers current">2</span>
    <a href="/category/rating/r-15/page/9/">9</a><a href="/tag/else/page/101/">101</a>
  </nav><a href="${base}page/200/">200</a></body>`);
  assert.equal(archiveMaxPage($, base, 2), 9);
  assert.throws(() => archiveMaxPage($, base, 3), /第 3 页/);
  assert.throws(() => archiveMaxPage($, base.replace('r-15', 'sfw'), 2), /没有返回分级归档/);
});

test('indexes later pages and resumes, without merging aliases or mixing R-15 into R-18', async () => {
  const directory = new Map([
    ['nom-a', { jp: '同名', termId: '41' }], ['nom-b', { jp: '同名' }], ['%E5%A3%B0', {}], ['no-evidence', {}]
  ]);
  const fixtures = {
    sfw: [{ ageRating: 'sfw', tagTermIds: ['41'] }],
    maniax: [{ ageRating: 'r18', tagKeys: ['NOM-B'], cvList: [{ slug: 'no-evidence' }] },
      { ageRating: 'r18', tagKeys: ['声', 'nom-a'] }],
    extreme: [{ cats: ['NSFW (R-15)', 'extreme'], tagKeys: ['no-evidence'] }],
    'r-15': [{ cats: ['NSFW (R-15)', 'extreme'], tagKeys: ['no-evidence'] }]
  };
  let disk;
  let blocked = true;
  const io = {
    read: async (slug, page) => {
      if (slug === 'maniax' && page === 2 && blocked) throw new Error('temporary connection error');
      return { maxPage: fixtures[slug].length, cards: [fixtures[slug][page - 1]] };
    },
    save: async (state) => { disk = JSON.parse(JSON.stringify(state)); }
  };
  let index = createRatingIndex(io);
  assert.deepEqual(index.all().nsfw, { actors: [], scanned: 0, total: null, complete: false });
  assert.deepEqual((await index.advance('sfw', directory)).actors, ['nom-a']);
  assert.deepEqual((await index.advance('nsfw', directory)).actors, ['nom-b']);
  assert.deepEqual(await index.advance('nsfw', directory), { actors: ['nom-b'], scanned: 2, total: 3, complete: false });
  await assert.rejects(index.advance('nsfw', directory), /temporary connection error/);
  index = createRatingIndex({ ...io, saved: disk });
  assert.equal(index.all().nsfw.scanned, 2);
  blocked = false;
  assert.deepEqual(await index.advance('nsfw', directory), {
    actors: ['nom-b', '%E5%A3%B0', 'nom-a'], scanned: 3, total: 3, complete: true
  });
  assert.deepEqual((await index.advance('r15', directory)).actors, ['no-evidence']);
  await index.reset('nsfw');
  assert.equal(index.all().nsfw.scanned, 0);
  assert.equal(index.all().sfw.complete, true);
});
