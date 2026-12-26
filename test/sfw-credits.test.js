'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('cheerio');
const { readCredits, resolveActors, displayActorName } = require('../electron/work-labels');
const tagDirectory = require('../renderer/tag-directory');
const fs = require('node:fs');
const vm = require('node:vm');

function credits(title, meta = '') {
  const $ = load(`<li class="site-archive-post"><h2 class="entry-title"><a>${title}</a></h2>${meta}</li>`);
  const text = readCredits($('li'));
  return resolveActors(text, resolveActors(text)).map(a => a.jp);
}

test('SFW title credits stop before title and circle', () => {
  assert.deepEqual(credits('【CV:長谷川育美】～転校先の清楚可憐な美少女～ (てんびんASMR)'), ['長谷川育美']);
  assert.deepEqual(credits('【CV:幸村恵理】幼馴染のお姉さん (癒し課お姉さんズ)'), ['幸村恵理']);
  assert.deepEqual(credits('【肩ほぐし・頭皮マッサージ・耳かき】お嬢様【CV:茅野愛衣】'), ['茅野愛衣']);
});

test('real metadata wins, preserves multiple credits and bilingual aliases', () => {
  assert.deepEqual(credits('【CV:長谷川育美】作品 (社団)', '<div>CV: 長谷川育美、幸村恵理</div>'), ['長谷川育美','幸村恵理']);
  assert.deepEqual(credits('作品', '<div>CV: 茅野愛衣】</div>'), ['茅野愛衣']);
  assert.deepEqual(credits('作品', '<div>CV: Ai Kayano 【茅野愛衣】</div>'), ['茅野愛衣']);
  assert.deepEqual(credits('【耳かき】作品 (社団)'), []);
});

test('SFW cards: repeated title in CV field, including circle and title punctuation', () => {
  const source = fs.readFileSync(require.resolve('../renderer/app.js'), 'utf8');
  const render = vm.runInNewContext(source.slice(source.indexOf('function actorLinks('), source.indexOf('function renderCards(')) + '\ncardHtml', { esc: String, containsKana: () => true, displayActorName, tagDirectory });
  for (const [name, suffix] of [
    ['長谷川育美', '～転校先の清楚可憐な美少女に癒される件～【てんびんASMR】'],
    ['幸村恵理', '幼馴染のお姉さんに疲れてダメンズに改造されてしまう……【癒し課お姉さんズ】'],
    ['茅野愛衣', '作品、続き／特典【社団】']
  ]) {
    const title = `【CV:${name}】${suffix}`;
    const dirty = `${name}】${suffix}`;
    for (const meta of [`<div>CV: ${dirty}</div>`, `<div>CV: ${dirty.slice(0,-1)}</div>`, `<span class="voice_actors">${title}</span>`, `<p>${title}</p>`]) {
      const $ = load(`<li><h2 class="entry-title"><a>${title}</a></h2>${meta}</li>`);
      const cv = readCredits($('li'));
      const cvTags = resolveActors(cv);
      const cvList = resolveActors(cv, cvTags);
      const card = load(render({title, cvTags, cvList, cats:['SFW'], rj:'RJ01763568'}, ''));
      assert.equal(card('.card-actors').text(), name);
      assert.equal(card('.card-title').text(), title);
      assert.equal(cv, name);
    }
    assert.deepEqual(resolveActors(dirty).map(a => a.jp), [name]);
    const stale = load(render({title, cvList:[{jp:dirty, slug:'bad'}], cats:['SFW']}, ''));
    assert.equal(stale('.card-actors').text(), name);
  }
});

test('SFW bilingual and multiple credits remain independent from trailing title text', () => {
  assert.deepEqual(credits('作品', '<div>CV: Ai Kayano 【茅野愛衣】、Eri Yukimura 【幸村恵理】</div>'), ['茅野愛衣','幸村恵理']);
  assert.deepEqual(credits('作品', '<div>CV: 長谷川育美、幸村恵理】作品、続き【社団】</div>'), ['長谷川育美','幸村恵理']);
  const $ = load('<div id="voice_actors">CV: 長谷川育美】～転校先【てんびんASMR】</div>');
  assert.equal(readCredits($.root()), '長谷川育美');
});

test('RJ01381706: a parenthesis after the credit does not pull the work title into the credit', () => {
  const title = '(CV:御子柴泉)作品タイトル、続き／特典';
  const $ = load(`<li><h2 class="entry-title">${title}</h2><div>CV: 御子柴泉)作品タイトル、続き／特典</div></li>`);
  assert.equal(readCredits($('li')), '御子柴泉');
  assert.deepEqual(resolveActors('御子柴泉）作品タイトル、続き').map((a) => a.jp), ['御子柴泉']);
  assert.equal(displayActorName('御子柴泉)作品タイトル、続き'), '御子柴泉');
  assert.equal(displayActorName('(CV:御子柴泉)作品タイトル'), '御子柴泉');
  assert.equal(displayActorName('【御子柴泉】作品タイトル'), '御子柴泉');
  assert.deepEqual(credits('（CV：Aruha Kotone 【琴音有波(紅月ことね)】、御子柴泉）作品'), ['琴音有波', '御子柴泉']);
  assert.equal(readCredits(load('<div id="voice_actors">CV: 御子柴泉）作品タイトル</div>').root()), '御子柴泉');
});
