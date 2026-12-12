'use strict';

const japanese = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const nameKey = (s) => s.normalize('NFKC').toLowerCase().replace(/^@|\s+/g, '');

function parseCvLabel(raw) {
  const text = raw.replace(/\s+/g, ' ').trim();
  // Match the outer delimiter only. A Japanese alias may have its own parentheses.
  const pair = /^(.*?)\s*【([^【】]+)】$/.exec(text)
    || /^(.*?)\s*\[([^\[\]]+)\]$/.exec(text)
    || /^(.*?)\s*（([^（）]+)）$/.exec(text)
    || /^(.*?)\s*\(([^()]+)\)$/.exec(text);
  let en = text, jp = '';
  if (pair && japanese.test(pair[2])) {
    en = pair[1].trim();
    jp = pair[2].trim().replace(/^(.+?)[(（][^()（）]+[)）]$/, '$1').trim();
  } else if (pair && japanese.test(pair[1])) {
    jp = pair[1].trim();
    en = pair[2].trim();
  }
  jp = jp.replace(/[】\]」』］\s]+$/, '');
  if (!jp && japanese.test(en)) en = en.replace(/[】\]」』］\s]+$/, '');
  return { en, jp, label: jp || en, raw: text };
}

function titleCredits(title) {
  const names = [];
  for (const m of title.matchAll(/[【\[（(「]\s*(?:CV|ＣＶ|声優)\s*[:：]\s*([^】\]）)」]+)[】\]）)」]/gi)) {
    names.push(m[1].trim());
  }
  return names.filter(Boolean).join('、');
}

// Some archive excerpts start inside 【CV:…】 and continue through the work title.
// Stop before splitting names: punctuation later in the title is not a CV separator.
function creditText(value) {
  const text = value.trim();
  const explicit = titleCredits(text);
  if (explicit) return explicit;
  const body = text.replace(/^(?:CV|ＣＶ|声優)\s*[:：]\s*/i, '');
  const prefix = /^([^【\[［「『】\]］」』]+)[】\]］」』]/.exec(body);
  return (prefix ? prefix[1] : body).trim();
}

function readCredits(scope, title = '') {
  const field = scope.find('#voice_actors, .voice_actors, .voice-actors').first();
  const fallback = titleCredits(title || scope.find('h2.entry-title').first().text());
  if (!field.length && !scope.is('li')) return fallback;
  const copy = (field.length ? field : scope).clone();
  // A title like 【CV:名前】作品名 (社团) is not a metadata row.
  if (!field.length) copy.find('h2, .entry-title, script, style, time').remove();
  copy.find('br').replaceWith(field.length ? '、' : '\n');
  copy.find('a + a').each((_, el) => {
    const prev = el.prev;
    if (prev?.type === 'tag' || (prev?.type === 'text' && !prev.data.trim())) copy.find(el).before('、');
  });
  if (field.length) return creditText(copy.text().replace(/、+/g, '、').replace(/^\s*CV\s+/i, '')) || fallback;
  copy.find('div,p,li,h2,time').after('\n');
  const line = copy.text().match(/(?:^|[\s【\[（(])(?:CV|ＣＶ|声優)\s*[:：][ \t]*([^\r\n]+)/i);
  const credit = line?.[1].trim() || '';
  return creditText(credit) || fallback;
}

// 以署名顺序为准；标签和索引只补日文名、链接，不能丢掉未命中的人。
function resolveActors(cv, candidates = [], index = {}) {
  const local = new Map();
  for (const actor of candidates) {
    for (const alias of [actor.en, actor.jp, actor.raw]) {
      if (!alias) continue;
      const key = nameKey(alias);
      if (!local.has(key) || actor.jp) local.set(key, actor);
    }
  }
  const result = new Map();
  for (const part of creditText(cv).split(/[,，、;；\/／&＆|｜\n]+/)) {
    let raw = part.trim().replace(/^[【\[]?\s*(?:CV|ＣＶ|声優)\s*[:：]\s*/i, '');
    if (!/[【\[]/.test(raw)) raw = raw.split(/[】\]]/)[0].trim();
    if (/^[【\[][^】\]]+[】\]]$/.test(raw)) raw = raw.slice(1, -1).trim();
    if (!raw) continue;
    const parsed = parseCvLabel(raw);
    const keys = [raw, parsed.jp, parsed.en].filter(Boolean).map(nameKey);
    const tag = keys.map(k => local.get(k)).find(Boolean);
    const slug = keys.map(k => index.byName?.get(k)).find(Boolean);
    const hit = (tag?.slug && index.map?.get(tag.slug)) || index.map?.get(slug);
    const jp = creditText(tag?.jp || hit?.jp || parsed.jp || (japanese.test(raw) ? raw : ''))
      .trim().replace(/^[【\[「『［]+\s*/, '').replace(/[】\]」』］\s]+$/, '');
    const actor = { ...parsed, ...(tag || hit), slug: tag?.slug || slug || '', jp, label: jp || raw };
    const key = nameKey(actor.label);
    if (!result.has(key) || !result.get(key).slug) result.set(key, actor);
  }
  return [...result.values()];
}

const translations = new Map([
  ['affair', '浮気'], ['cheating/adultery', '浮気'], ['cuckoldry (netorase)', '寝取らせ'],
  ['femdom', '女性優位'], ['oho voice', 'オホ声'], ['vulgar moans', '下品な喘ぎ声'],
  ['binaural', 'バイノーラル'], ['ear cleaning', '耳かき'], ['whispering', 'ささやき'],
  ['ear licking', '耳舐め'], ['healing', '癒し']
]);

function japaneseTags(tags, actors) {
  const names = new Map(actors.filter(a => a.jp && a.en).map(a => [nameKey(a.en), a.jp]));
  const labels = new Set();
  for (const raw of tags) {
    const { jp } = parseCvLabel(raw);
    const label = jp || names.get(nameKey(raw)) || translations.get(raw.toLowerCase()) ||
      (japanese.test(raw) ? raw : /^\d{4}$/.test(raw) ? `${raw}年` : '');
    if (label) labels.add(label);
  }
  return [...labels];
}

module.exports = { nameKey, parseCvLabel, readCredits, resolveActors, japaneseTags, titleCredits };
