'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('cheerio');
const { groups, build, search, chips, label } = require('../renderer/tag-directory');
const { readWorkTags } = require('../electron/cv-directory');

test('bilingual tags share one entry while preserving both browse routes', () => {
  const entries = build([
    { slug: 'binaural', label: 'Binaural 【バイノーラル/ダミヘ】' },
    { slug: 'jp-binaural', label: 'バイノーラル/ダミヘ' },
    { slug: 'jp-binaural', label: 'バイノーラル/ダミヘ' },
    { slug: 'legs-en', label: 'Legs 【脚】' },
    { slug: 'legs-ja', label: '脚' },
    { slug: 'sleep', label: '睡眠導入' },
  ]);
  assert.equal(entries.length, 3);
  const [binaural] = search(entries, 'ＢＩＮＡＵＲＡＬ');
  assert.equal(binaural.label, '环绕音');
  assert.equal(binaural.group, 'preferences');
  assert.deepEqual(binaural.sources.map(({ slug }) => slug), ['binaural', 'jp-binaural']);
  assert.deepEqual(search(entries, 'ダミヘ'), [binaural]);
  assert.deepEqual(search(entries, '双耳'), [binaural]);
  assert.equal(search(entries, 'Legs')[0].label, '足/脚');
  assert.equal(search(entries, '助眠')[0].sources[0].slug, 'sleep');
});

test('unmapped tags remain searchable and similar themes keep separate routes', () => {
  const entries = build([
    { slug: 'blue', label: 'Blue Sky 【青空】' },
    { slug: 'aozora', label: '青空' },
    { slug: 'netorare', label: '寝取られ' },
    { slug: 'netori', label: '寝取り' },
  ]);
  const [blue] = search(entries, 'blue sky');
  assert.equal(blue.group, 'other');
  assert.equal(blue.untranslated, true);
  assert.equal(blue.sources.length, 2);
  assert.deepEqual(new Set(search(entries, '寝取').map(({ label }) => label)), new Set(['寝取', '被寝取/NTR']));
  assert.equal(search(entries, 'ntr')[0].sources[0].slug, 'netorare');
  assert.equal(search(entries, '青空')[0], blue);
  assert.deepEqual(search(entries, 'zz-no-match'), []);
});

test('DLsite hierarchy and 姐姐正太 are present even without a confirmed JapaneseASMR route', () => {
  assert.deepEqual(groups.slice(0, 8).map(([, group]) => group), [
    '偏好/需求', '物品/道具', '角色', '制服/衣着/职业', '剧情/系统', '玩法/H倾向', '外貌/身体特征', 'R-18G/猎奇'
  ]);
  const reference = build([], { reference: true });
  assert.ok(reference.filter((entry) => entry.official).length >= 330);
  const [pair] = search(reference, '姐姐x正太');
  assert.equal(pair.label, '姐姐正太');
  assert.equal(pair.key, 'dlsite:504');
  assert.equal(pair.group, 'plot');
  assert.deepEqual(pair.sources, []);
  const routed = build([
    { slug: '%E3%81%8A%E3%81%AD', label: 'おねショタ' },
    { slug: 'おね', label: 'おねショタ', termId: '91' },
    { slug: 'source-pair', label: 'Elder Girl x Younger Boy' },
    { slug: 'older-sister', label: 'お姉さん' }
  ], { reference: true });
  assert.deepEqual(search(routed, '姐姐×正太')[0].sources.map(({ slug, termId }) => [slug, termId]),
    [['%E3%81%8A%E3%81%AD', '91'], ['source-pair', undefined]]);
  assert.notEqual(search(routed, 'お姉さん').find((entry) => entry.label === '姐姐').key, pair.key);
});

test('work detail shows Chinese tags once without silently dropping unknown terms', () => {
  const tags = ['18禁', '2025', '耳舐め', 'Ear Licking', 'オナサポ', '手コキ', 'オホ声', '下品な喘ぎ声',
    'げっぷ', '乳首責め', '低音ボイス', '匂いフェチ', '男性向け', 'フェラチオ', 'ごっくん/食ザー', '中出し',
    'チンカス', 'ちん嗅ぎ', 'Rare ASMR Extra'];
  assert.deepEqual(chips(tags).map((tag) => tag.label), [
    'R-18（成人向）', '2025年', '舔耳', '自慰帮手', '手交', '啊哦淫叫', '粗俗喘息', '打嗝', '乳头刺激',
    '低沉嗓音', '气味癖', '男性向', '口交', '吞精', '内射/中出', '包皮垢', '阴茎气味', 'Rare ASMR Extra'
  ]);
  assert.equal(chips(tags).at(-1).untranslated, true);
  assert.match(chips(tags)[2].original, /耳舐め.*Ear Licking/);
  assert.notEqual(label('Cohabitation'), label('Living Together'));
  assert.notEqual(label('Netorare'), label('Netorase'));
});

test('detail extraction keeps genre URLs but excludes voice credits and category badges', () => {
  const $ = load(`<a rel="category tag" href="/category/rating/maniax/">NSFW</a>
    <a rel="tag" href="/tag/%E5%A3%B0%E5%84%AA/">声優</a>
    <a rel="tag" href="/tag/other-alias/">Voice Example</a>
    <a rel="tag" href="/tag/ear-licking/" class="tag-link-39">耳舐め</a>
    <a rel="tag" href="/tag/ear-licking-en/">Ear Licking</a>
    <a rel="tag" href="/tag/rare/">New Tag</a>`);
  const tags = readWorkTags($, [{ jp: '声優', en: 'Voice Example', slug: '声優' }]);
  assert.deepEqual(tags.map(({ slug, termId }) => [slug, termId]), [
    ['ear-licking', '39'], ['ear-licking-en', undefined], ['rare', undefined]
  ]);
  assert.deepEqual(chips(tags).map((tag) => tag.label), ['舔耳', 'New Tag']);
});
