'use strict';

const browseFilters = (() => {
  const labels = { all: '全部署名', sfw: '全年龄', r15: '15 岁以上推荐', nsfw: '成人向' };
  const canonical = (value) => {
    const raw = String(value || '').replace(/^\/+|\/+$/g, '');
    try { return decodeURIComponent(raw).normalize('NFC').toLowerCase(); }
    catch { return raw.toLowerCase(); }
  };
  function rating(value) {
    const text = canonical(value).normalize('NFKC').trim().replace(/^rating\//, '');
    if (/^(?:r[-\s]?15|nsfw\s*\(r[-\s]?15\)|15\s*[歳岁]以上(?:推奨|推荐))$/.test(text)) return 'r15';
    if (/^(?:r[-\s]?18g(?:\s*重口)?|extreme)$/.test(text)) return 'r18g';
    if (/^(?:r[-\s]?18|nsfw(?:\s+r18)?|adult|maniax|成人向け?|成年向|18\s*禁)$/.test(text)) return 'r18';
    if (/^(?:sfw(?:\s+全年[齢龄])?|general|全年[齢龄](?:向け)?|all[-\s]+ages)$/.test(text)) return 'sfw';
    return 'unknown';
  }
  function workRating(values) {
    const ratings = new Set(values.map(rating));
    // The site's optional “extreme” tag can accompany R-15. The primary age rating wins.
    if (ratings.has('r15')) return 'r15';
    if (ratings.has('sfw')) return ratings.has('r18') ? 'unknown' : 'sfw';
    if (ratings.has('r18g')) return 'r18g';
    if (ratings.has('r18')) return 'r18';
    return 'unknown';
  }
  function cardAge(card) {
    const value = card.ageRating === undefined ? workRating(card.cats || []) : rating(card.ageRating);
    return value === 'r18' || value === 'r18g' ? 'nsfw' : value;
  }
  function filterCreditWorks(cards, age, order) {
    const results = age ? cards.filter((card) => cardAge(card) === age) : cards.slice();
    return order === 'oldest' ? results.reverse() : results;
  }
  function matches(card, group) {
    if (group.age && group.age !== 'unknown' && cardAge(card) !== group.age) return false;
    const keys = new Set([
      ...(card.tags || []), ...(card.tagKeys || []),
      ...(card.cvTags || []).map((a) => a.slug), ...(card.cvList || []).map((a) => a.slug)
    ].map(canonical));
    const termIds = new Set((card.tagTermIds || []).map(String));
    return group.sources.some(({ slug, termId }) => keys.has(canonical(slug)) || (termId && termIds.has(String(termId))));
  }

  function tagResultKey(groups) {
    return JSON.stringify(groups.map((group) => [group.age || '', !!group.credit,
      group.sources.map(({ slug, termId }) => [canonical(slug), String(termId || '')])]));
  }

  function createTagResultCache(storage, now = Date.now) {
    const key = 'renrui:tag-results:v1';
    const ttl = 60 * 60_000;
    const limit = 1_800_000;
    const valid = (entry) => typeof entry?.key === 'string' && entry.expires > now() && Array.isArray(entry.cards);
    let entries;
    const load = () => {
      if (entries) return entries;
      try {
        const saved = JSON.parse(storage?.getItem(key) || '[]');
        if (Array.isArray(saved)) return (entries = saved.filter(valid).slice(0, 5));
      } catch {}
      return (entries = []);
    };
    return {
      read(id) {
        return load().find((entry) => entry.key === id && valid(entry))?.cards;
      },
      save(id, cards) {
        // The complete result only needs display fields, not the archive's matching metadata.
        const compact = cards.map(({ id, title, link, img, rj, cats, cvList, cvTags }) => ({
          id, title, link, img, rj, cats,
          cvList: (cvList || cvTags || []).map(({ jp, slug }) => ({ jp, slug }))
        }));
        entries = [{ key: id, expires: now() + ttl, cards: compact },
          ...load().filter((entry) => entry.key !== id && valid(entry))].slice(0, 5);
        const disk = [...entries];
        while (disk.length) {
          const serialized = JSON.stringify(disk);
          if (serialized.length <= limit) {
            try { storage?.setItem(key, serialized); break; } catch {}
          }
          if (disk.length === 1) break;
          disk.pop();
        }
      }
    };
  }

  // Every match belongs to the smallest group's archive, including all its aliases.
  // Scan source pages just once; displayed pagination happens after filtering.
  async function collect(groups, read, gate = () => true, progress) {
    if (!groups.length || !gate()) return [];
    const archive = new Map();
    const options = await Promise.all(groups.map(async (group) => {
      const sources = await Promise.all(group.sources.map(async ({ slug }) => {
        if (!archive.has(slug)) archive.set(slug, read(slug, 1));
        const first = await archive.get(slug);
        return { slug, max: first.maxPage || 1, first };
      }));
      return { group, sources, cost: sources.reduce((total, source) => total + source.max, 0) };
    }));
    const seed = options.reduce((a, b) => b.cost < a.cost ? b : a);
    const remaining = groups.filter((group) => group !== seed.group);
    const seen = new Set();
    const cards = [];
    let scanned = 0;
    let total = seed.cost;
    for (const source of seed.sources) {
      for (let page = 1; page <= source.max; page++) {
        if (!gate()) return [];
        const data = page === 1 ? source.first : await read(source.slug, page);
        if (!gate()) return [];
        if (Number.isSafeInteger(data.maxPage) && data.maxPage > source.max) {
          total += data.maxPage - source.max;
          source.max = data.maxPage;
        }
        for (const card of data.cards || []) {
          if (seen.has(card.id)) continue;
          seen.add(card.id);
          if (seed.group.age && seed.group.age !== 'unknown' && cardAge(card) !== seed.group.age) continue;
          if (remaining.every((group) => matches(card, group))) cards.push(card);
        }
        scanned++;
        progress?.(scanned, total, cards);
      }
    }
    return cards;
  }
  return { labels, canonical, workRating, cardAge, filterCreditWorks, matches, collect, tagResultKey, createTagResultCache };
})();

if (typeof module === 'object') module.exports = browseFilters;
