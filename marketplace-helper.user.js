// ==UserScript==
// @name         Marketplace Helper
// @namespace    marketplace-helper
// @version      0.4.3
// @description  Dims opened listings, hides unwanted words, copies title and price, and tightens the Marketplace layout.
// @match        https://www.facebook.com/*
// @match        https://web.facebook.com/*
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

[data-fbm-sorting] { overflow-anchor: none; }
[data-fbm-sorting] > * { order: 1000000; overflow-anchor: none; }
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
  function titleOf(link) {
    const walker = document.createTreeWalker(link, NodeFilter.SHOW_TEXT);
    const parts = [];
    while (walker.nextNode()) {
      const t = walker.currentNode.textContent.trim();
      if (t) parts.push(t);
    }
    const isPrice = t => /^(free|(?:[A-Z]{2,3}|[$€£﷼])?\s?[\d.,]+\s?(?:[A-Z]{2,3}|[$€£﷼])?)$/i.test(t);
    const rest = parts.filter(t => !isPrice(t) && !PRICE.test(t));
    if (rest.length > 1) rest.pop(); // location
    return rest.join(' ');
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

  // The first price on a card is the current one; a crossed-out price comes after it.
  function priceOf(cell) {
    const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const t = walker.currentNode.textContent.replace(/[\u200e\u200f]/g, '').trim();
      if (!PRICE.test(t)) continue;
      const number = t.match(/\d[\d,]*(\.\d+)?/);
      return number ? parseFloat(number[0].replace(/,/g, '')) : 0; // "Free"
    }
    return null;
  }

  // Facebook puts other items between cards, some with text. Only a visible,
  // full-width line of text counts as a section heading.
  function isHeading(el, grid) {
    if (!el.textContent.trim() || el.querySelector('img')) return false;
    const box = el.getBoundingClientRect();
    return box.height > 0 && box.width >= grid.getBoundingClientRect().width * 0.9;
  }

  // Reorders visually, leaving Facebook's own page structure untouched.
  // Once you have scrolled down, placed cards stay where they are and newly
  // loaded ones are sorted among themselves below them, so the page never jumps.
  let sortedAs = '';
  function sortGrids(grids) {
    const direction = sortDirection();
    const key = `${direction} ${location.pathname}${location.search}`;
    if (key !== sortedAs || !direction) {
      for (const el of document.querySelectorAll('[data-fbm-order]')) {
        el.style.order = '';
        delete el.dataset.fbmOrder;
      }
      for (const el of document.querySelectorAll('[data-fbm-sorting]')) delete el.dataset.fbmSorting;
      sortedAs = key;
    }
    if (!direction) return;
    const put = (el, order, id = '') => { el.style.order = order; el.dataset.fbmOrder = id; };
    for (const grid of grids) {
      grid.dataset.fbmSorting = '';
      const keep = grid.getBoundingClientRect().top < -200;
      let section = 0, cards = [], blanks = [];
      const flush = () => {
        let next = section * 10000;
        const fresh = cards.filter(c => {
          // Facebook can reuse an element for another listing, so compare ids.
          if (!keep || c.el.dataset.fbmOrder !== c.id) return true;
          next = Math.max(next, Number(c.el.style.order) + 1);
          return false;
        });
        // Cards without a price go last.
        fresh.sort((a, b) => (a.price === null) - (b.price === null) || (a.price - b.price) * direction);
        fresh.forEach((c, i) => put(c.el, next + i, c.id));
        for (const el of blanks) put(el, section * 10000 + 9000);
        cards = []; blanks = [];
      };
      for (const el of grid.children) {
        const link = el.matches(LINKS) ? el : el.querySelector(LINKS);
        if (link) cards.push({ el, id: link.href.match(ITEM)?.[1] ?? '', price: priceOf(el) });
        else if (isHeading(el, grid)) { // never sort across a heading
          flush(); section++; put(el, section * 10000 - 1);
        } else blanks.push(el);
      }
      flush();
    }
  }

  function apply() {
    const onMarket = location.pathname.startsWith('/marketplace');
    if (ui) ui.host.style.display = onMarket ? '' : 'none';
    if (!onMarket) return;
    let hidden = 0;
    const grids = new Set();
    for (const link of document.querySelectorAll(LINKS)) {
      const id = link.href.match(ITEM)?.[1];
      if (!id) continue;
      const cell = cellOf(link);
      const title = titleOf(link);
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
    sortGrids(grids);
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
    if (!ui) return;
    const input = document.querySelector(SEARCH);
    const r = (input?.closest('label') ?? input)?.getBoundingClientRect();
    const s = ui.host.style;
    // Follow Facebook's light or dark mode.
    const rgb = getComputedStyle(document.body).backgroundColor.match(/[\d.]+/g)?.map(Number);
    const dark = document.documentElement.classList.contains('__fb-dark-mode') ||
      (rgb && rgb[3] !== 0 && rgb[0] + rgb[1] + rgb[2] < 384);
    ui.host.dataset.theme = dark ? 'dark' : 'light';
    if (r && r.width) {
      s.left = `${Math.min(r.right + 6, innerWidth - 40)}px`;
      s.top = `${r.top + r.height / 2 - 18}px`;
    } else { // search bar not found: use the bottom-left corner
      s.left = '16px';
      s.top = `${innerHeight - 56}px`;
    }
    ui.panel.style.left = `${Math.max(8, Math.min(parseFloat(s.left), innerWidth - 328))}px`;
    // Open below the icon (above it when it sits at the bottom) and scroll if too tall.
    const icon = parseFloat(s.top), below = icon < innerHeight / 2;
    ui.panel.style.top = below ? `${Math.max(8, icon + 42)}px` : 'auto';
    ui.panel.style.bottom = below ? 'auto' : `${innerHeight - icon + 6}px`;
    ui.panel.style.maxHeight = `${below ? innerHeight - Math.max(8, icon + 42) - 8 : icon - 14}px`;
  }

  // Page structure only: no titles, names or search words.
  function sortReport() {
    const groups = new Map();
    for (const link of document.querySelectorAll(LINKS)) {
      const cell = cellOf(link), parent = cell.parentElement;
      if (!groups.has(parent)) groups.set(parent, new Set());
      groups.get(parent).add(cell);
    }
    const describe = el => {
      const c = getComputedStyle(el);
      return `${el.tagName.toLowerCase()} ${c.display} ${c.flexDirection} ${c.flexWrap} children=${el.children.length}`;
    };
    const lines = [`version 0.4.3, sortBy=${new URLSearchParams(location.search).get('sortBy')}, setting=${state.sort}`,
      `links=${document.querySelectorAll(LINKS).length}, groups=${groups.size}`];
    [...groups].slice(0, 15).forEach(([parent, cells], i) => {
      const first = [...cells].slice(0, 6);
      lines.push(`#${i} cells=${cells.size} sidebar=${!!parent.querySelector(SIDEBAR)} | ${describe(parent)} | up: ${parent.parentElement ? describe(parent.parentElement) : '-'}`,
        `   prices=${first.map(priceOf)} order=${first.map(c => c.style.order || '-')} top=${first.map(c => Math.round(c.getBoundingClientRect().top))}`);
    });
    return lines.join('\n');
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
        #icon { width:36px; height:36px; border-radius:50%; border:0; background:var(--round); color:var(--text); cursor:pointer; display:grid; place-items:center; }
        #icon:hover { filter:brightness(1.15); }
        #icon[aria-expanded="true"] { background:var(--soft); color:var(--soft-text); }
        #panel { position:fixed; width:320px; overflow-y:auto; padding:16px; background:var(--bg); color:var(--text); border-radius:8px; box-shadow:0 12px 28px #0003, 0 2px 4px #0000001a, 0 0 0 1px var(--line); }
        #panel[hidden] { display:none; }
        h2 { font-size:20px; margin-bottom:12px; }
        h3 { font-size:17px; margin-bottom:8px; }
        hr { border:0; border-top:1px solid var(--line); margin:12px 0; }
        textarea { width:100%; height:96px; resize:vertical; padding:8px 12px; background:var(--field); color:var(--text); border:1px solid var(--line); border-radius:8px; outline:0; }
        textarea:focus { border-color:var(--blue); }
        #count { color:var(--muted); font-size:13px; margin-top:4px; }
        label.row { display:flex; justify-content:space-between; align-items:center; padding:8px; margin:0 -8px; border-radius:8px; cursor:pointer; font-weight:500; }
        label.row:hover { background:var(--hover); }
        input { width:18px; height:18px; accent-color:var(--blue); cursor:pointer; }
        #dim { appearance:none; width:36px; height:20px; border-radius:10px; background:var(--muted); position:relative; }
        #dim::after { content:""; position:absolute; top:2px; left:2px; width:16px; height:16px; border-radius:50%; background:#fff; transition:left .15s; }
        #dim:checked { background:var(--blue); }
        #dim:checked::after { left:18px; }
        #clear, #report { width:100%; height:36px; margin-top:8px; border:0; border-radius:6px; background:var(--soft); color:var(--soft-text); font-weight:600; cursor:pointer; }
        #clear:hover, #report:hover { filter:brightness(1.1); }
      </style>
      <button id="icon" title="Marketplace Helper" aria-label="Marketplace Helper" aria-expanded="false">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h9M19 7h1M4 17h1M11 17h9"/><circle cx="16" cy="7" r="3"/><circle cx="8" cy="17" r="3"/></svg>
      </button>
      <div id="panel" hidden>
        <h2>Power search</h2>
        <h3>Hide titles containing</h3>
        <textarea id="words" dir="auto" aria-label="Words to hide, one per line" placeholder="One word or phrase per line"></textarea>
        <div id="count"></div>
        <hr>
        <h3>Sort by price</h3>
        <label class="row">Follow Facebook's choice<input type="radio" name="sort" value="auto"></label>
        <label class="row">Lowest first<input type="radio" name="sort" value="price_ascend"></label>
        <label class="row">Highest first<input type="radio" name="sort" value="price_descend"></label>
        <label class="row">Off<input type="radio" name="sort" value="off"></label>
        <hr>
        <h3>Layout</h3>
        <label class="row">Facebook default<input type="radio" name="layout" value="default"></label>
        <label class="row">More per row<input type="radio" name="layout" value="dense"></label>
        <label class="row">Compact list<input type="radio" name="layout" value="list"></label>
        <hr>
        <label class="row">Dim listings I've opened<input type="checkbox" id="dim"></label>
        <button id="clear">Forget opened listings</button>
        <button id="report">Copy sort report</button>
      </div>`;
    const $ = id => root.getElementById(id);
    $('words').value = state.words.join('\n');
    (root.querySelector(`[value="${state.layout}"]`) ?? root.querySelector('[value="default"]')).checked = true;
    $('dim').checked = state.dim;
    for (const radio of root.querySelectorAll('[name="sort"]')) {
      radio.checked = radio.value === state.sort;
      radio.onchange = e => { state.sort = e.target.value; api.storage.local.set({ sort: state.sort }); schedule(); };
    }
    $('icon').onclick = () => {
      $('panel').hidden = !$('panel').hidden;
      $('icon').setAttribute('aria-expanded', !$('panel').hidden);
      placeButton();
    };
    $('words').oninput = e => {
      state.words = e.target.value.split('\n').map(w => w.trim()).filter(Boolean);
      compile(); api.storage.local.set({ words: state.words }); schedule();
    };
    for (const radio of root.querySelectorAll('[name="layout"]')) radio.onchange = e => { state.layout = e.target.value; api.storage.local.set({ layout: state.layout }); schedule(); };
    $('dim').onchange = e => { state.dim = e.target.checked; api.storage.local.set({ dim: state.dim }); schedule(); };
    $('report').onclick = async () => {
      try { await navigator.clipboard.writeText(sortReport()); $('report').textContent = 'Copied'; }
      catch { $('report').textContent = 'Copy failed'; }
      setTimeout(() => { $('report').textContent = 'Copy sort report'; }, 2000);
    };
    $('clear').onclick = () => { state.seen = {}; api.storage.local.set({ seen: {} }); schedule(); };
    // Stop Facebook's keyboard shortcuts from firing while typing here.
    for (const type of ['keydown', 'keyup', 'keypress']) host.addEventListener(type, e => e.stopPropagation());
    document.documentElement.append(host);
    ui = { host, panel: $('panel'), count: $('count') };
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
          const price = node.textContent.replace(/[\u200e\u200f]/g, '').trim();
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

  async function start() {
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
