'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { displayActorName, resolveActors } = require('../electron/work-labels');
const source = fs.readFileSync(require.resolve('../renderer/app.js'), 'utf8');
const part = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
test('RJ01781243: stale and indexed names render without trailing delimiters', () => {
  const ctx = vm.createContext({ esc: String, displayActorName });
  vm.runInContext(part('function actorLinks(', 'function cardHtml('), ctx);
  const actors = [{jp:'餅梨あむ】', slug:'amu', en:'Amu'}];
  assert.equal(resolveActors('Amu', actors)[0].jp, '餅梨あむ');
  for (const html of [ctx.cardActorHtml({cvList:actors}), ctx.actorLinks(actors, 'cv-link')]) {
    assert.match(html, /data-cv="amu"/);
    assert.match(html, />餅梨あむ<\/button>/);
    assert.doesNotMatch(html, /】/);
  }
});

test('cached names render immediately, independent of slow and obsolete requests', async () => {
  const rows = ['1','2','3'].map(cardId => ({ dataset:{cardId}, isConnected:true, innerHTML:'' }));
  const pending = new Map();
  const api = { enrichCardActors: ([{id}]) => new Promise(resolve => pending.set(id, resolve)) };
  const ctx = vm.createContext({window:{api}, $$:()=>rows, $:(_, row)=>row, esc:String, displayActorName, saveHomeCache(){} });
  vm.runInContext(part('function actorLinks(', 'function cardHtml(') + part('async function loadHomeActors(', 'function scheduleHomeActors('), ctx);
  const cards = rows.map(({dataset})=>({id:dataset.cardId,cv:'name',cvList:[{jp:'',slug:''}]}));
  cards[0].cvList = [{jp:'柚木つばめ',slug:'yuzuki'}];
  assert.match(ctx.cardActorHtml(cards[0]), /柚木つばめ/);
  assert.equal(ctx.cardActorHtml(cards[1]), '');
  let current = true;
  const done = ctx.loadHomeActors({cards}, ()=>current);
  assert.deepEqual([...pending.keys()], ['2','3']);
  pending.get('3')([{cvList:[{jp:'叶一華',slug:'kanou'}]}]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(rows[2].innerHTML, /叶一華/);
  current = false;
  pending.get('2')([{cvList:[{jp:'旧',slug:'old'}]}]);
  await done;
  assert.equal(rows[1].innerHTML, '');
});
