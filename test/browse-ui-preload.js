'use strict';
const { contextBridge } = require('electron');

const cv = [
  { slug: 'voice', jp: '声優 A', en: 'Voice A' },
  { slug: 'alias', jp: '別名義 B', en: 'Alias B' },
  { slug: 'other', jp: '別の声優' },
];
const work = (id, title, tagKeys, cats) => ({ id, title, tagKeys, cats, link: 'https://japaneseasmr.com/' + id + '/' });
const laterAliasWorks = new Map(Array.from({ length: 6 }, (_, i) => [i + 3,
  Array.from({ length: 3 }, (_, j) => work(`8${i}${j}`, `归档作品 ${i + 3}-${j + 1}`, ['alias'], ['NSFW']))]));
let aliasSourceReads = 0;
let releaseAliasTail;
const aliasTail = new Promise((resolve) => { releaseAliasTail = resolve; });
let aliasTailRead = false;
let failAliasTail = false;
let tagSourceReads = 0;
let lastSearch = null;
let releaseFirstTagPage;
const firstTagPage = new Promise((resolve) => { releaseFirstTagPage = resolve; });
let releaseLateTagPage;
const lateTagPage = new Promise((resolve) => { releaseLateTagPage = resolve; });
const works = {
  voice: [work('1', '组合匹配作品', ['ntr', 'voice'], ['SFW']), work('2', '其他标签作品', ['voice'], ['SFW'])],
  'source-pair': [work('12', '归类测试作品', ['source-pair'], ['SFW'])],
  ntr: [work('1', '组合匹配作品', ['ntr', 'voice'], ['SFW']), work('3', '其他声优作品', ['ntr', 'alias'], ['NSFW'])],
  alias: [work('4', '错误分级作品', ['alias'], ['SFW']), work('5', '十五岁分级作品', ['alias'], ['R-15', 'extreme'])],
  aliasPage2: [work('3', '其他声优作品', ['ntr', 'alias'], ['NSFW']), laterAliasWorks.get(8)[0]],
};
works.aliasPage2[0].cvList = [{ jp: '御子柴泉)正文标题、后半段', slug: 'alias' }];
const index = {
  sfw: { actors: [], scanned: 0, total: null, complete: false },
  r15: { actors: [], scanned: 0, total: null, complete: false },
  nsfw: { actors: [], scanned: 0, total: null, complete: false },
};
const noop = () => {};
contextBridge.exposeInMainWorld('api', {
  getConfig: async () => ({ theme: 'dark', downloadDir: 'C:/downloads' }),
  listTasks: async () => [],
  tags: async () => [
    { slug: 'ntr', label: 'Netorare' }, { slug: 'netorare', label: '寝取られ' },
    { slug: 'relaxation', label: '治愈' }, { slug: 'source-pair', label: 'Elder Girl x Younger Boy' }
  ],
  cvList: async () => cv,
  cvRatings: async (action, age) => {
    if (action === 'read') return index;
    if (age === 'nsfw') {
      const scanned = index.nsfw.scanned + 1;
      return (index.nsfw = { actors: scanned > 1 ? ['alias'] : [], scanned, total: 3, complete: scanned === 3 });
    }
    return (index[age] = { actors: age === 'r15' ? ['alias'] : ['voice', 'alias'], scanned: 1, total: 1, complete: true });
  },
  browse: async ({ tag, page = 1, sourcePages, query }) => {
    if (query) lastSearch = query;
    if (tag === 'alias' && sourcePages) {
      aliasSourceReads++;
      if (page === 8) {
        aliasTailRead = true;
        await aliasTail;
        if (failAliasTail) {
          failAliasTail = false;
          throw new Error('模拟归档页超时');
        }
      }
    }
    if ((tag === 'ntr' || tag === 'netorare') && sourcePages) {
      tagSourceReads++;
      if (tag === 'ntr' && page === 2) await firstTagPage;
      if (tag === 'ntr' && page === 8) await lateTagPage;
      const cards = tag === 'ntr'
        ? page === 1 ? works.ntr : Array.from({ length: 3 }, (_, j) =>
          work(`ntr-${page}-${j}`, `标签归档 ${page}-${j + 1}`, ['ntr'], ['NSFW']))
        : page === 1 ? [works.ntr[1]] : [work('jpn-tail', '日文同义标签末页', ['netorare'], ['NSFW'])];
      return { cards, currentPage: page, maxPage: tag === 'ntr' ? 8 : 2 };
    }
    const cards = tag === 'alias' && page > 1 ? (page === 2 ? works.aliasPage2 : laterAliasWorks.get(page)) : works[tag];
    return { cards: cards || [], categories: [], currentPage: page, maxPage: tag === 'alias' ? 8 : 1 };
  },
  testAliasSourceReads: () => aliasSourceReads,
  testAliasTailRead: () => aliasTailRead,
  testReleaseAliasTail: () => releaseAliasTail(),
  testFailNextAliasTail: () => { failAliasTail = true; },
  testTagSourceReads: () => tagSourceReads,
  testLastSearch: () => lastSearch,
  testReleaseFirstTagPage: () => releaseFirstTagPage(),
  testReleaseLateTagPage: () => releaseLateTagPage(),
  post: async (url) => {
    const basic = { url, cats: ['NSFW', 'Requested'],
      tags: [{ label: '耳舐め' }, { label: 'Ear Licking' }, { label: 'おねショタ' }, { label: '18禁' }], chapters: [] };
    return url.endsWith('/1/') ? { ...basic, title: '标准视频', mediaKind: 'file', mediaSource: 'video',
      audioUrl: 'https://media.example.test/demo.mp4' } :
      { ...basic, title: '网页嵌入播放器', mediaSource: 'embedded', audioUrl: '' };
  },
  categories: async () => [],
  waitForWindow: async () => true,
  onTaskUpdate: noop, onTaskRemoved: noop, onTaskDone: noop, onSiteState: noop, onConfigChanged: noop,
  onHistoryChanged: noop, onHistoryError: noop,
});
