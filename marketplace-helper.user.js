// ==UserScript==
// @name         Marketplace Helper
// @namespace    marketplace-helper
// @version      0.9.0
// @description  Dims opened listings, hides unwanted words, copies title and price, and tightens the Marketplace layout.
// @match        https://www.facebook.com/*
// @match        https://web.facebook.com/*
// @match        https://m.facebook.com/*
// @run-at       document-idle
// @noframes
// @updateURL    https://raw.githubusercontent.com/VIOLENTNINJA0/marketplace-helper/main/marketplace-helper.user.js
// @downloadURL  https://raw.githubusercontent.com/VIOLENTNINJA0/marketplace-helper/main/marketplace-helper.user.js
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addStyle
// @grant        GM_addValueChangeListener
// ==/UserScript==
(() => {
  const api = { storage: {
    local: {
      get: async keys => Object.fromEntries([].concat(keys)
        .map(k => [k, GM_getValue(k)]).filter(([, v]) => v !== undefined)),
      set: async values => { for (const [k, v] of Object.entries(values)) GM_setValue(k, v); },
    },
    onChanged: { addListener: fn =>
      GM_addValueChangeListener('seen', (key, before, after) => fn({ seen: { newValue: after } })) },
  } };
  GM_addStyle(`.fbm-seen { opacity: .4 !important; }
.fbm-seen:hover { opacity: .85 !important; }
.fbm-hidden { display: none !important; }
.fbm-wide { max-width: none !important; min-width: 0 !important; }

.fbm-dense, .fbm-list { display: grid !important; gap: 8px !important; align-content: start; }
.fbm-dense { grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)) !important; }
.fbm-list { grid-template-columns: repeat(auto-fill, minmax(min(340px, 100%), 1fr)) !important; }
.fbm-list .fbm-row > :not(.fbm-thumb) { flex: 1 1 0 !important; min-width: 0 !important; }
.fbm-dense > *, .fbm-list > * { width: auto !important; max-width: none !important; min-width: 0 !important; padding: 0 !important; margin: 0 !important; }

.fbm-list .fbm-row { display: flex !important; flex-direction: row !important; align-items: center !important; gap: 12px !important; }
.fbm-list .fbm-thumb { flex: 0 0 110px !important; width: 110px !important; height: 110px !important; position: relative !important; overflow: hidden !important; border-radius: 8px; }
.fbm-list .fbm-thumb * { padding-top: 0 !important; height: 100% !important; }
.fbm-list .fbm-thumb img { position: absolute !important; inset: 0; width: 100% !important; object-fit: cover !important; }
`);
  const ITEM = /\/marketplace\/item\/(\d+)/;
  const LINKS = 'a[href*="/marketplace/item/"]';
  const SEARCH = 'input[aria-label="Search Marketplace"]';
  const SIDEBAR = `${SEARCH}, [role="navigation"]`;
  const state = { seen: {}, words: [], dim: true, layout: 'default', sort: 'auto' };
  let ui, patterns = [], lastPath = '', timer;

  const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Whole-word match that also works for non-Latin letters.
  const compile = () => patterns = state.words.map(w =>
    new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(w)}(?!\\p{L})`, 'iu'));

  // Card text is: price line(s), title, location. Keep only the title.
  function textOf(link) {
    const walker = document.createTreeWalker(link, NodeFilter.SHOW_TEXT);
    const parts = [];
    while (walker.nextNode()) {
      const t = walker.currentNode.textContent.replace(/[\u061c\u200e\u200f]/g, '').trim();
      if (t) parts.push(t);
    }
    const isPrice = t => /^(free|(?:[A-Z]{2,3}|[$€£﷼])?\s?[\d.,]+\s?(?:[A-Z]{2,3}|[$€£﷼])?)$/i.test(t);
    const rest = parts.filter(t => !isPrice(t) && !PRICE.test(t));
    const place = rest.length > 1 ? rest.pop() : '';
    return { title: rest.join(' '), place };
  }

  const itemIds = el => new Set([...el.querySelectorAll(LINKS)].map(a => a.href.match(ITEM)?.[1]));

  // The grid cell is the highest ancestor that still holds only this listing.
  function cellOf(link) {
    let el = link;
    while (el.parentElement && itemIds(el.parentElement).size <= 1) {
      el = el.parentElement;
      if (el === document.body || el.getAttribute('role') === 'main') return link;
    }
    return el;
  }

  function markRow(link) {
    if (link.querySelector('.fbm-row')) return;
    const img = link.querySelector('img');
    if (!img) return;
    let child = img;
    while (child.parentElement !== link && !child.parentElement.textContent.trim()) child = child.parentElement;
    child.parentElement.classList.add('fbm-row');
    child.classList.add('fbm-thumb');
  }

  // 'auto' follows the price sort selected in Facebook (it appears in the address).
  function sortDirection() {
    const by = state.sort === 'auto' ? new URLSearchParams(location.search).get('sortBy') : state.sort;
    return by === 'price_ascend' ? 1 : by === 'price_descend' ? -1 : 0;
  }

  const facebookSort = () => new URLSearchParams(location.search).get('sortBy') || 'best_match';
  const shownSort = () => {
    const direction = sortDirection();
    return direction ? (direction > 0 ? 'price_ascend' : 'price_descend') : facebookSort();
  };
  const checkSort = () => {
    for (const radio of ui.host.shadowRoot.querySelectorAll('[name="sort"]')) radio.checked = radio.value === shownSort();
  };

  // Prices are sorted here. Distance and date are not on the cards, so those
  // use Facebook's own order, which means loading the search again.
  function chooseSort(value) {
    const byPrice = value.startsWith('price_');
    if (!byPrice && value !== facebookSort()) {
      if (!confirm('Facebook has to reload the search for this order, and your collected listings start again. Continue?')) return checkSort();
      api.storage.local.set({ sort: 'auto' });
      const url = new URL(location.href);
      url.searchParams.set('sortBy', value);
      return location.assign(url);
    }
    state.sort = byPrice ? value : 'auto';
    api.storage.local.set({ sort: state.sort });
    checkSort();
    view?.render();
  }

  // The first price on a card is the current one; a crossed-out price comes after it.
  function priceOf(cell) {
    const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const text = walker.currentNode.textContent.replace(/[\u061c\u200e\u200f]/g, '').trim();
      if (!PRICE.test(text)) continue;
      const number = text.match(/\d[\d,]*(\.\d+)?/);
      return { text, value: number ? parseFloat(number[0].replace(/,/g, '')) : 0 }; // "Free"
    }
    return { text: '', value: null };
  }

  // Listings seen while scrolling the current search. A new search starts again.
  const found = new Map();
  let searchKey = '';
  const limits = { min: null, max: null };
  const outside = value => (limits.min !== null || limits.max !== null) &&
    (value === null || (limits.min !== null && value < limits.min) || (limits.max !== null && value > limits.max));
  function startSearch() {
    const query = new URLSearchParams(location.search);
    for (const name of ['ref', 'referral_code', 'referral_story_type', 'tracking']) query.delete(name);
    const key = `${location.pathname}?${query}`;
    if (key === searchKey) return;
    found.clear();
    searchKey = key;
    // Start from the price range already set in Facebook, if any.
    for (const [end, name] of [['min', 'minPrice'], ['max', 'maxPrice']]) {
      const value = query.get(name);
      limits[end] = value === null || value === '' || isNaN(value) ? null : Number(value);
      if (ui) ui.host.shadowRoot.getElementById(end).value = limits[end] ?? '';
    }
  }

  function collect(id, link, cell, title, place) {
    const price = priceOf(cell);
    const img = link.querySelector('img')?.src || found.get(id)?.img || '';
    if (title || price.text) found.set(id, { id, title, place, price, img });
  }

  // Hidden words removed, repeats (same title and price) dropped, then sorted.
  function results() {
    const unique = new Map();
    for (const item of found.values()) {
      if (patterns.some(p => p.test(item.title)) || outside(item.price.value)) continue;
      const key = item.title ? `${item.title.toLowerCase()}|${item.price.value}` : item.id;
      if (!unique.has(key)) unique.set(key, item);
    }
    const list = [...unique.values()], direction = sortDirection();
    if (direction) list.sort((a, b) => (a.price.value === null) - (b.price.value === null) ||
      (a.price.value - b.price.value) * direction);
    return list;
  }

  let view;
  const make = (tag, props = {}, ...children) => {
    const el = Object.assign(document.createElement(tag), props);
    el.append(...children);
    return el;
  };

  function closeView() {
    if (!view) return;
    view.remove();
    view = null;
    const { host, panel } = ui;
    delete host.dataset.docked;
    host.style.cssText = 'position:fixed;z-index:2147483000;';
    panel.hidden = true;
    placeButton();
  }

  function openView() {
    closeView();
    view = make('div');
    view.style.cssText = 'position:fixed;inset:0;z-index:2147483600;';
    view.dataset.theme = ui.host.dataset.theme;
    const root = view.attachShadow({ mode: 'open' });
    const style = make('style', { textContent: `
      :host { --bg:var(--surface-background,#f0f2f5); --card:var(--card-background,#fff); --text:var(--primary-text,#050505);
        --muted:var(--secondary-text,#65676b); --round:var(--secondary-button-background,#e4e6eb); --blue:var(--accent,#0866ff); }
      :host([data-theme="dark"]) { --bg:var(--web-wash,#1c1c1d); --card:var(--card-background,#252728); --text:var(--primary-text,#e2e5e9);
        --muted:var(--secondary-text,#b0b3b8); --round:var(--secondary-button-background,#ffffff1a); }
      * { box-sizing:border-box; margin:0; font-family:"Segoe UI",Helvetica,Arial,sans-serif; }
      #page { height:100%; margin-left:340px; overflow-y:auto; overscroll-behavior:contain; background:var(--bg); color:var(--text); }
      header { position:sticky; top:0; z-index:1; display:flex; flex-wrap:wrap; gap:8px; align-items:center; padding:12px 16px; background:var(--card); box-shadow:0 1px 3px #0003; }
      h2 { font-size:20px; margin-right:auto; }
      button { height:36px; padding:0 14px; border:0; border-radius:6px; background:var(--round); color:var(--text); font-weight:600; cursor:pointer; }
      button[aria-pressed="true"] { background:var(--blue); color:#fff; }
      main { display:grid; grid-template-columns:repeat(auto-fill,minmax(210px,1fr)); gap:16px 8px; padding:16px; }
      a { color:inherit; text-decoration:none; min-width:0; }
      a.seen { opacity:.4; }
      main.dense { grid-template-columns:repeat(auto-fill,minmax(160px,1fr)); }
      main.list { grid-template-columns:repeat(auto-fill,minmax(min(340px,100%),1fr)); }
      main.list a { display:grid; grid-template-columns:110px minmax(0,1fr); column-gap:12px; align-content:center; }
      main.list a > :first-child { grid-row:span 3; }
      main.list b { margin:0; align-self:end; }
      img, .blank { display:block; width:100%; aspect-ratio:1; object-fit:cover; border-radius:8px; background:var(--round); }
      b { display:block; margin-top:8px; font-size:17px; }
      span { display:block; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; font-size:15px; }
      small { display:block; color:var(--muted); font-size:13px; }
    ` });
    const heading = make('h2'), grid = make('main');
    const render = () => {
      const list = results();
      heading.textContent = `${list.length} listings`;
      grid.className = state.layout;
      checkSort();
      grid.replaceChildren(...list.map(item => {
        const link = make('a', { href: `/marketplace/item/${item.id}/`, target: '_blank', rel: 'noopener',
          className: state.dim && item.id in state.seen ? 'seen' : '' },
          item.img ? make('img', { src: item.img, loading: 'lazy', alt: '' }) : make('div', { className: 'blank' }),
          make('b', { textContent: item.price.text }),
          make('span', { textContent: item.title, title: item.title, dir: 'auto' }),
          make('small', { textContent: item.place, dir: 'auto' }));
        link.onclick = () => { if (state.dim) link.classList.add('seen'); };
        return link;
      }));
    };
    const close = make('button', { textContent: 'Close', onclick: closeView });
    root.append(style, make('div', { id: 'page' }, make('header', {}, heading, close), grid));
    view.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Escape') closeView(); });
    view.render = render;
    document.documentElement.append(view);
    ui.host.dataset.docked = '';
    ui.host.style.cssText = 'position:fixed;z-index:2147483647;';
    ui.panel.style.cssText = '';
    ui.panel.hidden = false;
    render();
    close.focus();
  }

  function apply() {
    const onMarket = location.pathname.startsWith('/marketplace');
    if (ui) ui.host.style.display = onMarket ? '' : 'none';
    if (!onMarket) closeView();
    if (!onMarket) return;
    let hidden = 0;
    const grids = new Set();
    const collecting = !ITEM.test(location.pathname); // not the related items on a listing
    if (collecting) startSearch();
    for (const link of document.querySelectorAll(LINKS)) {
      const id = link.href.match(ITEM)?.[1];
      if (!id) continue;
      const cell = cellOf(link);
      const { title, place } = textOf(link);
      if (collecting) collect(id, link, cell, title, place);
      const hide = patterns.some(p => p.test(title));
      cell.classList.toggle('fbm-hidden', hide);
      cell.classList.toggle('fbm-seen', state.dim && id in state.seen);
      if (hide) hidden++;
      // Never restyle a container that also holds the sidebar.
      if (cell !== link && !cell.parentElement.querySelector(SIDEBAR)) grids.add(cell.parentElement);
      if (state.layout === 'list') markRow(link);
    }
    for (const name of ['fbm-dense', 'fbm-list', 'fbm-wide']) {
      for (const el of document.querySelectorAll(`.${name}`)) el.classList.remove(name);
    }
    for (const grid of state.layout === 'default' ? [] : grids) {
      grid.classList.add(`fbm-${state.layout}`);
      for (let el = grid; el && el !== document.body && el.getAttribute('role') !== 'main' && !el.querySelector(SIDEBAR); el = el.parentElement) {
        el.classList.add('fbm-wide');
      }
    }
    if (ui) ui.pill.textContent = `${results().length} sorted`;
    if (ui) ui.count.textContent = `${hidden} listing(s) hidden on this page`;
    placeButton();
  }

  const schedule = () => { clearTimeout(timer); timer = setTimeout(apply, 200); };

  async function recordOpened() {
    if (location.pathname === lastPath) return;
    lastPath = location.pathname;
    const id = lastPath.match(ITEM)?.[1];
    if (id) {
      // Re-read first so another tab's history is not overwritten.
      const { seen = {} } = await api.storage.local.get('seen');
      seen[id] = Date.now();
      state.seen = seen;
      await api.storage.local.set({ seen });
    }
    schedule();
  }

  function placeButton() {
    if (!ui || view) return;
    // Follow Facebook's light or dark mode.
    const rgb = getComputedStyle(document.body).backgroundColor.match(/[\d.]+/g)?.map(Number);
    const dark = document.documentElement.classList.contains('__fb-dark-mode') ||
      (rgb && rgb[3] !== 0 && rgb[0] + rgb[1] + rgb[2] < 384);
    ui.host.dataset.theme = dark ? 'dark' : 'light';
    const search = [...document.querySelectorAll('[aria-label="Search Facebook"]')]
      .map(el => (el.closest('label') ?? el).getBoundingClientRect()).find(r => r.width);
    // If the search button is not found, use its usual spot beside the logo.
    ui.host.style.left = `${search ? search.right + 8 : 112}px`;
    ui.host.style.top = `${search ? search.top + search.height / 2 - 20 : 8}px`;
  }

  function buildUI() {
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;z-index:2147483000;';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        /* Facebook's own colour variables, with fallbacks for each theme. */
        :host { --bg: var(--card-background, #fff); --text: var(--primary-text, #050505); --muted: var(--secondary-text, #65676b);
          --field: var(--comment-background, #f0f2f5); --line: var(--divider, #ced0d4); --hover: var(--hover-overlay, #0000000d);
          --blue: var(--accent, #0866ff); --soft: var(--primary-deemphasized-button-background, #ebf5ff);
          --soft-text: var(--primary-deemphasized-button-text, #0064d1); --round: var(--secondary-button-background, #e4e6eb); }
        :host([data-theme="dark"]) { --bg: var(--card-background, #252728); --text: var(--primary-text, #e2e5e9); --muted: var(--secondary-text, #b0b3b8);
          --field: var(--comment-background, #333334); --line: var(--divider, #3e4042); --hover: var(--hover-overlay, #ffffff1a);
          --soft: var(--primary-deemphasized-button-background, #0866ff33); --soft-text: var(--primary-deemphasized-button-text, #75b6ff);
          --round: var(--secondary-button-background, #ffffff1a); }
        * { box-sizing:border-box; margin:0; font-family:"Segoe UI Historic","Segoe UI",Helvetica,Arial,sans-serif; font-size:15px; }
        #icon { display:flex; align-items:center; gap:6px; padding:0; border:0; background:none; color:var(--text); cursor:pointer; }
        #icon span { background:var(--round); display:grid; place-items:center; white-space:nowrap; }
        #icon .circle { width:40px; height:40px; border-radius:50%; }
        #pill { height:32px; padding:0 12px; border-radius:16px; font-weight:600; font-size:14px; }
        #icon:hover span { filter:brightness(1.15); }
        #panel { position:fixed; width:320px; overflow-y:auto; padding:16px; background:var(--bg); color:var(--text); border-radius:8px; box-shadow:0 12px 28px #0003, 0 2px 4px #0000001a, 0 0 0 1px var(--line); }
        #panel[hidden] { display:none; }
        h2 { font-size:20px; margin-bottom:12px; }
        h3 { font-size:17px; margin-bottom:8px; }
        :host([data-docked]) #icon, :host([data-docked]) #count { display:none; }
        :host([data-docked]) #panel { left:0; top:0; bottom:0; width:340px; border-radius:0; box-shadow:1px 0 0 var(--line); }
        hr { border:0; border-top:1px solid var(--line); margin:12px 0; }
        textarea { width:100%; height:96px; resize:vertical; padding:8px 12px; background:var(--field); color:var(--text); border:1px solid var(--line); border-radius:8px; outline:0; }
        textarea:focus { border-color:var(--blue); }
        #count { color:var(--muted); font-size:13px; margin-top:4px; }
        .range { display:flex; align-items:center; gap:10px; }
        .range input { flex:1; min-width:0; width:auto; height:40px; padding:0 12px; background:var(--field); color:var(--text); border:1px solid var(--line); border-radius:8px; outline:0; cursor:text; }
        .range input:focus { border-color:var(--blue); }
        label.row { display:flex; justify-content:space-between; align-items:center; padding:8px; margin:0 -8px; border-radius:8px; cursor:pointer; font-weight:500; }
        label.row:hover { background:var(--hover); }
        input { width:18px; height:18px; accent-color:var(--blue); cursor:pointer; }
        #dim { appearance:none; width:36px; height:20px; border-radius:10px; background:var(--muted); position:relative; }
        #dim::after { content:""; position:absolute; top:2px; left:2px; width:16px; height:16px; border-radius:50%; background:#fff; transition:left .15s; }
        #dim:checked { background:var(--blue); }
        #dim:checked::after { left:18px; }
        #clear { width:100%; height:36px; margin-top:8px; border:0; border-radius:6px; background:var(--soft); color:var(--soft-text); font-weight:600; cursor:pointer; }
        #clear:hover { filter:brightness(1.1); }
      </style>
      <button id="icon" title="Open sorted listings">
        <span class="circle"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h9M19 7h1M4 17h1M11 17h9"/><circle cx="16" cy="7" r="3"/><circle cx="8" cy="17" r="3"/></svg></span>
        <span id="pill">0 sorted</span>
      </button>
      <div id="panel" hidden>
        <h2>Power search</h2>
        <h3>Hide titles containing</h3>
        <textarea id="words" dir="auto" aria-label="Words to hide, one per line" placeholder="One word or phrase per line"></textarea>
        <div id="count"></div>
        <hr>
        <h3>Sort by</h3>
        <label class="row">Suggested<input type="radio" name="sort" value="best_match"></label>
        <label class="row">Distance: Nearest first<input type="radio" name="sort" value="distance_ascend"></label>
        <label class="row">Date listed: Newest first<input type="radio" name="sort" value="creation_time_descend"></label>
        <label class="row">Price: Lowest first<input type="radio" name="sort" value="price_ascend"></label>
        <label class="row">Price: Highest first<input type="radio" name="sort" value="price_descend"></label>
        <hr>
        <h3>Price</h3>
        <div class="range"><input type="number" id="min" min="0" placeholder="Min." aria-label="Minimum price">to<input type="number" id="max" min="0" placeholder="Max." aria-label="Maximum price"></div>
        <hr>
        <h3>Layout</h3>
        <label class="row">Facebook default<input type="radio" name="layout" value="default"></label>
        <label class="row">More per row<input type="radio" name="layout" value="dense"></label>
        <label class="row">Compact list<input type="radio" name="layout" value="list"></label>
        <hr>
        <label class="row">Dim listings I've opened<input type="checkbox" id="dim"></label>
        <button id="clear">Forget opened listings</button>
      </div>`;
    const $ = id => root.getElementById(id);
    $('words').value = state.words.join('\n');
    (root.querySelector(`[value="${state.layout}"]`) ?? root.querySelector('[value="default"]')).checked = true;
    $('dim').checked = state.dim;
    for (const radio of root.querySelectorAll('[name="sort"]')) radio.onchange = e => chooseSort(e.target.value);
    $('icon').onclick = openView;
    for (const end of ['min', 'max']) $(end).oninput = e => {
      limits[end] = e.target.value === '' ? null : Number(e.target.value);
      view?.render();
      schedule();
    };
    $('words').oninput = e => {
      state.words = e.target.value.split('\n').map(w => w.trim()).filter(Boolean);
      compile(); api.storage.local.set({ words: state.words }); schedule(); view?.render();
    };
    for (const radio of root.querySelectorAll('[name="layout"]')) radio.onchange = e => { state.layout = e.target.value; api.storage.local.set({ layout: state.layout }); schedule(); view?.render(); };
    $('dim').onchange = e => { state.dim = e.target.checked; api.storage.local.set({ dim: state.dim }); schedule(); view?.render(); };
    $('clear').onclick = () => { state.seen = {}; api.storage.local.set({ seen: {} }); schedule(); view?.render(); };
    // Stop Facebook's keyboard shortcuts from firing while typing here.
    for (const type of ['keydown', 'keyup', 'keypress']) host.addEventListener(type, e => e.stopPropagation());
    host.addEventListener('keydown', e => { if (e.key === 'Escape') closeView(); });
    document.documentElement.append(host);
    ui = { host, panel: $('panel'), count: $('count'), pill: $('pill') };
    checkSort();
  }

  const PRICE = /^(free|((?:[A-Z]{2,3}|[$€£﷼]|د\.ك\.?)\s?\d[\d.,]*|\d[\d.,]*\s?(?:[A-Z]{2,3}|[$€£﷼]|د\.ك\.?)))$/i;
  let copy;

  // The open listing is the visible heading whose very next text is a price.
  function openListing() {
    for (const h1 of document.querySelectorAll('h1')) {
      const title = h1.textContent.trim();
      if (!title || !h1.getClientRects().length) continue;
      for (let box = h1.parentElement, up = 0; box && up < 4; box = box.parentElement, up++) {
        const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          if (!(h1.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) || h1.contains(node)) continue;
          const price = node.textContent.replace(/[\u061c\u200e\u200f]/g, '').trim();
          if (!price) continue;
          if (PRICE.test(price)) return { title, price, node, h1 };
          up = 4; // other text follows this heading, so it is not a listing title
          break;
        }
      }
    }
  }

  function buildCopyButton() {
    const host = document.createElement('div');
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        :host { display:block; position:relative; flex:none; }
        button { width:var(--w, 48px); height:var(--h, 36px); border:0; border-radius:6px; cursor:pointer; display:grid; place-items:center;
          background:var(--secondary-button-background, #e4e6eb); color:var(--secondary-button-text, #050505); }
        :host([data-theme="dark"]) button { background:var(--secondary-button-background, #ffffff1a); color:var(--secondary-button-text, #e2e5e9); }
        button:hover { filter:brightness(1.15); }
        span { position:absolute; bottom:calc(100% + 6px); left:50%; transform:translateX(-50%); padding:4px 8px; border-radius:6px;
          background:#000d; color:#fff; font:13px "Segoe UI",Helvetica,Arial,sans-serif; white-space:nowrap; }
        span:empty { display:none; }
      </style>
      <button title="Copy title and price" aria-label="Copy title and price">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4V4h11v1"/></svg>
      </button><span role="status"></span>`;
    const note = root.querySelector('span');
    root.querySelector('button').onclick = async e => {
      e.stopPropagation();
      const listing = openListing();
      if (!listing) return;
      try {
        await navigator.clipboard.writeText(`${listing.title} - ${listing.price}`);
        note.textContent = 'Copied';
      } catch {
        note.textContent = 'Copy failed';
      }
      setTimeout(() => { note.textContent = ''; }, 1500);
    };
    copy = host;
  }

  // Facebook's row of buttons under the title, and the Share button's slot in it.
  function actionRow(h1) {
    const share = [...document.querySelectorAll('[aria-label="Share"]')].find(el =>
      el.getClientRects().length && h1.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
    for (let slot = share, up = 0; slot?.parentElement && up < 5; slot = slot.parentElement, up++) {
      const row = slot.parentElement;
      if (row.contains(h1)) return;
      const others = [...row.children].filter(c => c !== slot && c !== copy &&
        (c.matches('[role="button"]') || c.querySelector('[role="button"]')));
      if (others.length) return { row, slot, share };
    }
  }

  function placeCopyButton() {
    if (!copy) return;
    const listing = ITEM.test(location.pathname) && openListing();
    if (!listing) return copy.remove();
    copy.dataset.theme = ui.host.dataset.theme;
    const found = actionRow(listing.h1);
    if (found) {
      const { row, slot, share } = found;
      if (slot.nextElementSibling !== copy) {
        const size = share.getBoundingClientRect();
        // Space it the same way Facebook spaces the Share button.
        const { margin, padding } = getComputedStyle(slot);
        copy.style.cssText = `margin:${margin};padding:${padding};`;
        copy.style.setProperty('--w', `${size.width}px`);
        copy.style.setProperty('--h', `${size.height}px`);
        slot.after(copy);
      }
      return;
    }
    // No button row found: pin it to the right end of the price line.
    const range = document.createRange();
    range.selectNodeContents(listing.node);
    const price = range.getBoundingClientRect();
    const hit = document.elementFromPoint(price.left + 2, price.top + price.height / 2);
    if (!hit || !(copy.contains(hit) || listing.node.parentElement.contains(hit) || hit.contains(listing.node))) return copy.remove();
    copy.style.cssText = `position:fixed;z-index:2147483000;left:${listing.h1.getBoundingClientRect().right - 48}px;top:${price.top + price.height / 2 - 18}px;`;
    if (copy.parentElement !== document.documentElement) document.documentElement.append(copy);
  }

  // The phone site is built differently. For now it only offers a report on the
  // page's structure: no titles, names, places or account details.
  function mobileReport() {
    const describe = el => {
      const attrs = [...el.attributes].map(a =>
        ['data-mcomponent', 'data-type', 'role'].includes(a.name) ? `${a.name}=${a.value}` : a.name);
      return `${el.tagName.toLowerCase()}[${attrs.join(' ')}] kids=${el.children.length} w=${Math.round(el.getBoundingClientRect().width)}`;
    };
    const lines = [`version 0.9.0, path=${location.pathname.replace(/\d+/g, 'N')}, width=${innerWidth}`,
      `item links=${document.querySelectorAll(LINKS).length}, all links=${document.links.length}, images=${document.images.length}`];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let count = 0;
    while (count < 3 && walker.nextNode()) {
      const text = walker.currentNode.textContent.replace(/[\u061c\u200e\u200f]/g, '').trim();
      if (!PRICE.test(text)) continue;
      lines.push(`price #${++count}: ${text}`);
      for (let el = walker.currentNode.parentElement, up = 0; el && el !== document.body && up < 9; el = el.parentElement, up++) {
        lines.push(`  ${up} ${describe(el)}`);
      }
    }
    return lines.join('\n');
  }

  function startMobile() {
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;z-index:2147483647;right:12px;bottom:90px;';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        button { height:44px; padding:0 18px; border:0; border-radius:22px; background:#0866ff; color:#fff; font:600 15px system-ui,sans-serif; box-shadow:0 2px 8px #0005; }
        textarea { display:block; width:80vw; height:40vh; margin-bottom:8px; font:12px monospace; }
      </style>
      <textarea hidden readonly></textarea><button>Copy page report</button>`;
    const box = root.querySelector('textarea'), button = root.querySelector('button');
    button.onclick = async () => {
      box.value = mobileReport();
      try { await navigator.clipboard.writeText(box.value); button.textContent = 'Copied'; box.hidden = true; }
      catch { box.hidden = false; box.select(); button.textContent = 'Select all and copy'; }
      setTimeout(() => { button.textContent = 'Copy page report'; }, 3000);
    };
    document.documentElement.append(host);
    setInterval(() => { host.style.display = location.pathname.startsWith('/marketplace') ? '' : 'none'; }, 500);
  }

  async function start() {
    if (location.hostname === 'm.facebook.com') return startMobile();
    Object.assign(state, await api.storage.local.get(Object.keys(state)));
    compile();
    buildUI();
    buildCopyButton();
    api.storage.onChanged.addListener(changes => {
      if (changes.seen) { state.seen = changes.seen.newValue ?? {}; schedule(); }
    });
    // Throttle rather than debounce, so constant page updates cannot starve it.
    let queued = false;
    new MutationObserver(() => {
      if (queued) return;
      queued = true;
      setTimeout(() => { queued = false; apply(); }, 300);
    }).observe(document.body, { childList: true, subtree: true });
    // Facebook changes pages without reloading
    setInterval(() => { recordOpened(); placeCopyButton(); }, 500);
    addEventListener('resize', placeButton);
    addEventListener('scroll', () => { placeButton(); placeCopyButton(); }, true);
    recordOpened();
    apply();
  }

  start();
})();
