'use strict';

const { canonical } = require('../renderer/browse-filters');
const { nameKey, parseCvLabel } = require('./work-labels');

function decodeTagSlug(slug) {
  try { return decodeURIComponent(slug).normalize('NFC'); } catch { return slug; }
}

function tagSource(el, $) {
  const a = $(el);
  let url;
  try { url = new URL(a.attr('href'), 'https://japaneseasmr.com/'); } catch { return null; }
  if (!['japaneseasmr.com', 'www.japaneseasmr.com'].includes(url.hostname)) return null;
  const slug = /^\/tag\/([^/]+)\/?$/.exec(url.pathname)?.[1];
  if (!slug) return null;
  const id = /(?:^|\s)tag-link-(\d+)(?:\s|$)/.exec(a.attr('class') || '')?.[1];
  return { slug, ...(id ? { termId: id } : {}) };
}

function readCvDirectory($) {
  const map = new Map(), keys = new Map();
  const panelSelector = '.ui-tabs-panel, [role="tabpanel"], .wpb_tab, .vc_tta-panel';
  const panels = $(panelSelector);
  const root = $('.site-column-content').length ? $('.site-column-content') : $.root();
  const scopes = panels.length ? panels : root;
  scopes.find('a[href*="/tag/"]').each((_, el) => {
    const source = tagSource(el, $);
    const text = $(el).text().replace(/\s+/g, ' ').trim();
    if (!source || !text || text === '?' || text === '（空）' || /^\d+$/.test(source.slug)) return;
    const key = canonical(source.slug);
    if (!keys.has(key)) {
      keys.set(key, source.slug);
      map.set(source.slug, { ...parseCvLabel(text), ...(source.termId ? { termId: source.termId } : {}) });
    }
    const entry = map.get(keys.get(key));
    if (source.termId && !entry.termId) entry.termId = source.termId;
  });
  return map;
}

function readWorkTags($, actors) {
  const actorSlugs = new Set(actors.filter((actor) => actor.slug).map((actor) => decodeTagSlug(actor.slug)));
  const actorNames = new Set(actors.flatMap((actor) => [actor.jp, actor.en, actor.raw]).filter(Boolean).map(nameKey));
  const tags = [];
  $('a[rel~="tag"]:not([rel~="category"])').each((_, el) => {
    const label = $(el).text().replace(/\s+/g, ' ').trim();
    const source = tagSource(el, $);
    if (!label || (source && actorSlugs.has(decodeTagSlug(source.slug))) || actorNames.has(nameKey(label))) return;
    tags.push({ ...source, label });
  });
  return tags;
}

module.exports = { readCvDirectory, readWorkTags, tagSource, decodeTagSlug };
