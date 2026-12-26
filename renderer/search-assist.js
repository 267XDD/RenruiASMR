'use strict';

const searchAssist = (() => {
  const normalize = (text) => String(text ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
  const clean = (text) => String(text ?? '').trim().slice(0, 240);
  function history(storage, scope) {
    const key = 'renrui:recent-search:v1:' + scope;
    let values = [];
    try {
      const parsed = JSON.parse(storage?.getItem(key) || '[]');
      if (Array.isArray(parsed)) values = parsed.filter((x) => typeof x === 'string' && x.trim()).map(clean).slice(0, 12);
    } catch {}
    function save() {
      try { storage?.setItem(key, JSON.stringify(values)); } catch {}
    }
    return {
      list: () => values.slice(),
      add(text) {
        const value = clean(text), unique = normalize(value);
        if (!unique) return;
        values = [value, ...values.filter((x) => normalize(x) !== unique)].slice(0, 12);
        save();
      },
      clear() { values = []; save(); }
    };
  }

  function suggestions(text, recent, candidates, limit = 8) {
    const query = normalize(text);
    if (!query) return recent.slice(0, limit).map((value) => ({ value, kind: '最近搜索' }));
    const words = query.split(' ');
    const matches = new Map();
    function add(entry, index, isHistory = false) {
      const key = normalize(entry.value);
      if (!key) return;
      const names = [key, ...(entry.aliases || [])].map(normalize).filter(Boolean);
      const rank = names.some((name) => name.startsWith(query)) ? 0 :
        names.some((name) => name.includes(query)) ? 1 :
          words.every((word) => names.some((name) => name.includes(word))) ? 2 : -1;
      if (rank === -1) return;
      const score = rank * 2 + (isHistory ? 0 : 1);
      if (!matches.has(key) || matches.get(key).score > score) matches.set(key, { entry, score, index });
    }
    recent.forEach((value, i) => add({ value, kind: '最近搜索' }, i, true));
    candidates.forEach((entry, i) => add(entry, recent.length + i));
    return [...matches.values()].sort((a, b) => a.score - b.score || a.index - b.index)
      .slice(0, limit).map(({ entry }) => entry);
  }

  function bind(input, { candidates, onSubmit, storage, scope }) {
    const recent = history(storage, scope);
    const host = input.parentElement;
    const doc = input.ownerDocument;
    const popup = doc.createElement('div');
    popup.className = 'search-suggestions';
    popup.hidden = true;
    const list = doc.createElement('div');
    list.id = input.id + '-suggestions';
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-label', '搜索建议');
    const clear = doc.createElement('button');
    clear.type = 'button';
    clear.className = 'search-clear-recent';
    clear.textContent = '清空搜索历史';
    popup.append(list, clear);
    host.append(popup);
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-controls', list.id);
    input.setAttribute('aria-expanded', 'false');
    let rows = [], selected = -1, composing = false;
    function close() {
      popup.hidden = true;
      rows = [];
      selected = -1;
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
    }
    function update() {
      if (composing || doc.activeElement !== input) return;
      const past = recent.list();
      const typing = !!normalize(input.value);
      rows = suggestions(input.value, past, typing ? candidates() : []);
      selected = -1;
      input.removeAttribute('aria-activedescendant');
      list.replaceChildren(...rows.map(({ value, kind }, i) => {
        const row = doc.createElement('div');
        row.id = list.id + '-' + i;
        row.dataset.suggestion = String(i);
        row.className = 'search-suggestion';
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', 'false');
        const name = doc.createElement('span'), type = doc.createElement('small');
        name.textContent = value;
        type.textContent = kind;
        row.append(name, type);
        return row;
      }));
      clear.hidden = typing || !past.length;
      popup.hidden = !rows.length && clear.hidden;
      input.setAttribute('aria-expanded', String(!popup.hidden));
    }
    function submit(value) {
      const query = clean(value);
      if (!query) return;
      recent.add(query);
      if (input.value !== query) {
        input.value = query;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      close();
      onSubmit?.(query);
    }
    input.addEventListener('focus', update);
    input.addEventListener('click', update);
    input.addEventListener('input', update);
    input.addEventListener('compositionstart', () => { composing = true; close(); });
    input.addEventListener('compositionend', () => { composing = false; update(); });
    host.addEventListener('focusout', (event) => { if (!host.contains(event.relatedTarget)) close(); });
    list.addEventListener('pointerdown', (event) => event.preventDefault());
    list.addEventListener('click', (event) => {
      const row = event.target.closest('[data-suggestion]');
      if (row) submit(rows[+row.dataset.suggestion]?.value);
    });
    clear.addEventListener('click', () => { recent.clear(); input.focus(); update(); });
    input.addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229 || composing) return;
      if (event.key === 'Escape' && !popup.hidden) {
        event.preventDefault();
        event.stopPropagation();
        close();
      } else if (event.key === 'Enter') {
        event.preventDefault();
        submit(rows[selected]?.value || input.value);
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (popup.hidden) update();
        if (!rows.length) return;
        event.preventDefault();
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        selected = selected < 0 ? (delta === 1 ? 0 : rows.length - 1)
          : (selected + delta + rows.length) % rows.length;
        [...list.children].forEach((row, i) => row.setAttribute('aria-selected', String(selected === i)));
        const row = list.children[selected];
        input.setAttribute('aria-activedescendant', row.id);
        row.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    });
    return { record: recent.add, update, close };
  }

  return { history, suggestions, bind };
})();

if (typeof module === 'object') module.exports = searchAssist;
