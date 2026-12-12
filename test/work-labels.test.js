'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('cheerio');
const fs = require('node:fs');
const vm = require('node:vm');
const { nameKey, parseCvLabel, readCredits, resolveActors, japaneseTags } = require('../electron/work-labels');

const map = new Map([
  ['kanou', parseCvLabel('Kanou Ichika 【叶一華】')],
  ['yuzuki', parseCvLabel('Tsubame Yuzuki 【柚木つばめ】')],
  ['oyama', parseCvLabel('Chiroru Oyama 【大山チロル】')]
]);
const byName = new Map();
for (const [slug, a] of map) {
  for (const alias of [a.en, a.jp]) byName.set(nameKey(alias), slug);
}
const index = { map, byName };

test('RJ01746039: nested Japanese alias yields one clickable primary name', () => {
  for (const raw of ['Aruha Kotone 【琴音有波(紅月ことね)】', 'Aruha Kotone [琴音有波（紅月ことね）]']) {
    const info = parseCvLabel(raw);
    assert.equal(info.raw, raw);
    assert.equal(info.en, 'Aruha Kotone');
    const idx = {map:new Map([['aruha', info]]), byName:new Map([[nameKey(info.en), 'aruha']])};
    const cv = 'Aruha Kotone';
    const card = resolveActors(cv, resolveActors(cv), idx);
    const detail = resolveActors(cv, [{...info, slug:'aruha'}]);
    for (const actors of [card, detail]) assert.deepEqual(actors.map(a => [a.jp, a.slug]), [['琴音有波', 'aruha']]);
  }
});

test('RJ01766804: only explicitly credited performers survive the index lookup', () => {
  const tags = ['Narumi Aisaka 【逢坂成美】','Aino Mimori 【みもりあいの】'].map((s,i)=>({...parseCvLabel(s), slug:String(i)}));
  assert.deepEqual(resolveActors('Narumi Aisaka', tags).map(a=>a.jp), ['逢坂成美']);
  assert.deepEqual(resolveActors('Narumi Aisaka, Aino Mimori', tags).map(a=>a.jp), ['逢坂成美','みもりあいの']);
});

test('RJ01778829: a partial tag match still allows the second credit to resolve', () => {
  const $ = load('<li><b>CV:</b> 叶一華, <a>Tsubame Yuzuki</a><br>RJ01778829</li>');
  const cv = readCredits($('li'));
  const tags = resolveActors(cv, [{ slug: 'kanou', ...map.get('kanou') }]);
  const actors = resolveActors(cv, tags, index);
  assert.deepEqual(actors.map(a => [a.jp, a.slug]), [['叶一華', 'kanou'], ['柚木つばめ', 'yuzuki']]);
});

test('RJ01787976: retains all three names, in credit order, deduplicating aliases', () => {
  const cv = '一ノ瀬こまち, Chiroru Oyama, Tsubame Yuzuki、柚木つばめ';
  const actors = resolveActors(cv, resolveActors(cv), index);
  assert.deepEqual(actors.map(a => a.jp), ['一ノ瀬こまち', '大山チロル', '柚木つばめ']);
});

test('detail links and line breaks stay separate without the CV index', () => {
  const $ = load('<div id="voice_actors">CV：<a>Kanou Ichika</a><a>Tsubame Yuzuki</a><br>一ノ瀬こまち</div>');
  const tags = [...map].map(([slug, a]) => ({ slug, ...a }));
  assert.deepEqual(resolveActors(readCredits($.root()), tags).map(a => a.jp), ['叶一華', '柚木つばめ', '一ノ瀬こまち']);
});

test('work tags are Japanese, unique and ready to copy', () => {
  const tags = ['Sisters 【姉妹】', '姉妹', 'femdom', '女性優位', 'Tsubame Yuzuki', 'Healing [癒し]', 'Unknown'];
  assert.deepEqual(japaneseTags(tags, [...map.values()]), ['姉妹', '女性優位', '柚木つばめ', '癒し']);
});

test('card markup keeps RJ and one link per resolved actor, with no romanization', () => {
  const source = fs.readFileSync(require.resolve('../renderer/app.js'), 'utf8');
  const render = vm.runInNewContext(source.slice(source.indexOf('function actorLinks('), source.indexOf('function renderCards(')) + '\ncardHtml', {
    esc: String, containsKana: () => false
  });
  const cvList = resolveActors('Kanou Ichika, Tsubame Yuzuki', [], index);
  const $ = load(render({ rj: 'RJ01778829', cvList, cats: [], title: 'test' }, ''));
  assert.equal($('.card-rj').text(), 'RJ01778829');
  assert.equal($('.card-actors').text(), '叶一華、柚木つばめ');
  assert.deepEqual($('.card-cv').map((_, el) => $(el).attr('data-cv')).get(), ['kanou', 'yuzuki']);
});
