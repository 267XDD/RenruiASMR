'use strict';

/* global dlsiteGenres */

const tagDirectory = ((rows) => {
  const groupNames = [
    ['preferences', '偏好/需求'], ['items', '物品/道具'], ['character', '角色'], ['costume', '制服/衣着/职业'],
    ['plot', '剧情/系统'], ['play', '玩法/H倾向'], ['appearance', '外貌/身体特征'], ['r18g', 'R-18G/猎奇'],
    ['rating', '作品分级'], ['other', '其他标签']
  ];
  // The official Simplified Chinese list still contains some untranslated entries.
  const localized = {
    '232': '办公室女职员（OL）', '636': '陪睡', '637': '亲吻', '638': '耳边吹气', '639': '助眠',
    '641': '打嗝', '642': '感官剥夺', '645': '交换伴侣', '646': '龟头刺激', '648': '淫纹',
    '659': '按摩', '660': '低能量系', '661': '常识改写', '663': '男性间接触', '664': '女性间接触',
    // The official Chinese page labels both of these 同居, but they have separate IDs.
    '031': '同居', '438': '恋人同居'
  };
  // Same meaning, different spelling on JapaneseASMR; do not alias a broad tag to a narrower theme.
  const extraAliases = {
    '014': ['恋人'], '016': ['Fantasy', 'ファンタジー', '奇幻'], '037': ['ボーイズラブ'],
    '048': ['Netorare'], '055': ['Emotional/Touching'], '058': ['圆满结局'],
    '060': ["Woman's Viewpoint", 'Womans Viewpoint', '女性視点'], '062': ['腿'],
    '078': ['Maid'], '124': ['手コキ', '手こき', 'Handjob'], '128': ['中出し', '中出'],
    '138': ['Fellatio', 'Blowjob'], '158': ['Yuri/Girls Love', 'Girls Love'],
    '190': ['Futanari'], '303': ['Otokonoko', '男の娘', '男之娘'],
    '220': ['Onee-san', 'Oneesan', 'Older Sister'], '227': ['Teacher', '老师'],
    '232': ['Office Lady', 'オフィスレディ'], '235': ['Elf/Fairy'], '237': ['Angel/Demon'],
    '256': ['Collar / Chain / Restraints', '首輪/鎖/拘束具'], '268': ['Sisters', '姉妹'],
    '281': ['Classmate/Colleague'], '302': ['Netori'], '432': ['女性主角'], '440': ['Affair', '外遇'],
    '442': ['耳掻き', '掏耳朵'], '489': ['ごっくん/食ザーメン', 'Swallowing'],
    '496': ['バイノーラル', 'ダミヘ', '双耳录音', '双声道'], '500': ['耳舐', '耳舔'], '502': ['男性主角'],
    '503': ['囁き', 'Whisper', '耳语'], '504': ['お姉ショタ', 'おねしょた', 'OneShota', 'Onee Shota',
      'Onee-Shota', 'Onee x Shota', 'Older Sister x Shota', 'Older Girl x Younger Boy', '姐姐×正太', '姐弟配对'],
    '514': ['Masturbation Support'], '523': ['Nipple Stimulation'],
    '524': ['Oho Voice'], '529': ['Netorase'], '636': ['Sleeping Together'], '637': ['Kiss', 'Kissing'],
    '638': ['Ear Blowing'], '639': ['Sleep Aid', 'Sleep Induction'], '641': ['げっぷ', 'Belching', 'Burping'],
    '659': ['Massage'], '660': ['Downer']
  };
  // Real source terms without an exact DLsite genre. These keep distinct keys and original archives.
  const siteTerms = [
    ['preferences', '男性向', '男性向け', 'Male Audience', 'For Men', 'Male Oriented'],
    ['preferences', '女性向', '女性向け', 'Female Audience', 'For Women', 'Female Oriented'],
    ['preferences', '低沉嗓音', '低音ボイス', '低音声', 'Low Voice', 'Deep Voice'],
    ['preferences', '吐息', 'Breathing', 'Breath Sounds'], ['preferences', '环境音', '環境音', 'Ambient Sound'],
    ['preferences', '闲聊', 'フリートーク', 'Free Talk'], ['preferences', '系列作品', 'シリーズもの', 'Serial Product'],
    ['character', '女友', '彼女', 'Girlfriend'], ['character', '外冷内热', 'クーデレ', 'Kuudere'],
    ['costume', '制服', 'Uniform'], ['plot', '催眠音声', 'Hypnotic Voice', '催眠音声'],
    ['plot', '暗示音声', 'トランス/暗示ボイス', 'Trance / Suggestion Voice'],
    ['play', '女性主导', '女性優位', 'Femdom'], ['play', '粗俗喘息', '下品な喘ぎ声', 'Coarse Moans'],
    ['play', '气味癖', '匂いフェチ', 'においフェチ', 'Smell Fetish', 'Scent Fetish'],
    ['play', '阴茎气味', 'ちん嗅ぎ', 'ちんこ嗅ぎ', 'Penis Smelling'],
    ['play', '阴茎舔舐', 'ちん舐め', 'Penis Licking'],
    ['other', '包皮垢', 'チンカス', 'ちんかす', 'Smegma'],
    ['other', '点播', 'Requested', 'リクエスト'],
    ['rating', '全年龄', '全年齢', 'SFW', 'SFW 全年龄', 'All Ages'],
    ['rating', 'R-15（15岁以上）', 'R-15', 'R15', '15禁'],
    ['rating', 'R-18（成人向）', 'R-18', '18禁', 'R18', 'NSFW', 'NSFW R18', '成人向け'],
    ['rating', 'R-18G（猎奇）', 'R-18G', 'R18G', 'R-18G 重口']
  ];
  function normalize(text) {
    return String(text || '').normalize('NFKC').toLowerCase()
      .replace(/[‘’]/g, "'").replace(/\s*\/\s*/g, '/').replace(/\s+/g, ' ').trim();
  }
  const decode = (text) => {
    try { return decodeURIComponent(String(text || '')); } catch { return String(text || ''); }
  };
  const slugKey = (slug) => decode(slug).normalize('NFC');
  const kana = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
  const han = /\p{Script=Han}/u;
  const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
  const terms = new Map(), primary = new Map(), alternate = new Map();
  const categories = { 'rating/sfw': '全年龄', 'rating/r-15': 'R-15（15岁以上）', 'rating/maniax': 'R-18（成人向）',
    'rating/extreme': 'R-18G（猎奇）', requested: '点播', otokonoko: '伪娘', futanari: '扶她' };
  function register(index, value, entry) {
    const key = normalize(value);
    if (!key) return;
    if (!index.has(key)) index.set(key, new Set());
    index.get(key).add(entry.key);
  }
  function define(key, group, label, officialLabel, spellings, official = false) {
    const entry = { key, group, label, official };
    entry.spellings = [...new Set([officialLabel, ...spellings].filter(Boolean))];
    terms.set(key, entry);
    register(primary, label, entry);
    for (const alias of entry.spellings) register(alternate, alias, entry);
  }
  for (const [id, group, officialLabel, ...aliases] of rows) {
    define('dlsite:' + id, group, localized[id] || officialLabel, officialLabel, [...aliases, ...(extraAliases[id] || [])], true);
  }
  for (const [group, label, ...aliases] of siteTerms) {
    define('local:' + normalize(label), group, label, label, aliases);
  }
  const groups = groupNames.map(([key, label]) => [key, label, [...terms.values()].filter((t) => t.group === key)
    .map(({ label, spellings }) => [label, ...spellings])]);

  function namesOf(label) {
    const names = [label];
    const pair = /^(.+?)\s*[【〔\[]([^】〕\]]+)[】〕\]]$/.exec(label);
    const inline = /^([^（(]+)[（(]([^）)]+)[）)]$/.exec(label);
    const split = pair || (inline && han.test(inline[1]) !== han.test(inline[2]) ? inline : null);
    if (split) names.push(split[2].trim(), split[1].trim());
    return names;
  }

  function resolve(names, slug, categoryMode) {
    const category = categoryMode && Object.hasOwn(categories, slug) && categories[slug];
    if (category) {
      const id = primary.get(normalize(category));
      if (id?.size === 1) return terms.get([...id][0]);
    }
    const sets = names.map(normalize).map((name) => alternate.get(name)).filter(Boolean);
    const viaAlias = sets.flatMap((set) => set.size === 1 ? [...set] : []);
    // Prefer an unambiguous spell-out in a bilingual label over ambiguous Chinese jargon, e.g. NTR.
    if (viaAlias.length) {
      const main = primary.get(normalize(names[0]));
      if (main?.size === 1 && viaAlias.includes([...main][0])) return terms.get([...main][0]);
      if (new Set(viaAlias).size === 1) return terms.get(viaAlias[0]);
    }
    const main = primary.get(normalize(names[0]));
    if (main?.size === 1) return terms.get([...main][0]);
    for (const name of names.slice(1)) {
      const p = primary.get(normalize(name));
      if (p?.size === 1) return terms.get([...p][0]);
    }
    const route = normalize(decode(slug).replace(/[-_]+/g, ' '));
    const routeKeys = alternate.get(route) || primary.get(route);
    if (routeKeys?.size === 1) return terms.get([...routeKeys][0]);
    return null;
  }

  function describe(label, slug, categoryMode = false) {
    const names = namesOf(label);
    const known = resolve(names, slug, categoryMode);
    if (known) return { ...known, untranslated: false, names };
    const original = names.length > 1 ? names[1] : label;
    const year = /^(19\d{2}|20\d{2})(?:年)?$/.exec(normalize(original));
    if (year) return { key: 'year:' + year[1], group: 'other', label: year[1] + '年', names };
    return { key: 'source:' + normalize(original), group: 'other', label: original, names, untranslated: true };
  }

  function build(tags, { reference = false } = {}) {
    const entries = new Map();
    const add = (term) => {
      const entry = { key: term.key, label: term.label, group: term.group, official: !!term.official,
        untranslated: !!term.untranslated, sources: [], terms: new Set([term.label, ...(term.spellings || [])].map(normalize)) };
      entries.set(term.key, entry);
      return entry;
    };
    if (reference) for (const term of terms.values()) if (term.official || term.group === 'rating') add(term);
    for (const { slug, label, termId } of tags) {
      if (!slug || !label) continue;
      const term = describe(label, slug);
      const entry = entries.get(term.key) || add(term);
      const old = entry.sources.find((s) => slugKey(s.slug) === slugKey(slug));
      if (!old) entry.sources.push({ slug, label, ...(termId ? { termId } : {}) });
      else if (termId && !old.termId) old.termId = termId;
      for (const text of [label, ...term.names, decode(slug)]) entry.terms.add(normalize(text));
    }
    return [...entries.values()].sort((a, b) => collator.compare(a.label, b.label));
  }

  function search(entries, text) {
    const normalized = normalize(text);
    const chinesePair = normalized.replace(/([\p{Script=Han}])\s*[×xX*]\s*(?=[\p{Script=Han}])/gu, '$1');
    const words = chinesePair.split(' ').filter(Boolean);
    return entries.filter((entry) => words.every((word) => [...entry.terms].some((term) => term.includes(word))));
  }

  function chips(tags = []) {
    const result = new Map();
    for (const tag of tags) {
      const raw = typeof tag === 'string' ? tag : tag?.label;
      if (!raw) continue;
      const term = describe(raw, tag.slug);
      const current = result.get(term.key);
      if (current) current.original.add(raw);
      else result.set(term.key, { label: term.label, original: new Set([raw]), untranslated: !!term.untranslated });
    }
    return [...result.values()].map((tag) => ({ ...tag, original: [...tag.original].join(' / ') }));
  }

  const label = (raw, slug) => describe(raw || slug || '', slug, true).label;
  const feature = (entry) => entry.key === 'dlsite:504';
  const sortAvailable = (a, b) => Number(feature(b)) - Number(feature(a)) ||
    Number(!!b.sources.length) - Number(!!a.sources.length) || collator.compare(a.label, b.label);
  return { groups, build, search, chips, label, sortAvailable };
})(typeof module === 'object' ? require('./dlsite-genres') : dlsiteGenres);

if (typeof module === 'object') module.exports = tagDirectory;
