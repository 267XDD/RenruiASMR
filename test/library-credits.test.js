'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {libraryCredits} = require('../electron/library-credits');
const {parseCvLabel} = require('../electron/work-labels');

test('local artist resolves all names in order without requesting a work', async () => {
  const index = { byName: new Map([['tsubameyuzuki','yuzuki']]), map: new Map([['yuzuki',parseCvLabel('Tsubame Yuzuki 【柚木つばめ】')]]) };
  const names = await libraryCredits('RJ01778829', '叶一華, Tsubame Yuzuki', async () => index, null);
  assert.deepEqual(names, [{jp:'叶一華',slug:''},{jp:'柚木つばめ',slug:'yuzuki'}]);
});

test('local CV title survives offline; unrelated RJ matches are rejected', async () => {
  const offline = async () => { throw Error('offline'); };
  assert.deepEqual(await libraryCredits('【CV:長谷川育美】作品', '', offline, null), [{jp:'長谷川育美',slug:''}]);
  const lookup = async () => ({rj:'RJ01763393',cv:'長谷川育美'});
  assert.deepEqual(await libraryCredits('RJ01738678', '', offline, lookup), []);
  assert.deepEqual(await libraryCredits('RJ01763393', '', offline, lookup), [{jp:'長谷川育美',slug:''}]);
});
