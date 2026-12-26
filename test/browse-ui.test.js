'use strict';
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false, width: 1280, height: 840,
    webPreferences: {
      preload: path.join(__dirname, 'browse-ui-preload.js'),
      partition: 'browse-ui-' + process.pid
    },
  });
  await win.loadFile(path.join(__dirname, '../renderer/index.html'));
  const result = await win.webContents.executeJavaScript(`(async () => {
    const wait = (selector, check = () => true) => new Promise((resolve, reject) => {
      let tries = 0;
      const tick = setInterval(() => {
        const node = document.querySelector(selector);
        const ready = node && check(node);
        if (ready || ++tries > 100) {
          clearInterval(tick);
          if (ready) resolve(node); else reject(new Error(selector + ' not ready'));
        }
      }, 10);
    });
    const click = async (selector) => (await wait(selector)).click();
    const type = async (selector, value) => {
      const input = await wait(selector);
      input.focus();
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return input;
    };
    const key = (input, key, extra = {}) => input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...extra }));
    await click('[data-view="cv"]');
    await wait('#cvGrid [data-cv="voice"]');
    const directory = [...document.querySelectorAll('#cvGrid [data-cv]')].map((a) => a.dataset.cv);
    await click('#cvAgeTabs [data-age="nsfw"]');
    const indexing = document.querySelector('#cvHint').textContent;
    await wait('#cvGrid [data-cv="alias"]');
    const aliases = [...document.querySelectorAll('#cvGrid [data-cv]')].map((a) => a.dataset.cv);
    await click('#cvGrid [data-cv="alias"]');
    await wait('#cvPostGrid .card-title');
    const aliasWorks = document.querySelector('#cvPostGrid').textContent;
    const cleanCardCredit = document.querySelector('#cvPostGrid [data-card-id="3"] .card-actors').textContent.trim();
    const cvProgress = (await wait('#cvSubDesc', (node) =>
      window.api.testAliasTailRead() && node.textContent.includes('7 / 8'))).textContent;
    const cvPartialPager = document.querySelector('#cvPager').textContent;
    await click('#cvPager [data-pg="2"]');
    const cvPartialTail = [...document.querySelectorAll('#cvPostGrid .card-title')].map((item) => item.textContent);
    await click('#btnCvToTags');
    await click('#btnApplyTags');
    await wait('#tagGrid .card-title');
    const tagProgress = document.querySelector('#tagResultStatus').textContent;
    const tagPartialPager = document.querySelector('#tagPager').textContent;
    await click('#btnApplyTags');
    await click('#tagPager [data-pg="2"]');
    const tagPartialTail = [...document.querySelectorAll('#tagGrid .card-title')].map((item) => item.textContent);
    const sharedReadsWhilePending = window.api.testAliasSourceReads();
    window.api.testReleaseAliasTail();
    await wait('#tagResultStatus', (node) => node.textContent.includes('共 19 部'));
    await wait('#cvSubDesc', (node) => node.textContent.includes('共 19 部'));
    const cvCount = document.querySelector('#cvSubDesc').textContent;
    const cvPages = document.querySelector('#cvPager .pg-info:last-child').textContent;
    const cvTail = [...document.querySelectorAll('#cvPostGrid .card-title')].map((item) => item.textContent);
    const tagCount = document.querySelector('#tagResultStatus').textContent;
    const tagPages = document.querySelector('#tagPager .pg-info:last-child').textContent;
    const tagTail = [...document.querySelectorAll('#tagGrid .card-title')].map((item) => item.textContent);
    const keptPages = [...document.querySelectorAll('#cvPager [aria-current="page"], #tagPager [aria-current="page"]')]
      .map((node) => node.textContent);
    const sharedReads = window.api.testAliasSourceReads();
    window.api.testFailNextAliasTail();
    await click('#btnRefresh');
    const archiveError = (await wait('#tagGrid .err-row', (node) => node.textContent.includes('模拟归档页超时'))).textContent;
    const busyAfterFailure = document.querySelector('#tagGrid').hasAttribute('aria-busy');
    const failedPager = document.querySelector('#tagPager').textContent;
    await click('#tagGrid [data-retry]');
    await wait('#tagResultStatus', (node) => node.textContent.includes('共 19 部'));
    const readsAfterRetry = window.api.testAliasSourceReads();
    await click('#btnClearTags');
    await click('[data-view="cv"]');
    await click('#btnCvOrder');
    const oldestFirst = (await wait('#cvPostGrid .card-title')).textContent;
    await click('#cvAgeTabs [data-age="r15"]');
    await click('#cvGrid [data-cv="alias"]');
    await wait('#cvPostGrid .card-title');
    const teenWorks = document.querySelector('#cvPostGrid').textContent;
    await click('[data-view="tags"]');
    await click('#tagGroups [data-group="plot"]');
    await wait('#tagCloud [data-tag="dlsite:504"]');
    const pairLabel = document.querySelector('#tagCloud [data-tag="dlsite:504"]').textContent.trim();
    const catalogGroups = [...document.querySelectorAll('#tagGroups [data-group]')].map((node) => node.textContent);
    await type('#tagFilter', '姐姐x正太');
    const pairSearch = (await wait('#tagCloud [data-tag="dlsite:504"]')).textContent.trim();
    await click('#tagCloud [data-tag="dlsite:504"]');
    await click('#btnApplyTags');
    const pairWork = (await wait('#tagGrid [data-card-id="12"] .card-title')).textContent;
    await click('#btnClearTags');
    await type('#tagFilter', '魔法');
    const pairReference = (await wait('#tagCloud .reference', (node) => node.textContent.includes('魔法'))).tagName;
    await type('#tagFilter', 'Netorare');
    await click('#tagCloud [data-tag="dlsite:048"]');
    await click('#btnApplyTags');
    await wait('#tagResultStatus', (node) => node.textContent.includes('1 / 10'));
    const earlyTitles = [...document.querySelectorAll('#tagGrid .card-title')].map((item) => item.textContent);
    window.api.testReleaseFirstTagPage();
    const progress = await wait('#tagResultStatus', (node) => node.textContent.includes('7 / 10'));
    const partial = { status: progress.textContent, pager: document.querySelector('#tagPager').textContent,
      cards: document.querySelectorAll('#tagGrid .card-title').length };
    await click('#btnApplyTags');
    await click('#tagPager [data-pg="2"]');
    partial.tailSize = document.querySelectorAll('#tagGrid .card-title').length;
    window.api.testReleaseLateTagPage();
    await wait('#tagResultStatus', (node) => node.textContent.includes('共 24 部'));
    const fullTag = {
      count: document.querySelector('#tagResultStatus').textContent,
      pager: document.querySelector('#tagPager').textContent,
      pageAfterScan: document.querySelector('#tagPager [aria-current="page"]').textContent,
      tail: [...document.querySelectorAll('#tagGrid .card-title')].map((item) => item.textContent),
    };
    await click('#tagPager [data-pg="1"]');
    fullTag.firstSize = document.querySelectorAll('#tagGrid .card-title').length;
    fullTag.reads = window.api.testTagSourceReads();
    await click('#btnClearTags');
    await click('#tagCloud [data-tag="dlsite:048"]');
    await click('#btnApplyTags');
    fullTag.cachedCount = document.querySelector('#tagResultStatus').textContent;
    fullTag.cachedReads = window.api.testTagSourceReads();
    await click('#btnRefresh');
    await wait('#tagResultStatus', (node) => node.textContent.includes('共 24 部'));
    fullTag.refreshReads = window.api.testTagSourceReads();
    await click('#tagGrid [data-card-id="1"] .card-open');
    await wait('#btnDownload:not([disabled])');
    const detailTags = [...document.querySelectorAll('#dTags .chip')].map((node) => [node.textContent, node.dataset.copy]);
    const detailBadges = [...document.querySelectorAll('#dBadges .badge')].map((node) => node.textContent);
    const directPreview = document.querySelector('#preAudio').src;
    await click('#btnDownload');
    const directNoConcurrency = (await wait('#dlModal[open] #dlConcRow')).hidden;
    await click('#dlModal [data-close]');
    await click('#detail [data-close]');
    await click('#tagGrid [data-card-id="3"] .card-open');
    const embeddedMessage = (await wait('#pStatus', (node) => node.textContent.includes('网页有播放器'))).textContent;
    const embeddedBrowserEnabled = !document.querySelector('#btnOpenSite').disabled;
    const embeddedDownloadDisabled = document.querySelector('#btnDownload').disabled;
    await click('#detail [data-close]');
    const tagInput = await type('#tagFilter', 'neto');
    const tagCompletion = (await wait('#tagFilter-suggestions [role="option"]')).querySelector('span').textContent;
    key(tagInput, 'ArrowDown');
    key(tagInput, 'Enter');
    const completedTag = tagInput.value;
    await type('#tagFilter', '');
    const tagHistory = (await wait('#tagFilter-suggestions [role="option"]')).textContent;
    await click('#btnTagActors');
    const pickerAges = [...document.querySelectorAll('#tagActorAgeTabs [data-age]')].map((node) => node.dataset.age);
    const pickerAll = [...document.querySelectorAll('#tagActorList .cv-card')].map((node) => node.dataset.slug);
    await click('#tagActorAgeTabs [data-age="sfw"]');
    await wait('#tagActorList [data-slug="voice"]');
    const pickerSfw = [...document.querySelectorAll('#tagActorList .cv-card')].map((node) => node.dataset.slug);
    await click('#tagActorList [data-slug="voice"]');
    const scopedCredit = (await wait('#tagSelection [data-remove-filter="cv:voice:sfw"]')).textContent;
    await click('#tagSelection [data-remove-filter="cv:voice:sfw"]');
    await click('#tagActorAgeTabs [data-age="all"]');
    const search = await type('#tagActorSearch', 'Voice A');
    const voiceCompletion = (await wait('#tagActorSearch-suggestions [role="option"]')).querySelector('span').textContent;
    key(search, 'ArrowDown');
    key(search, 'Enter');
    await click('#tagActorList [data-slug="voice"]');
    await click('#btnApplyTags');
    await wait('#tagResultStatus', (node) => node.textContent.includes('共 1 部'));
    const selected = document.querySelector('#tagSelectionCount').textContent;
    const titles = [...document.querySelectorAll('#tagGrid .card-title')].map((item) => item.textContent);
    const globalInput = await type('#search', 'Voice A');
    key(globalInput, 'Enter', { isComposing: true });
    const duringComposition = window.api.testLastSearch();
    const globalCompletion = (await wait('#search-suggestions [role="option"]')).querySelector('span').textContent;
    key(globalInput, 'ArrowDown');
    key(globalInput, 'Enter');
    await wait('#searchTitle', (node) => node.textContent.includes('声優 A'));
    const globalQuery = window.api.testLastSearch();
    await type('#search', '');
    const globalHistory = (await wait('#search-suggestions [role="option"]')).textContent;
    await click('.topbar .search-clear-recent:not([hidden])');
    const cleared = globalInput.getAttribute('aria-expanded') === 'false';
    await click('[data-view="tags"]');
    return {
      directory, indexing, aliases, teenWorks, cvCount, tagCount, cvPages, tagPages, cvTail, tagTail, sharedReads,
      aliasWorks, cleanCardCredit, cvProgress, tagProgress, cvPartialPager, tagPartialPager, cvPartialTail, tagPartialTail,
      sharedReadsWhilePending, keptPages, archiveError, busyAfterFailure, failedPager, readsAfterRetry, oldestFirst,
      earlyTitles, partial, fullTag, pairLabel, pairSearch, pairWork, pairReference, catalogGroups, detailTags, detailBadges,
      tagCompletion, completedTag, tagHistory, pickerAges, pickerAll, pickerSfw, scopedCredit, voiceCompletion,
      selected, titles, duringComposition, globalCompletion, globalQuery, globalHistory, cleared,
      directPreview, directNoConcurrency, embeddedMessage, embeddedBrowserEnabled, embeddedDownloadDisabled
    };
  })()`);
  assert.deepEqual(result.directory, ['voice', 'alias', 'other']);
  assert.match(result.indexing, /正在索引/);
  assert.deepEqual(result.aliases, ['alias']);
  assert.match(result.aliasWorks, /其他声优作品/);
  assert.equal(result.cleanCardCredit, '御子柴泉');
  assert.doesNotMatch(result.aliasWorks, /错误分级作品|十五岁分级作品/);
  assert.match(result.cvProgress, /正在核对 7 \/ 8 页 · 已找到 17 部/);
  assert.match(result.tagProgress, /正在核对 7 \/ 8 页 · 已找到 17 部/);
  assert.doesNotMatch(result.cvPartialPager + result.tagPartialPager, /共 \d+ 页|继续查找/);
  assert.deepEqual(result.cvPartialTail, ['归档作品 7-3']);
  assert.deepEqual(result.tagPartialTail, result.cvPartialTail);
  assert.equal(result.sharedReadsWhilePending, 8);
  assert.deepEqual(result.keptPages, ['2', '2']);
  assert.match(result.cvCount, /共 19 部/);
  assert.match(result.tagCount, /共 19 部/);
  assert.equal(result.tagPages, result.cvPages);
  assert.deepEqual(result.tagTail, result.cvTail);
  assert.ok(result.tagTail.includes('归档作品 8-3'));
  assert.equal(result.sharedReads, 8);
  assert.match(result.archiveError, /模拟归档页超时/);
  assert.equal(result.busyAfterFailure, false);
  assert.equal(result.failedPager, '');
  assert.equal(result.readsAfterRetry, 24);
  assert.equal(result.oldestFirst, '归档作品 8-3');
  assert.match(result.teenWorks, /十五岁分级作品/);
  assert.doesNotMatch(result.teenWorks, /其他声优作品|错误分级作品/);
  assert.deepEqual(result.earlyTitles, ['组合匹配作品', '其他声优作品']);
  assert.match(result.partial.status, /7 \/ 10/);
  assert.doesNotMatch(result.partial.pager, /共 \d+ 页|继续查找/);
  assert.equal(result.partial.cards, 16);
  assert.equal(result.partial.tailSize, 4);
  assert.match(result.fullTag.count, /共 24 部/);
  assert.match(result.fullTag.pager, /共 2 页/);
  assert.doesNotMatch(result.fullTag.pager, /继续查找|当前结果/);
  assert.equal(result.fullTag.firstSize, 16);
  assert.equal(result.fullTag.pageAfterScan, '2');
  assert.equal(result.fullTag.tail.length, 8);
  assert.ok(result.fullTag.tail.includes('标签归档 8-3'));
  assert.ok(result.fullTag.tail.includes('日文同义标签末页'));
  assert.equal(result.fullTag.reads, 10);
  assert.match(result.fullTag.cachedCount, /共 24 部/);
  assert.equal(result.fullTag.cachedReads, 10);
  assert.equal(result.fullTag.refreshReads, 20);
  assert.match(result.selected, /2/);
  assert.deepEqual(result.titles, ['组合匹配作品']);
  assert.equal(result.pairLabel, '姐姐正太');
  assert.equal(result.pairSearch, result.pairLabel);
  assert.equal(result.pairWork, '归类测试作品');
  assert.equal(result.pairReference, 'SPAN');
  assert.deepEqual(result.catalogGroups.slice(0, 8), ['偏好/需求', '物品/道具', '角色', '制服/衣着/职业',
    '剧情/系统', '玩法/H倾向', '外貌/身体特征', 'R-18G/猎奇']);
  assert.deepEqual(result.detailTags, [['舔耳', '舔耳'], ['姐姐正太', '姐姐正太'], ['R-18（成人向）', 'R-18（成人向）']]);
  assert.deepEqual(result.detailBadges, ['R-18（成人向）', '点播']);
  assert.equal(result.tagCompletion, '被寝取/NTR');
  assert.equal(result.completedTag, result.tagCompletion);
  assert.match(result.tagHistory, /被寝取.*最近搜索/);
  assert.deepEqual(result.pickerAges, ['all', 'sfw', 'r15', 'nsfw']);
  assert.deepEqual(result.pickerAll, result.directory);
  assert.deepEqual(result.pickerSfw, ['voice', 'alias']);
  assert.match(result.scopedCredit, /声優 A · 全年龄/);
  assert.equal(result.voiceCompletion, '声優 A');
  assert.equal(result.duringComposition, null);
  assert.equal(result.globalCompletion, '声優 A');
  assert.equal(result.globalQuery, '声優 A');
  assert.match(result.globalHistory, /声優 A.*最近搜索/);
  assert.equal(result.cleared, true);
  assert.equal(result.directPreview, 'https://media.example.test/demo.mp4');
  assert.equal(result.directNoConcurrency, true);
  assert.match(result.embeddedMessage, /网页有播放器.*在浏览器打开/);
  assert.equal(result.embeddedBrowserEnabled, true);
  assert.equal(result.embeddedDownloadDisabled, true);
  if (process.env.RENRUI_TEST_CAPTURE) {
    await win.webContents.executeJavaScript(`document.querySelector('#content').scrollTo(0, 0)`);
    fs.writeFileSync(path.join(process.env.RENRUI_TEST_CAPTURE, 'tag-filters.png'), (await win.webContents.capturePage()).toPNG());
    await win.webContents.executeJavaScript(`new Promise((resolve) => {
      document.querySelector('[data-view="cv"]').click();
      document.querySelector('#content').scrollTo(0, 0);
      setTimeout(resolve, 200);
    })`);
    fs.writeFileSync(path.join(process.env.RENRUI_TEST_CAPTURE, 'voice-ratings.png'), (await win.webContents.capturePage()).toPNG());
  }
  console.log('PASS: Electron UI shares the voice picker, combines rating filters, and autocompletes local search history');
  app.exit(0);
}).catch((error) => {
  console.error(error);
  app.exit(1);
});
