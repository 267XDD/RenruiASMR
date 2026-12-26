'use strict';

const { canonical, cardAge } = require('../renderer/browse-filters');

const archives = { sfw: ['sfw'], r15: ['r-15'], nsfw: ['maniax', 'extreme'] };
const groups = Object.keys(archives);
const blank = (age) => ({ actors: [], sources: archives[age].map((slug) => ({ slug, next: 1, max: 0 })), turn: 0 });

function archiveMaxPage($, base, page) {
  const expected = new URL(base).pathname.split('/').at(-2);
  if (!$('body').hasClass(`category-${expected}`)) throw new Error(`来源没有返回分级归档 ${expected}`);
  const nav = $('.navigation.pagination, .paging-navigation, nav.pagination');
  const current = nav.find('.page-numbers[aria-current="page"], .page-numbers.current').first().text().trim();
  if ((current && Number(current) !== page) || (!current && page > 1)) {
    throw new Error(`来源没有返回所请求的第 ${page} 页`);
  }
  let max = page;
  nav.find('a[href]').each((_, el) => {
    let href;
    try { href = new URL($(el).attr('href'), base).href; } catch { return; }
    if (!href.startsWith(base + 'page/')) return;
    const number = /^([1-9]\d*)\/?$/.exec(href.slice((base + 'page/').length))?.[1];
    if (number) max = Math.max(max, Number(number));
  });
  return max;
}

function createRatingIndex({ saved, read, save }) {
  const data = Object.fromEntries(groups.map((age) => [age, blank(age)]));
  const actorSets = {};
  for (const age of groups) {
    const prior = saved?.version === 1 ? saved.groups?.[age] : null;
    if (prior && Array.isArray(prior.actors) && prior.sources?.length === archives[age].length &&
      Number.isInteger(prior.turn) && prior.turn >= 0 && prior.turn < archives[age].length &&
      prior.sources.every((s, i) => s?.slug === archives[age][i] && Number.isInteger(s.next) &&
        Number.isInteger(s.max) && s.max >= 0 && s.next >= 1 && s.next <= s.max + 1)) {
      data[age] = prior;
    }
    actorSets[age] = new Set(data[age].actors);
  }

  const requests = new Map();
  let write = Promise.resolve();
  function persist() {
    write = write.catch(() => {}).then(() => save({ version: 1, groups: data }));
    return write;
  }
  function snapshot(age) {
    const { sources, actors } = data[age];
    const scanned = sources.reduce((sum, source) => sum + source.next - 1, 0);
    const total = sources.every((source) => source.max) ? sources.reduce((sum, source) => sum + source.max, 0) : null;
    return { actors: [...actors], scanned, total, complete: total !== null && scanned === total };
  }

  function advance(age, directory) {
    if (requests.has(age)) return requests.get(age);
    const request = (async () => {
      const bucket = data[age];
      const next = bucket.sources.findIndex((_, i, all) => {
        const source = all[(bucket.turn + i) % all.length];
        return !source.max || source.next <= source.max;
      });
      if (next < 0) return snapshot(age);
      const index = (bucket.turn + next) % bucket.sources.length;
      const source = bucket.sources[index];
      const { cards, maxPage } = await read(source.slug, source.next);
      if (!cards.length || !Number.isSafeInteger(maxPage) || maxPage < source.next) {
        throw new Error(`分级归档 ${source.slug} 的第 ${source.next} 页没有返回有效作品`);
      }
      const bySlug = new Map(), byTerm = new Map();
      for (const [slug, info] of directory) {
        bySlug.set(canonical(slug), slug);
        if (info.termId) byTerm.set(String(info.termId), slug);
      }
      const known = actorSets[age];
      const record = (slug) => { if (slug && !known.has(slug)) { known.add(slug); bucket.actors.push(slug); } };
      for (const card of cards) {
        if (cardAge(card) !== age) continue;
        for (const key of [...(card.tagKeys || []), ...(card.cvTags || []).map((actor) => actor.slug)]) {
          record(bySlug.get(canonical(key)));
        }
        for (const term of card.tagTermIds || []) record(byTerm.get(String(term)));
      }
      // The latest archive size can change while a multi-session scan is in progress.
      source.max = maxPage;
      source.next++;
      bucket.turn = (index + 1) % bucket.sources.length;
      await persist();
      return snapshot(age);
    })().finally(() => { requests.delete(age); });
    requests.set(age, request);
    return request;
  }

  async function reset(age) {
    if (requests.has(age)) await requests.get(age).catch(() => {});
    data[age] = blank(age);
    actorSets[age] = new Set();
    await persist();
    return snapshot(age);
  }

  return { all: () => Object.fromEntries(groups.map((age) => [age, snapshot(age)])), advance, reset };
}

module.exports = { archives, archiveMaxPage, createRatingIndex };
