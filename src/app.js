/* Leon's Ledger — renderer */
(function () {
  'use strict';
  const L = window.Ledger;

  // Browser fallback so the UI also runs outside Electron (localStorage, no AI calls).
  const api = window.api || {
    load: async () => { try { return JSON.parse(localStorage.getItem('ledger')); } catch (_) { return null; } },
    save: async (s) => { localStorage.setItem('ledger', JSON.stringify(s)); return true; },
    exportData: async () => false, importData: async () => null, openDataFolder: async () => {},
    askAI: async () => ({ ok: false, error: 'AI is only available in the desktop app.' }),
    version: async () => 'web', checkUpdates: async () => false, installUpdate: async () => {}, onUpdate: () => {}
  };

  let state = null;
  let page = 'dashboard';
  let draftPlan = null;        // copy of sections while editing the plan
  let planEditing = false;     // split plan: overview (false) or editor (true)
  let planExample = null;      // example paycheck used to show the plan in money
  const planOpen = new Set();  // category detail panels open in the editor
  let lastPaymentMsg = null;
  let lastIncomeId = null;
  let aiBusy = false;
  let historyFilter = 'all';
  let settingsPane = null;
  let goalsReorder = false;   // Goals page: drag-to-reorder mode    // which Settings sub-page is open (null = the main list)
  let historyMonth = null;     // 'YYYY-MM' shown on the History page
  let historySearch = '';
  let spendTab = 'spend';
  let manualUpdateCheck = false;
  let reportRange = 6;
  let goalExtras = {};
  let debtBudget = null;
  let debtStrategy = 'avalanche';
  let scanBusy = false;

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const m = (n) => L.money(n, state);
  const num = (v) => { const n = Number(String(v == null ? '' : v).replace(/[\s,]/g, (c) => (c === ',' ? '.' : '')).replace(/[^0-9.\-]/g, '')); return isFinite(n) ? n : 0; };
  const today = () => { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };
  const fmtDate = (d) => new Date(String(d).slice(0, 10) + 'T12:00:00').toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
  const sym = () => esc(state.settings.currencySymbol || '$');

  // Storage: one file holds every budget on this device (your own + shared ones).
  let root = null;
  let apiBase = null;
  let syncState = { status: 'off', at: 0, msg: '' };
  let syncTimer = null;
  let remoteBooks = null;
  const DISCOVERY = location.protocol === 'file:' ? 'https://leonmarkarian.github.io/leons-ledger/api.json' : './api.json';

  function loadRoot(raw) {
    if (raw && raw.books) root = raw;
    else root = { v: 2, active: 'local', books: { local: raw }, meta: { local: { name: 'My budget' } }, account: null, device: {} };
    root.meta = root.meta || {}; root.device = root.device || {};
    if (!root.deviceId) root.deviceId = L.uid('dev');
    Object.keys(root.books).forEach((k) => { root.books[k] = L.migrate(root.books[k]); root.meta[k] = root.meta[k] || { name: k === 'local' ? 'My budget' : 'Shared budget' }; });
    // device-only settings (theme, PIN, own API key) live on the device, not in a budget
    L.DEVICE_KEYS.forEach((k) => { if (root.device[k] == null) root.device[k] = root.books.local.settings[k]; });
    if (!root.books[root.active]) root.active = 'local';
    useBook(root.active);
  }
  function useBook(key) {
    root.active = key; state = root.books[key];
    L.DEVICE_KEYS.forEach((k) => { state.settings[k] = root.device[k]; });
  }
  async function persist(opts) {
    L.DEVICE_KEYS.forEach((k) => { root.device[k] = state.settings[k]; });
    await api.save(root);
    if (!(opts && opts.noSync)) scheduleSync();
  }
  const whoAmI = () => (root && root.account ? root.account.username : undefined);
  const isShared = () => !!(root && root.meta[root.active] && root.meta[root.active].shared);
  const nice = (u) => (u ? u.charAt(0).toUpperCase() + u.slice(1) : '');
  function byTag(x) { return isShared() && x.by ? `by ${nice(x.by)}` : ''; }
  function markDeleted(id) { state.deleted = state.deleted || {}; state.deleted[id] = Date.now(); }

  // ---------- server ----------
  async function discover() {
    try { const r = await fetch(DISCOVERY + '?t=' + Date.now(), { cache: 'no-store' }); if (r.ok) { const j = await r.json(); if (j && j.url) { apiBase = j.url.replace(/\/$/, ''); root.apiUrl = apiBase; } } }
    catch (_) { apiBase = root.apiUrl || null; }
    if (!apiBase) apiBase = root.apiUrl || null;
  }
  async function call(method, path, body) {
    if (!apiBase) throw new Error('The online service isn’t available yet.');
    const headers = { 'content-type': 'application/json', 'x-device-id': root.deviceId };
    if (root.account && root.account.token) headers.authorization = 'Bearer ' + root.account.token;
    let res;
    try { res = await fetch(apiBase + path, { method, headers, body: body ? JSON.stringify(body) : undefined }); }
    catch (_) { throw Object.assign(new Error('No internet connection.'), { offline: true }); }
    const j = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401 && root.account && path !== '/auth/login') { root.account = null; await api.save(root); }
      throw Object.assign(new Error(j.error || 'HTTP ' + res.status), { status: res.status, data: j });
    }
    return j;
  }

  function scheduleSync(delay) { clearTimeout(syncTimer); syncTimer = setTimeout(() => syncActive(), delay == null ? 2500 : delay); }
  async function syncActive() {
    const key = root.active, meta = root.meta[key];
    if (!root.account || !meta || !meta.remoteId || !apiBase) { syncState.status = root.account ? 'local' : 'off'; drawSync(); return false; }
    syncState.status = 'syncing'; drawSync();
    try {
      let changed = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        const remote = await call('GET', '/books/' + meta.remoteId);
        const before = JSON.stringify(L.forUpload(root.books[key]));
        const merged = L.mergeStates(root.books[key], remote.data);
        root.books[key] = merged; if (root.active === key) useBook(key);
        if (JSON.stringify(L.forUpload(merged)) !== before) changed = true;
        meta.name = remote.name || meta.name;
        if (JSON.stringify(L.forUpload(merged)) === JSON.stringify(L.forUpload(L.migrate(remote.data)))) { meta.rev = remote.rev; break; }
        try { const r = await call('PUT', '/books/' + meta.remoteId, { baseRev: remote.rev, data: L.forUpload(merged) }); meta.rev = r.rev; break; }
        catch (e) { if (e.status !== 409) throw e; }
      }
      if (meta.shared && (!meta.membersAt || Date.now() - meta.membersAt > 5 * 60 * 1000)) {
        try { const r = await call('GET', '/books/' + meta.remoteId + '/members'); meta.members = r.members.map((x) => x.username); meta.membersAt = Date.now(); changed = true; } catch (_) {}
      }
      await persist({ noSync: true });
      syncState = { status: 'ok', at: Date.now(), msg: '' }; drawSync();
      if (changed && !document.querySelector('main input:focus, main textarea:focus, main select:focus, .modal')) render();
      return changed;
    } catch (e) {
      syncState = { status: e.offline ? 'offline' : 'error', at: Date.now(), msg: e.message }; drawSync();
      return false;
    }
  }
  function drawSync() {
    const el = $('#syncPill'); if (!el) return;
    const map = { off: '', local: '', syncing: '⟳ Syncing…', ok: '✓ Synced', offline: '○ Offline — will sync later', error: '⚠ ' + syncState.msg };
    el.textContent = map[syncState.status] || ''; el.className = 'sync-pill ' + syncState.status;
    const sw = $('#bookSwitch');
    if (sw) {
      const keys = Object.keys(root.books);
      sw.classList.toggle('hidden', keys.length < 2);
      sw.innerHTML = keys.map((k) => `<option value="${k}" ${k === root.active ? 'selected' : ''}>${esc(root.meta[k].name || 'Budget')}${root.meta[k].shared ? ' 👥' : ''}</option>`).join('');
    }
  }
  async function switchBook(key) {
    await persist({ noSync: true }); useBook(key); applyTheme(); draftPlan = null; render(); animateEntrance(); drawSync(); syncActive();
  }

  function toast(text, isErr) {
    const t = document.createElement('div');
    t.className = 'toast' + (isErr ? ' err' : '');
    t.textContent = text;
    $('#toasts').appendChild(t);
    setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 400); }, 5000);
  }

  function modal(html, onMount) {
    const root = $('#modalRoot');
    root.innerHTML = `<div class="modal-bg"><div class="modal">${html}</div></div>`;
    const close = () => { root.innerHTML = ''; };
    $('.modal-bg', root).addEventListener('mousedown', (e) => { if (e.target.classList.contains('modal-bg')) close(); });
    if (onMount) onMount($('.modal', root), close);
    return close;
  }

  function confirmBox(title, text, okLabel) {
    return new Promise((resolve) => {
      modal(`<h2>${esc(title)}</h2><p class="muted">${esc(text)}</p>
        <div class="row" style="justify-content:flex-end;margin-top:20px"><button class="btn ghost" data-x>Cancel</button><button class="btn primary ${/delete|reset|remove/i.test(okLabel || '') ? 'danger-fill' : ''}" data-ok>${esc(okLabel || 'Confirm')}</button></div>`,
      (el, close) => {
        $('[data-x]', el).onclick = () => { close(); resolve(false); };
        $('[data-ok]', el).onclick = () => { close(); resolve(true); };
      });
    });
  }

  function categoryOptions(selected) {
    return state.sections.map((s) => { const v = s.id + '|' + s.categories[0].id; return `<option value="${v}" ${v === selected ? 'selected' : ''}>${esc(s.name)}</option>`; }).join('');
  }

  function walletOptions(selected) {
    return state.settings.wallets.map((w) => `<option value="${w.id}" ${w.id === selected ? 'selected' : ''}>${esc(w.name)}</option>`).join('');
  }
  const walletName = (id) => { const w = state.settings.wallets.find((x) => x.id === id); return w ? w.name : ''; };
  function currencySelect(id) {
    return `<select id="${id}" class="cur-select" title="Currency"><option value="USD">${esc(state.settings.currency || 'USD')}</option><option value="LBP">LBP</option></select>`;
  }
  function readAmount(amountSel, curSel) {
    const raw = num($(amountSel).value);
    const cur = $(curSel) ? $(curSel).value : 'USD';
    const usd = L.toUSD(raw, cur, state.settings.lbpRate);
    return { usd, original: cur === 'LBP' ? { amount: raw, currency: 'LBP', rate: state.settings.lbpRate } : null, raw, cur };
  }
  const ord = (n) => { n = Number(n); const sfx = ['th', 'st', 'nd', 'rd'], v = n % 100; return n + (sfx[(v - 20) % 10] || sfx[v] || sfx[0]); };
  const lbp = (n) => 'LBP ' + Math.round(n).toLocaleString('en-US');

  function applyTheme() {
    // v1.6: white & beige is the new default; switch anyone who never picked a theme themselves
    // v2.1: Classic (navy & ivory) is the default; switch anyone who never picked a theme themselves
    if (!state.settings.themePicked && state.settings.theme !== 'classic') state.settings.theme = 'classic';
    const t = state.settings.theme || 'classic';
    document.documentElement.dataset.theme = t;
    const meta = document.querySelector('meta[name=theme-color]');
    if (meta) meta.setAttribute('content', getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() || '#000');
  }

  // ---------------- AI ----------------
  function systemPrompt() {
    return [
      "You are the built-in financial advisor inside Leon's Ledger, a personal budgeting app." + (state.settings.userName ? ` The user's name is ${state.settings.userName}.` : ''),
      'You see their split plan (buckets and categories with percentages), current balances, debts, goals, wallets and recent activity.',
      'Give practical, specific, encouraging but honest advice in plain language. Use their real numbers. Keep it concise:',
      'short paragraphs or a few bullet points, no tables, no markdown headers. Suggest concrete amounts or percentage changes when useful.',
      'You are not a licensed financial advisor: do not recommend specific stocks, coins or trades; talk about strategy (debt payoff order, emergency fund, diversification, savings rate, goal timelines).'
    ].join(' ');
  }

  // Your own key if you set one, otherwise the built-in AI (server, daily limit)
  async function aiRequest(system, messages) {
    const s = state.settings;
    if (s.apiKey) return api.askAI({ apiKey: s.apiKey, model: s.model, system, messages });
    try { const r = await call('POST', '/ai', { system, messages }); return { ok: true, text: r.text }; }
    catch (e) { return { ok: false, error: e.message }; }
  }

  async function askAdvisor(messages, focusIncome) {
    const s = state.settings;
    if (!s.aiEnabled || (!s.apiKey && !apiBase)) return { ok: false, offline: true, text: L.fallbackAdvice(state, focusIncome) };
    const context = L.summaryForAI(state, focusIncome);
    const msgs = messages.map((x) => ({ role: x.role, content: x.content }));
    msgs[0] = { role: msgs[0].role, content: `Here is my current financial picture:\n\n${context}\n\n---\n\n${msgs[0].content}` };
    const res = await aiRequest(systemPrompt(), msgs);
    if (!res.ok) return { ok: false, error: res.error, text: L.fallbackAdvice(state, focusIncome) + `\n\n⚠ AI unavailable: ${res.error}` };
    return { ok: true, text: res.text };
  }

  async function adviseOnIncome(income) {
    aiBusy = true; render();
    const res = await askAdvisor([{ role: 'user', content: `I just got paid ${m(income.amount)}${income.source ? ' from ' + income.source : ''}. Give me your opinion on this income and how it was split: is the split smart given my debts, goals and spending so far? What should I prioritise until the next income? Mention anything I should change in my percentages.` }], income);
    const inc = state.incomes.find((i) => i.id === income.id);
    if (inc) { inc.advice = res.text; inc.adviceOffline = !res.ok; }
    aiBusy = false;
    await persist();
    render();
  }

  // ---------------- Receipt scanning ----------------
  function imageToJpegBase64(file, maxSide) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        const k = Math.min(1, (maxSide || 1280) / Math.max(img.width, img.height));
        const c = document.createElement('canvas');
        c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        resolve(c.toDataURL('image/jpeg', 0.85).split(',')[1]);
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not open that image.')); };
      img.src = url;
    });
  }

  async function scanReceipt(file) {
    const st = state.settings;
    if (!st.aiEnabled || (!st.apiKey && !apiBase)) return toast('Receipt scanning needs the AI — turn it on in Settings (and be online).', true);
    scanBusy = true; render();
    try {
      const data = await imageToJpegBase64(file, 1280);
      const cats = state.sections.flatMap((s) => s.categories.map(() => s.name));
      const prompt = `Read this receipt, invoice or payment screenshot. Reply with ONLY a JSON object, no other text:
{"amount": number (the total paid), "currency": "USD" or "LBP", "date": "YYYY-MM-DD" or null, "merchant": short name, "category": the best match from this list or null: ${JSON.stringify(cats)}}`;
      const res = await aiRequest('You extract payment details from images. Output strict JSON only.', [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } }, { type: 'text', text: prompt }] }]);
      if (!res.ok) throw new Error(res.error);
      const json = JSON.parse((res.text.match(/\{[\s\S]*\}/) || ['{}'])[0]);
      scanBusy = false; render();
      if (json.amount) $('#spAmount').value = json.amount;
      if (json.currency === 'LBP') $('#spCur').value = 'LBP';
      if (json.date && /^\d{4}-\d{2}-\d{2}$/.test(json.date)) $('#spDate').value = json.date;
      if (json.merchant) $('#spNote').value = json.merchant;
      if (json.category) {
        const opt = Array.from($('#spCat').options).find((o) => o.text === json.category);
        if (opt) { $('#spCat').value = opt.value; $('#spCat').dispatchEvent(new Event('change')); }
      }
      $('#spAmount').dispatchEvent(new Event('input'));
      toast(json.amount ? 'Receipt read — check the details, then press Save.' : "Couldn't find a total on that image. Please type it in.", !json.amount);
    } catch (e) {
      scanBusy = false; render();
      toast('Could not read the receipt: ' + e.message, true);
    }
  }

  // ---------------- Charts (SVG, no libraries) ----------------
  function barChart(series) {
    const W = 640, H = 220, pad = { l: 44, r: 8, t: 10, b: 26 };
    const max = Math.max(1, ...series.map((r) => Math.max(r.income, r.out)));
    const n = series.length, gw = (W - pad.l - pad.r) / n, bw = Math.min(22, gw * 0.34);
    const y = (v) => pad.t + (H - pad.t - pad.b) * (1 - v / max);
    const ticks = [0, 0.5, 1].map((k) => max * k);
    return `<svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Income and spending per month">
      ${ticks.map((t) => `<line x1="${pad.l}" x2="${W - pad.r}" y1="${y(t)}" y2="${y(t)}" class="grid-line"/><text x="${pad.l - 6}" y="${y(t) + 4}" class="axis" text-anchor="end">${shortMoney(t)}</text>`).join('')}
      ${series.map((r, i) => { const x = pad.l + gw * i + gw / 2;
        return `<g><title>${L.monthLabel(r.month)}: in ${m(r.income)}, out ${m(r.out)}</title>
          <rect x="${x - bw - 1}" y="${y(r.income)}" width="${bw}" height="${Math.max(0, H - pad.b - y(r.income))}" rx="4" class="bar-in"/>
          <rect x="${x + 1}" y="${y(r.out)}" width="${bw}" height="${Math.max(0, H - pad.b - y(r.out))}" rx="4" class="bar-out"/>
          <text x="${x}" y="${H - 8}" class="axis" text-anchor="middle">${L.monthLabel(r.month).split(' ')[0]}</text></g>`; }).join('')}
    </svg>`;
  }
  function lineChart(series) {
    const W = 640, H = 180, pad = { l: 44, r: 10, t: 12, b: 24 };
    const vals = series.map((r) => r.cumulative);
    const max = Math.max(1, ...vals), min = Math.min(0, ...vals);
    const x = (i) => pad.l + (W - pad.l - pad.r) * (series.length === 1 ? 0.5 : i / (series.length - 1));
    const y = (v) => pad.t + (H - pad.t - pad.b) * (1 - (v - min) / (max - min || 1));
    const pts = series.map((r, i) => `${x(i)},${y(r.cumulative)}`).join(' ');
    return `<svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Balance over time">
      <defs><linearGradient id="lg" x1="0" x2="0" y1="0" y2="1"><stop offset="0" class="lg-top"/><stop offset="1" class="lg-bot"/></linearGradient></defs>
      ${[min, (min + max) / 2, max].map((t) => `<line x1="${pad.l}" x2="${W - pad.r}" y1="${y(t)}" y2="${y(t)}" class="grid-line"/><text x="${pad.l - 6}" y="${y(t) + 4}" class="axis" text-anchor="end">${shortMoney(t)}</text>`).join('')}
      <polygon points="${x(0)},${y(min)} ${pts} ${x(series.length - 1)},${y(min)}" fill="url(#lg)"/>
      <polyline points="${pts}" class="line"/>
      ${series.map((r, i) => `<circle cx="${x(i)}" cy="${y(r.cumulative)}" r="3.5" class="dot"><title>${L.monthLabel(r.month)}: ${m(r.cumulative)}</title></circle>`).join('')}
      ${series.map((r, i) => (series.length <= 12 || i % 2 === 0) ? `<text x="${x(i)}" y="${H - 6}" class="axis" text-anchor="middle">${L.monthLabel(r.month).split(' ')[0]}</text>` : '').join('')}
    </svg>`;
  }
  const shortMoney = (v) => { const a = Math.abs(v), sg = v < 0 ? '-' : ''; const sy = state.settings.currencySymbol || '$';
    return a >= 1e6 ? `${sg}${sy}${(a / 1e6).toFixed(1)}M` : a >= 1e3 ? `${sg}${sy}${(a / 1e3).toFixed(a >= 1e4 ? 0 : 1)}k` : `${sg}${sy}${Math.round(a)}`; };

  const md = (t) => L.mdToHtml(t);
  const avatar = () => `<div class="av">${$('.brand .logo') ? $('.brand .logo').innerHTML : ''}</div>`;

  // ---------------- Pages ----------------
  const pages = {
    dashboard() {
      const b = L.balances(state);
      const recent = activity().slice(0, 5);
      const wallets = L.walletBalances(state);
      const due = L.dueRecurring(state).filter((r) => !r.auto);
      const byType = (types) => L.round2(L.sum(b.sections.filter((s) => types.includes(s.type)), (s) => s.available));
      const left = byType(['spend', 'other']); const saved = byType(['save', 'invest']);
      const G = L.goalsProgress(state); const owed = L.round2(L.sum(G.debts, (d) => d.left));
      const inWallets = L.round2(L.sum(wallets, (w) => w.balance));
      const meta = root.meta[root.active];
      const hour = new Date().getHours(); const hi = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
      const who = state.settings.userName || (root.account ? nice(root.account.username) : '');
      // spending this month vs the same days last month, and the last 7 days
      const td = today(); const ym = td.slice(0, 7); const day = +td.slice(8, 10);
      const pm = new Date(+td.slice(0, 4), +td.slice(5, 7) - 2, 1); const pym = `${pm.getFullYear()}-${String(pm.getMonth() + 1).padStart(2, '0')}`;
      const spent = (pred) => L.round2(L.sum(state.transactions.filter((t) => !t.debtId && pred(String(t.date))), (t) => t.amount));
      const thisM = spent((d) => d.slice(0, 7) === ym); const lastM = spent((d) => d.slice(0, 7) === pym && +d.slice(8, 10) <= day);
      const diff = L.round2(thisM - lastM);
      const days = [...Array(7)].map((_, i) => { const d = new Date(); d.setDate(d.getDate() - 6 + i); const k = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); return { k, l: d.toLocaleDateString('en-GB', { weekday: 'narrow' }), v: spent((x) => x.slice(0, 10) === k) }; });
      const mx = Math.max(1, ...days.map((d) => d.v));
      const segs = b.sections.map((sec) => ({ sec, v: Math.max(0, sec.available) })); const tot = L.sum(segs, (x) => x.v) || 1;
      let off = 25; const R = 15.9155;
      const donut = segs.map((x) => { const p = x.v / tot * 100; const el = p > 0 ? `<circle cx="21" cy="21" r="${R}" fill="none" stroke="${hue(x.sec.color)}" stroke-width="5.2" stroke-dasharray="${Math.max(0, p - .8)} ${100 - Math.max(0, p - .8)}" stroke-dashoffset="${off}"/>` : ''; off -= p; return el; }).join('');
      return `
        ${Object.keys(root.books).length > 1 ? `<div class="mobile-book"><select id="bookSwitch2">${Object.keys(root.books).map((k) => `<option value="${k}" ${k === root.active ? 'selected' : ''}>${esc(root.meta[k].name || 'Budget')}${root.meta[k].shared ? ' 👥' : ''}</option>`).join('')}</select></div>` : ''}
        <div class="home-head">
          <div><p class="hi">${hi}${who ? ', ' + esc(who) : ''}</p><h1>${meta.shared ? esc(meta.name) : 'Home'}</h1></div>
          <button class="home-av" data-go="settings" title="Settings">${esc((who || 'F').charAt(0).toUpperCase())}</button>
        </div>
        ${meta.shared && meta.members ? `<div class="members">${meta.members.map((u) => `<span class="avatar" title="${esc(u)}">${esc(u.charAt(0).toUpperCase())}</span>`).join('')}<span class="muted small">${meta.members.map(nice).map(esc).join(' & ')}${syncState.status === 'ok' ? ' · <span class="good">✓ Synced</span>' : ''}</span></div>` : ''}
        <div class="home-grid">
        <div class="hero2">
          <div class="h2-top"><span class="lab">Left to spend</span><span class="lab">${new Date().toLocaleDateString('en-GB', { month: 'long' })}</span></div>
          <div class="h2-val ${left < 0 ? 'bad' : ''}">${m(left)}</div>
          <div class="h2-chg">${thisM || lastM ? `Spent ${m(thisM)} this month · <b class="${diff > 0 ? 'up' : 'down'}">${diff > 0 ? '▲' : '▼'} ${m(Math.abs(diff))}</b> ${diff > 0 ? 'more' : 'less'} than last month` : 'Nothing spent yet this month'}</div>
          <div class="h2-bars">${days.map((d, i) => `<div><i class="${i === 6 ? 'on' : ''}" style="height:${Math.max(6, d.v / mx * 100)}%" title="${m(d.v)}"></i><span>${d.l}</span></div>`).join('')}</div>
          <div class="h2-row"><div><span>Saved</span><b>${m(saved)}</b></div><div><span>Still owed</span><b>${m(owed)}</b></div><div><span>In wallets</span><b>${m(inWallets)}</b></div></div>
        </div>
        <div class="home-side">
        <div class="qa">
          <button data-go="income"><span>＋</span>Money in</button>
          <button data-go="spend" data-mode="spend"><span>−</span>Money out</button>
          <button data-go="spend" data-mode="transfer"><span>⇄</span>Move</button>
          <button data-go="advisor"><span>✦</span>Ask AI</button>
        </div>
        ${due.length ? `<div class="card due-card"><h2>Bills due</h2>
          ${due.map((r) => `<div class="row between due-row"><div><b>${esc(r.name)}</b> <span class="muted small">${m(r.amount)} · due the ${ord(r.day)}</span></div><button class="btn sm primary" data-paydue="${r.id}">Mark paid</button></div>`).join('')}
        </div>` : ''}
        <div class="card bk-card"><div class="row between"><h2>Buckets</h2><button class="link" data-go="plan">Plan ›</button></div>
          <div class="bk-donut"><svg viewBox="0 0 42 42"><circle cx="21" cy="21" r="${R}" fill="none" stroke="var(--line)" stroke-width="5.2"/>${donut}</svg>
            <div class="bk-legend">${b.sections.map((sec) => `<div style="--c:${hue(sec.color)}"><i></i><span>${esc(sec.name)}<small>${sec.available < 0 ? 'over' : sec.type === 'save' || sec.type === 'invest' ? 'saved' : sec.type === 'debt' ? 'to pay' : 'left'}</small></span><b class="${sec.available < 0 ? 'bad' : ''}">${sec.available < 0 ? '−' + m(-sec.available) : m(sec.available)}</b></div>`).join('')}</div></div>
        </div>
        </div>
        </div>
        <div class="card mt"><div class="row between"><h2>Recent</h2><button class="link" data-go="history">See all ›</button></div>
          ${recent.length ? activityList(recent, false) : '<div class="empty">Nothing yet. Tap <b>Money in</b> when you get paid.</div>'}</div>`;
    },

    income() {
      return `<div class="mio"><h1>Money in</h1>
        <div class="card">
          <label class="f">How much?<div class="amount-row"><input class="big" id="incAmount" type="text" inputmode="decimal" autocomplete="off" placeholder="0.00" autofocus>${currencySelect('incCur')}</div></label>
          <div class="small muted mt-s" id="incConv"></div>
          <label class="f mt">Description<input id="incSource" placeholder="e.g. Salary, gift, freelance job"></label>
          <div class="f-label mt">Put it into</div>
          ${bucketTiles('into', incomeInto, ['Split by plan', 'all buckets'])}
          <div id="incPreview" class="mt-s">${incomePreviewHtml(0, incomeOverrides())}</div>
          <label class="f mt">Received in<select id="incWallet">${walletOptions()}</select></label>
          <details class="more mt"><summary>Date</summary><label class="f mt-s">Date<input id="incDate" type="date" value="${today()}"></label></details>
          <div class="errors mt-s" id="incErr"></div>
          <button class="btn primary mt" id="incSave" style="width:100%">Save</button>
        </div>
        ${lastIncomeId ? lastIncomeAdviceHtml() : ''}</div>`;
    },

    spend() {
      const titles = { spend: ['Money out', 'Something you bought or paid.'], transfer: ['Move money', 'Shift money between buckets or between wallets.'], wallet: ['Move money', 'Shift money between buckets or between wallets.'], recurring: ['Repeating bills', 'Rent, subscriptions, loans: logged or reminded every month.'] };
      const [t, sub] = titles[spendTab];
      const toggle = spendTab === 'transfer' || spendTab === 'wallet' ? `<div class="seg mt-s"><button data-tab="transfer" class="${spendTab === 'transfer' ? 'active' : ''}">Between buckets</button><button data-tab="wallet" class="${spendTab === 'wallet' ? 'active' : ''}">Between wallets</button></div>` : '';
      const links = spendTab === 'spend' ? `<div class="sub-links"><button class="link" data-tab="transfer">⇄ Move money</button><button class="link" data-tab="recurring">🔁 Repeating bills</button></div>` : `<div class="sub-links"><button class="link" data-tab="spend">← Back to Money out</button></div>`;
      return `<div class="mio"><h1>${t}</h1>${spendTab === 'spend' ? '' : `<p class="sub">${sub}</p>`}${toggle}
        ${lastPaymentMsg ? `<div class="card result-card mt">✓ ${esc(lastPaymentMsg)}</div>` : ''}
        ${({ spend: spendForm, transfer: transferForm, wallet: walletTransferForm, recurring: recurringPanel })[spendTab]()}
        ${links}</div>`;
    },

    plan() {
      if (planExample == null) { const avg = L.avgMonthlyIncome(state, 3); planExample = avg ? Math.round(avg / 10) * 10 : 1000; }
      return planEditing ? planEditorHtml() : planOverviewHtml();
    },

    goals() {
      const G = L.goalsProgress(state);
      const months = (n) => n == null ? 'Add money to Savings to start' : n === 0 ? '✓ Reached' : `About ${n} month${n === 1 ? '' : 's'} to go`;
      const nG = G.goals.length;
      const item = (g, i) => `<div class="gd-item" style="--c:var(--good)">
          <div class="gd-top">${g.kind === 'goal' && nG > 1 ? `<span class="gd-rank">${i + 1}</span>` : ''}<b>${esc(g.name)}</b>
            <button class="icon-btn gd-del" data-gdel="${g.id}" title="Remove">✕</button></div>
          <div class="gd-nums">${g.kind === 'debt' ? `<b>${m(g.left)}</b> <span>left to pay of ${m(g.target)}</span>` : `<b>${m(g.saved)}</b> <span>of ${m(g.target)}</span>`}</div>
          <div class="bar gd-bar"><i style="width:${g.pct}%"></i></div>
          <div class="gd-foot">${g.kind === 'debt' ? (g.left > 0 ? `<span class="muted small">${m(g.paid)} paid so far</span><button class="btn sm primary" data-gpay="${g.id}">Pay</button>` : '<b class="good">✓ Paid off</b>') : `<span class="muted small">${months(g.months)}</span>`}</div>
        </div>`;
      const addForm = (kind, q, ph) => `<div class="gd-add" data-gaddbox="${kind}">
          <input placeholder="${ph}" data-gname="${kind}" autocomplete="off">
          <div class="money-input" data-sym="${sym()}"><input type="text" inputmode="decimal" autocomplete="off" placeholder="Amount" data-gamt="${kind}"></div>
          <button class="btn primary" data-gadd="${kind}">Add</button></div>`;
      return `<div class="gd-page"><h1>Goals & debts</h1>
        <div class="card gd-pool"><span>🏦</span><div><small>In your Savings</small><b>${m(G.pool)}</b></div><p class="muted small">Goals fill up from your Savings in order: <b>#1 first</b>, then #2, and so on. Tap <b>Change order</b> to move them. Debts are paid from Savings too.</p></div>
        <div class="gd-h row between"><h2>🎯 Saving for</h2>${nG > 1 ? (goalsReorder ? '<button class="btn sm primary" id="gOrderDone">✓ Done</button>' : '<button class="btn sm" id="gOrder">↕ Change order</button>') : ''}</div>
        ${goalsReorder ? `<p class="muted small gd-empty">Hold <b>≡</b> and drag a goal up or down. The top one fills first.</p>
          <div class="gd-sort" id="gSort">${G.goals.map((g, i) => `<div class="gd-srow" data-sid="${g.id}"><span class="gd-rank">${i + 1}</span><b>${esc(g.name)}</b><span class="muted small">${m(g.target)}</span><span class="gd-handle" title="Drag">≡</span></div>`).join('')}</div>`
        : `${G.goals.map(item).join('') || '<p class="muted small gd-empty">Nothing yet. Add what you want to save for below.</p>'}
        ${addForm('goal', 'What are you saving for?', 'What for? e.g. Car, Wedding')}`}
        <h2 class="gd-h">💳 Debts to close</h2>
        ${G.debts.map(item).join('') || '<p class="muted small gd-empty">No debts. Add one below if you owe money.</p>'}
        ${addForm('debt', 'What do you owe?', 'What do you owe? e.g. Credit card')}
      </div>`;
    },

    reports() {
      const series = L.monthlySeries(state, reportRange || null);
      const from = series[0].month + '-01';
      const totIn = L.round2(L.sum(series, (r) => r.income)), totOut = L.round2(L.sum(series, (r) => r.out));
      const byType = {}; series.forEach((r) => Object.entries(r.byType).forEach(([k, v]) => { byType[k] = (byType[k] || 0) + v; }));
      const cats = L.spendingByCategory(state, from);
      const catMax = Math.max(1, ...cats.map((c) => c.amount));
      const lastMonth = L.addMonths(L.monthKey(today()), -1);
      const reports = state.monthlyReports.slice().sort((a, b) => b.month.localeCompare(a.month));
      return `<button class="link set-back" data-go="history">‹ History</button><div class="row between"><div><h1>Reports</h1><p class="sub">Where your money came from and where it went.</p></div>
          <div class="row wrap"><button class="btn" id="rpCsv">⬇ Export to Excel (CSV)</button><button class="btn primary" id="rpPrint">📄 Export PDF report</button></div></div>
        <div class="tabs">${[[3, '3 months'], [6, '6 months'], [12, '12 months'], [0, 'All time']].map(([k, l]) => `<button data-range="${k}" class="${reportRange === k ? 'active' : ''}">${l}</button>`).join('')}</div>
        <div class="grid g3">
          <div class="card stat"><div class="label">Income</div><div class="value good" data-count="${totIn}">${m(totIn)}</div><div class="muted small mt-s">${series.length} month${series.length === 1 ? '' : 's'}</div></div>
          <div class="card stat"><div class="label">Money out</div><div class="value" data-count="${totOut}">${m(totOut)}</div><div class="muted small mt-s">spent, paid & invested</div></div>
          <div class="card stat"><div class="label">Kept</div><div class="value ${totIn - totOut < 0 ? 'bad' : ''}">${totIn ? Math.round((totIn - totOut) / totIn * 100) : 0}%</div><div class="muted small mt-s">of income · ${m(totIn - totOut)} still in your buckets</div></div>
        </div>
        <div class="grid g2 mt">
          <div class="card"><div class="row between"><h2>Income vs money out</h2><div class="legend" style="margin:0"><span><b class="lg-in"></b>Income</span><span><b class="lg-out"></b>Out</span></div></div>${barChart(series)}</div>
          <div class="card"><h2>Balance over time</h2>${lineChart(series)}<p class="muted small" style="margin:6px 0 0">Total money left across all your buckets at the end of each month.</p></div>
        </div>
        <div class="grid g2 mt">
          <div class="card"><h2>Top spending</h2>${cats.length ? cats.slice(0, 10).map((c) => `<div class="hbar"><div class="row between small"><span>${esc(c.name)} <span class="muted">${esc(c.section)}</span></span><b>${m(c.amount)}</b></div><div class="bar"><i style="width:${(c.amount / catMax) * 100}%;background:${c.color}"></i></div></div>`).join('') : '<div class="empty">No spending in this period.</div>'}</div>
          <div class="card"><h2>By type</h2>${Object.keys(byType).length ? Object.entries(byType).sort((a, b) => b[1] - a[1]).map(([k, v]) => `<div class="hbar"><div class="row between small"><span>${L.SECTION_TYPES[k] ? L.SECTION_TYPES[k].label : k}</span><b>${m(v)} <span class="muted">${totOut ? Math.round(v / totOut * 100) : 0}%</span></b></div><div class="bar"><i style="width:${totOut ? v / totOut * 100 : 0}%"></i></div></div>`).join('') : '<div class="empty">Nothing yet.</div>'}</div>
        </div>
        <div class="card advice-card mt"><div class="row between"><h2>✦ Monthly AI report</h2><button class="btn sm primary" id="rpAi" ${aiBusy ? 'disabled' : ''}>${aiBusy ? 'Writing…' : `Write report for ${L.monthLabel(lastMonth)}`}</button></div>
          ${reports.length ? reports.slice(0, 6).map((r) => `<details ${r === reports[0] ? 'open' : ''}><summary><b>${L.monthLabel(r.month)}</b> <span class="muted small">written ${fmtDate(r.date)}</span></summary><div class="advice md mt-s">${md(r.text)}</div></details>`).join('') : '<p class="muted small">Get a short review of last month: what went well, what didn’t, and three things to change.</p>'}
        </div>`;
    },

    history() {
      const all = activity();
      const cur = today().slice(0, 7);
      const months = [...new Set([cur, ...all.map((r) => monthKey(r.date))])].sort().reverse();
      if (!historyMonth || !months.includes(historyMonth)) historyMonth = cur;
      const kindOk = (r) => historyFilter === 'all' || r.kind === historyFilter;
      const q = historySearch.trim().toLowerCase();
      const head = `<div class="h-page"><div class="h-top"><h1>History</h1></div>
        <div class="h-controls">
          <div class="h-search"><span>⌕</span><input id="hSearch" placeholder="Search notes, categories, amounts…" value="${esc(historySearch)}" autocomplete="off">${q ? '<button class="icon-btn" id="hClear" title="Clear">✕</button>' : ''}</div>
          <div class="seg">${[['all', 'All'], ['income', 'Money in'], ['spend', 'Money out'], ['transfer', 'Moves']].map(([k, l]) => `<button data-filter="${k}" class="${historyFilter === k ? 'active' : ''}">${l}</button>`).join('')}</div>
        </div>`;
      if (q) {
        const hits = all.filter(kindOk).filter((r) => [r.title, r.what, r.sub, r.note, String(Math.abs(r.amount))].join(' ').toLowerCase().includes(q));
        return head + `<p class="muted small">${hits.length} result${hits.length === 1 ? '' : 's'} for “${esc(historySearch)}” across all months</p>
          ${hits.length ? historyDays(hits) : '<div class="card empty">Nothing matches that search.</div>'}</div>`;
      }
      const inMonth = all.filter((r) => monthKey(r.date) === historyMonth);
      const rows = inMonth.filter(kindOk);
      const tin = L.round2(L.sum(inMonth.filter((r) => r.kind === 'income'), (r) => r.amount));
      const tout = L.round2(L.sum(inMonth.filter((r) => r.kind === 'spend'), (r) => -r.amount));
      const i = months.indexOf(historyMonth);
      return head + `
        <div class="card h-month">
          <div class="h-month-nav">
            <button class="icon-btn" data-hm="${months[i + 1] || ''}" ${months[i + 1] ? '' : 'disabled'} title="Older">‹</button>
            <select id="hMonth">${months.map((k) => `<option value="${k}" ${k === historyMonth ? 'selected' : ''}>${monthLabel(k)}</option>`).join('')}</select>
            <button class="icon-btn" data-hm="${months[i - 1] || ''}" ${i > 0 ? '' : 'disabled'} title="Newer">›</button>
          </div>
          <div class="h-sum">
            <div><span>Money in</span><b class="good">+${m(tin)}</b></div>
            <div><span>Money out</span><b>−${m(tout)}</b></div>
            <div><span>Difference</span><b class="${tin - tout < 0 ? 'bad' : ''}">${tin - tout < 0 ? '−' : '+'}${m(Math.abs(tin - tout))}</b></div>
          </div>
        </div>
        <button class="h-report" data-go="reports">
          <span class="h-report-ico">📊</span>
          <span class="h-report-txt"><b>Charts & reports</b><small>See where your money went · Download PDF or Excel</small></span>
          <span class="set-chev">›</span>
        </button>
        ${rows.length ? historyDays(rows) : `<div class="card empty">${inMonth.length ? 'Nothing of this type this month.' : 'Nothing logged in ' + monthLabel(historyMonth) + ' yet.'}</div>`}
        <p class="muted small h-hint">Tap an entry to edit or delete it.</p></div>`;
    },

    advisor() {
      const s = state.settings;
      const noKey = !s.aiEnabled || (!s.apiKey && !apiBase);
      return `<h1>AI advisor</h1><p class="sub">Ask anything about your money. The advisor sees your plan, balances, debts, goals and recent activity.</p>
        ${noKey ? `<div class="card mt" style="border-color:rgba(242,180,91,.4)"><b class="warn">AI is off.</b> <span class="muted">${s.aiEnabled ? 'Connect to the internet to use the AI advisor.' : 'Turn on the AI advisor in Settings.'} Until then you'll get offline tips.</span> <button class="btn sm" data-go="settings">Open Settings</button></div>` : ''}
        <div class="card mt"><div class="chat" id="chat">
          ${state.chat.length ? state.chat.map((c) => c.role === 'user' ? `<div class="msg user">${esc(c.content)}</div>` : `<div class="msg assistant">${avatar()}<div class="md">${md(c.content)}</div></div>`).join('') : `<div class="empty">Try: “How long until I can pay off my debts?” · “Should I move more to my wedding fund?” · “Review my spending this month.”</div>`}
          ${aiBusy ? `<div class="msg assistant">${avatar()}<div class="typing">Thinking…</div></div>` : ''}
        </div>
        <div class="chat-row mt"><input id="chatInput" placeholder="Ask the advisor…" ${aiBusy ? 'disabled' : ''}><button class="btn primary" id="chatSend" ${aiBusy ? 'disabled' : ''}>Send</button>
          ${state.chat.length ? '<button class="btn ghost" id="chatClear" title="Clear chat">Clear</button>' : ''}</div>
          <p class="muted small" style="margin:10px 0 0">AI can make mistakes. Answers are general guidance, not professional financial advice.</p></div>`;
    },

    settings() {
      const s = state.settings;
      const acc = root.account, meta = root.meta[root.active];
      const shared = Object.keys(root.books).filter((k) => k !== 'local');
      const P = settingsPane;
      const pane = (k, title, html) => `<div class="set-pane ${P === k ? '' : 'hidden'}">
          <div class="set-pane-head"><button class="set-back-btn" data-pane="" aria-label="Back to Settings">←</button><h1>${title}</h1></div>
          ${html}
          <button class="btn set-back-bottom" data-pane="">← Back to Settings</button></div>`;
      const row = (k, ico, label, val) => `<button class="set-row" data-pane="${k}"><span class="set-ico">${ico}</span><span class="set-label">${label}</span><span class="set-val">${val || ''}</span><span class="set-chev">›</span></button>`;
      const who = s.userName || (acc ? nice(acc.username) : 'You');
      return `<div class="set-page">
        <div class="set-main ${P ? 'hidden' : ''}">
          <h1>Settings</h1>
          <button class="set-profile" data-pane="account">
            <span class="avatar big">${esc(who.charAt(0).toUpperCase())}</span>
            <span class="set-pname"><b>${esc(who)}</b><small>${acc ? `${esc(acc.username)}${meta.remoteId ? ' · ✓ Synced' : ''}` : 'Not signed in · tap to sign in'}</small></span>
            <span class="set-chev">›</span>
          </button>
          <div class="set-group">
            <div class="set-row static"><span class="set-ico">🎨</span><span class="set-label">Theme</span>
              <span class="set-themes">${[['classic', 'Classic'], ['cream', 'Cream'], ['light', 'White'], ['black', 'Black'], ['navy', 'Navy']].map(([k, l]) => `<button class="sw sw-${k} ${s.theme === k ? 'active' : ''}" data-theme-pick="${k}" title="${l}" aria-label="${l}"></button>`).join('')}</span></div>
            ${row('general', '$', 'Name & currency', esc(s.currency))}
            ${row('wallets', '👛', 'Wallets', s.wallets.length)}
          </div>
          <div class="set-group">
            ${row('ai', '✦', 'AI advisor', s.aiEnabled ? 'On' : 'Off')}
            ${row('lock', '🔒', 'App lock', s.pinHash ? 'On' : 'Off')}
            ${row('account', '👥', 'Account & sharing', acc ? '' : 'Sign in')}
          </div>
          <div class="set-group">
            ${row('backup', '⇩', 'Backup', '')}
            ${row('about', 'ⓘ', 'About & updates', 'v<span class="verText2"></span>')}
          </div>
          <p class="set-foot"><a href="${PRIVACY_URL}" target="_blank" rel="noopener">Privacy</a> · <a href="${TERMS_URL}" target="_blank" rel="noopener">Terms</a> · <a href="mailto:${CONTACT}">Contact</a></p>
        </div>
        ${pane('account', 'Account & sharing', `        <div class="card account-card"><div class="row between wrap"><h2 style="margin:0">Account & sync</h2>${acc ? `<span class="muted small">Signed in as <b>${esc(acc.username)}</b> · <a href="#" id="accOut">Log out</a></span>` : ''}</div>
          ${!apiBase ? '<p class="muted small">The online service isn’t reachable right now. Check your internet connection.</p>' : !acc ? `
            <p class="muted small">Create a free account to sync this budget between your phone and computer, share a budget with someone, and get more daily AI requests.</p>
            <div class="form-grid acc-form"><label class="f">Username<input id="accUser" autocomplete="username" placeholder="e.g. leon"></label><label class="f">Password<input id="accPass" type="password" autocomplete="current-password" placeholder="8+ characters"></label></div>
            <div class="row mt-s wrap"><button class="btn primary" id="accLogin">Log in</button><button class="btn" id="accSignup">Create account</button><a href="#" id="accForgot" class="small">Forgot password?</a></div>
            <p class="muted small">Your budget is stored on the server so your devices can sync. Your PIN and any personal API key never leave this device.</p>` : `
            <div class="grid g2 mt-s">
              <div><b>This budget: ${esc(meta.name || 'My budget')}</b>
                <p class="muted small" style="margin:4px 0 10px">${meta.remoteId ? (meta.shared ? 'Shared — everyone in it sees the same buckets and entries.' : 'Syncing between your devices.') : 'Only on this device.'}</p>
                ${meta.shared && meta.members ? `<div class="members mb">${meta.members.map((u) => `<span class="avatar">${esc(u.charAt(0).toUpperCase())}</span>`).join('')}<span class="small">${meta.members.map(nice).map(esc).join(', ')}</span></div>` : ''}
                ${!meta.remoteId ? '<button class="btn primary" id="syncOn">Turn on sync</button>' : `<button class="btn" id="syncNow">Sync now</button> ${meta.shared || root.active !== 'local' ? '<button class="btn" id="bookInvite">Invite someone</button>' : ''}`}
                ${root.active !== 'local' ? '<button class="btn ghost danger" id="bookLeave">Leave this budget</button>' : ''}
              </div>
              <div><b>Shared budgets</b>
                <p class="muted small" style="margin:4px 0 10px">Plan money together, e.g. a wedding or household budget. Each person logs their own spending; everyone sees the totals.</p>
                <div class="row wrap"><button class="btn" id="bookNew">＋ New shared budget</button><input id="joinCode" placeholder="Invite code" style="width:130px;text-transform:uppercase"><button class="btn" id="bookJoin">Join</button></div>
                ${remoteBooks ? remoteBooks.filter((b) => !Object.values(root.meta).some((mm) => mm.remoteId === b.id)).map((b) => `<div class="row between mt-s small"><span>${esc(b.name)} <span class="muted">${b.shared ? b.members + ' people' : 'your budget'}</span></span><button class="btn sm" data-getbook="${b.id}">Use on this device</button></div>`).join('') : ''}
              </div>
            </div>
            ${Object.keys(root.books).length > 1 ? `<div class="mt-s small muted">Switch between budgets from the menu at the top of the sidebar.</div>` : ''}
            ${acc.hasRecovery === false ? `<div class="warn-box mt"><b>⚠ No recovery code yet.</b> If you forget your password you'd lose access. <button class="btn sm" id="secRecovery2">Create one now</button></div>` : ''}`}
        </div>
            ${acc ? `<div class="card"><h2>Account security</h2>
              <p class="muted small" style="margin-top:0">Signed in as <b>${esc(acc.username)}</b>.</p>
              <div class="row wrap"><button class="btn" id="secPass">Change password</button><button class="btn" id="secRecovery">New recovery code</button></div>
              <button class="btn ghost danger mt" id="secDelete">Delete my account…</button>
            </div>` : ''}
`)}
        ${pane('general', 'Name & currency', `          <div class="card"><h2>General</h2>
              <div class="form-grid">
                <label class="f full">Your name (the advisor uses it)<input id="sName" value="${esc(s.userName || '')}" placeholder="Optional"></label>
                <label class="f">Currency code<input id="sCur" value="${esc(s.currency)}"></label>
                <label class="f">Currency symbol<input id="sSym" value="${esc(s.currencySymbol)}"></label>
                <label class="f full">Lebanese lira rate (LBP per $1)<input id="sRate" type="text" inputmode="numeric" autocomplete="off" value="${s.lbpRate}"></label>
              </div>
              <button class="btn primary mt" id="sSave">Save</button>
          </div>
`)}
        ${pane('ai', 'AI advisor', `          <div class="card"><h2>AI advisor</h2>
            <label class="row small"><input type="checkbox" id="sAi" ${s.aiEnabled ? 'checked' : ''}> Enable AI advisor</label>
            <label class="row small mt-s"><input type="checkbox" id="sAuto" ${s.autoAdviceOnIncome ? 'checked' : ''}> Give advice automatically every time I log income</label>
            <p class="small muted">The AI is built in — no key needed (${root.account ? '30' : '10'} requests a day${root.account ? '' : '; 30 with a free account'}).</p>
            <details><summary class="small">Advanced: use my own Anthropic API key</summary>
            <label class="f mt">Anthropic API key (optional)<input id="sKey" type="password" value="${esc(s.apiKey)}" placeholder="Leave empty to use the built-in AI"></label>
            <div class="small muted mt-s">With your own key there's no daily limit; you pay Anthropic directly. It stays on this device.</div>
            <label class="f mt">Model<input id="sModel" value="${esc(s.model)}"></label></details>
            <label class="f mt">About me (the advisor uses this for context)<textarea id="sAbout" rows="4" placeholder="e.g. saving for a wedding next summer, paying off a car loan">${esc(s.aboutMe)}</textarea></label>
            <button class="btn primary mt" id="sSave2">Save</button>
          </div>
`)}
        ${pane('wallets', 'Wallets', `            <div class="card"><h2>Wallets</h2>
              <p class="muted small" style="margin-top:0">Where your money physically is — cash, cards, bank. Starting balance = what was in it before you started using the app.</p>
              ${s.wallets.map((w, i) => `<div class="wallet-edit"><input value="${esc(w.name)}" data-wname="${i}" placeholder="Wallet name"><div class="money-input" data-sym="${sym()}"><input type="text" inputmode="decimal" autocomplete="off" step="0.01" value="${w.opening || 0}" data-wopen="${i}" title="Starting balance"></div><button class="icon-btn" data-wdel="${i}" title="Delete wallet">✕</button></div>`).join('')}
              <div class="row mt-s"><button class="btn sm" id="wAdd">＋ Add wallet</button><button class="btn sm primary" id="wSave">Save wallets</button></div>
            </div>
`)}
        ${pane('lock', 'App lock', `            <div class="card"><h2>App lock</h2>
              <p class="muted small" style="margin-top:0">${s.pinHash ? 'A PIN is required when the app opens.' : 'Ask for a 4-digit PIN every time the app opens.'}</p>
              <div class="row">${s.pinHash ? '<button class="btn" id="pinChange">Change PIN</button><button class="btn ghost danger" id="pinOff">Turn off</button>' : '<button class="btn" id="pinOn">Set a PIN</button>'}</div>
            </div>
`)}
        ${pane('backup', 'Backup', `            <div class="card"><h2>Backup</h2>
              <p class="muted small" style="margin-top:0">${root.account ? 'Your budget is saved on this device and synced to your account.' : 'Your data is stored only on this device and survives updates.'} Export a backup now and then anyway.</p>
              <div class="row wrap"><button class="btn" id="bExport">Export backup</button><button class="btn" id="bImport">Import backup</button><button class="btn ghost" id="bFolder">Open data folder</button></div>
              <button class="btn danger ghost mt" id="bReset">Reset everything…</button>
            </div>
`)}
        ${pane('about', 'About & updates', `            <div class="card"><h2>About & legal</h2>
              <p class="muted small" style="margin-top:0">Leon's Ledger v<span class="verText2"></span>. AI answers are general guidance, not professional financial advice.</p>
              <div class="row wrap"><a class="btn" href="${PRIVACY_URL}" target="_blank" rel="noopener">Privacy Policy</a><a class="btn" href="${TERMS_URL}" target="_blank" rel="noopener">Terms of Use</a><a class="btn ghost" href="mailto:${CONTACT}">Contact</a></div>
            </div>
            <div class="card"><h2>Updates</h2>
              <p class="muted small" style="margin-top:0" id="updText">Version <span id="verText"></span>. ${api.platform === 'web' ? 'The app updates itself automatically whenever you open it online.' : 'The app checks for updates automatically on launch.'}</p>
              <button class="btn" id="uCheck">Check for updates</button>
            </div>
`)}
      </div>`;
    }
  };

  // ---------------- Split plan: overview + editor ----------------
  const PURPOSE = { spend: 'money you use day to day', save: 'kept for your goals', debt: 'goes to what you owe', invest: 'put to work', business: 'kept apart for your business', other: 'for anything else' };
  const pctTxt = (x) => `${L.round2(x)}%`;
  function planBar(sections) {
    return `<div class="split-bar big">${sections.map((s) => `<i style="width:${Number(s.percent) || 0}%;background:${hue(s.color)}" title="${esc(s.name)} ${s.percent}%">${(Number(s.percent) || 0) >= 9 ? `<span>${L.round2(s.percent)}%</span>` : ''}</i>`).join('')}</div>`;
  }
  function catChips(sec, c) {
    const out = [];
    if (sec.type === 'debt') {
      if (c.target) out.push(`Owes ${m(c.target)}`);
      if (c.apr) out.push(`${L.round2(c.apr)}% interest/yr`);
      if (c.minPayment) out.push(`min ${m(c.minPayment)}/month`);
    } else if (c.target) out.push(`Goal ${m(c.target)}`);
    if (c.note) out.push(esc(c.note));
    return out.length ? `<div class="chips">${out.map((x) => `<span class="chip">${x}</span>`).join('')}</div>` : '';
  }
  function planOverviewHtml() {
    const secs = state.sections;
    return `<div class="plan-top"><h1>Split plan</h1><p class="sub">How every paycheck is divided between your buckets.</p></div>
      <div class="card plan-ov">
        ${planBar(secs)}
        <div class="ov-list">${secs.map((sec, si) => `
          <div class="ov-sec" style="--c:${hue(sec.color)}">
            <div class="ov-head"><span class="dot"></span>
              <div class="ov-name"><b>${esc(sec.name)}</b><span class="ov-chips">${catChips(sec, sec.categories[0])}</span></div>
              <div class="ov-amt"><b>${pctTxt(sec.percent)}</b></div></div>
          </div>`).join('')}</div>
      </div>
      <button class="btn primary plan-edit-btn" id="planEdit">✎ Edit plan</button>
      <p class="muted small">Changes only apply to future paychecks.</p>`;
  }
  function assignStatus(total, ofWhat) {
    const d = L.round2(100 - total);
    if (Math.abs(d) < 0.001) return { cls: 'good', text: `100% of ${ofWhat} assigned ✓` };
    return d > 0 ? { cls: 'warn', text: `${d}% of ${ofWhat} still to assign` } : { cls: 'bad', text: `${-d}% too much — lower something` };
  }
  function detailsLabel(sec, c) {
    if (sec.type === 'debt') return c.target ? `Owes ${m(c.target)}` : 'Debt details';
    return c.target ? `Goal ${m(c.target)}` : (c.note ? 'Note' : 'Goal / note');
  }
  // The editor works in "% of paycheck" for every category; bucket shares are just the sum of their categories.
  function draftFromPlan(sections) {
    const d = JSON.parse(JSON.stringify(sections));
    d.forEach((sec) => { sec._lastName = sec.name; sec.categories.forEach((c) => (c.pp = L.round2((Number(sec.percent) || 0) * (Number(c.percent) || 0) / 100))); });
    return d;
  }
  const secPP = (sec) => L.round2(L.sum(sec.categories, (c) => Number(c.pp) || 0));
  const draftTotal = () => L.round2(L.sum(draftPlan, secPP));
  function planFromDraft(d) {
    return d.map((sec) => {
      const t = secPP(sec); const out = Object.assign({}, sec, { percent: t }); delete out._lastName;
      out.categories = sec.categories.map((c) => { const o = Object.assign({}, c); delete o.pp; return o; }); out.categories.forEach((c) => (c.name = out.name));
      if (t > 0) out.categories.forEach((c, i) => (c.percent = (Number(sec.categories[i].pp) || 0) / t * 100));
      else { const parts = L.distribute(100, out.categories.map(() => 1)); out.categories.forEach((c, i) => (c.percent = parts[i])); }
      return out;
    });
  }
  function draftCheck() {
    const total = draftTotal(); const errors = [];
    draftPlan.forEach((sec) => { if (!sec.categories.length) errors.push(`"${sec.name}" has no categories.`); });
    if (draftPlan.some((sec) => !String(sec.name).trim() || sec.categories.some((c) => !String(c.name).trim()))) errors.push('Give every line a name.');
    return { ok: Math.abs(total - 100) < 0.001 && !errors.length, errors, total };
  }
  function planMeter(total) {
    const left = L.round2(100 - total);
    const txt = Math.abs(left) < 0.001 ? '✓ All 100% given out' : left > 0 ? `${pctTxt(left)} left to give out` : `${pctTxt(-left)} too much. Lower something`;
    const cls = Math.abs(left) < 0.001 ? 'good' : left > 0 ? 'warn' : 'bad';
    return `<div class="pm ${cls}"><div class="pm-row"><b>${pctTxt(total)}</b><span>${txt}</span></div><div class="pm-bar"><i style="width:${Math.min(100, total)}%"></i></div></div>`;
  }
  function planEditorHtml() {
    if (!draftPlan) draftPlan = draftFromPlan(state.sections);
    const v = draftCheck(); const types = Object.entries(L.SECTION_TYPES);
    return `<div class="sticky-bar plan-edit-bar">
        <div class="row between"><h1>Edit plan</h1><div class="row"><button class="btn ghost" id="planCancel">Cancel</button><button class="btn primary" id="planSave" ${v.ok ? '' : 'disabled'}>Save</button></div></div>
        <div id="planStatus">${planMeter(v.total)}</div>
        <div class="errors" id="planErrors">${v.errors.map((e) => `<div>• ${esc(e)}</div>`).join('')}</div></div>
      <p class="plan-how">Type a <b>%</b> for each one. Together they make <b>100%</b>.</p>
      <div class="card sp-list">
      ${draftPlan.map((sec, si) => {
        const bk = 'sec|' + sec.id; const open = planOpen.has(bk);
        const extra = sec.type === 'save' || sec.type === 'invest' || sec.type === 'debt';
        return `<div class="sp-item ${open ? 'open' : ''}" style="--c:${hue(sec.color)}" data-openable>
          <div class="sp-line">
            <span class="dot"></span>
            <input class="sp-name-in" value="${esc(sec.name)}" data-s="${si}" data-k="name" placeholder="Name" aria-label="Name">
            <div class="pct-input sp-pct-in"><input type="text" inputmode="decimal" autocomplete="off" value="${secPP(sec) || ''}" placeholder="0" data-bk="${si}" aria-label="Percent"></div>
            <button class="icon-btn sp-more" data-details="${bk}" title="More">⋯</button>
          </div>
          <div class="pc-details sp-settings">
            <div class="sp-opts">
              <label class="f">Used for<select data-s="${si}" data-k="type">${types.map(([k, t]) => `<option value="${k}" ${sec.type === k ? 'selected' : ''}>${t.label}</option>`).join('')}</select></label>
              <label class="f">Colour<input type="color" value="${sec.color}" data-s="${si}" data-k="color"></label>
            </div>
            <button class="btn sm ghost danger" data-delsec="${si}">Delete ${esc(sec.name || 'this')}</button>
          </div>
        </div>`;
      }).join('')}
      </div>
      <button class="btn add-bucket" id="planAddSec">＋ Add</button>`;
  }

  // In the Classic theme the bright bucket colours are swapped for deeper, bank-like tones.
  const CLASSIC = { '#7c9cff': '#2B4C7E', '#5fd3a7': '#55806B', '#f2b45b': '#B08D57', '#f07a8a': '#8E4B4B', '#b48cf2': '#5F5A80', '#5cc6e8': '#3F6E7E', '#e8d35c': '#9C8A4E', '#9aa5b8': '#76808F', '#ff4d8d': '#8E4B4B', '#3ddc97': '#55806B' };
  const hue = (c) => ((state.settings.theme || 'classic') === 'classic' && CLASSIC[String(c).toLowerCase()]) || c;
  // ---------------- Page fragments ----------------
  function bucketRow(sec) {
    const kept = sec.type === 'save' || sec.type === 'invest';
    const cats = sec.categories;
    let pct, cls = '';
    if (sec.type === 'debt') {
      const t = L.sum(cats, (c) => (c.progress && c.progress.target) || 0); const d = L.sum(cats, (c) => (c.progress && c.progress.done) || 0);
      pct = t ? (d / t) * 100 : 0;
    } else if (kept) {
      const t = L.sum(cats, (c) => c.target || 0); pct = t ? Math.min(100, (Math.max(0, sec.available) / t) * 100) : 0;
    } else {
      const got = L.sum(cats, (c) => c.allocated + c.transferIn - c.transferOut); const spent = L.sum(cats, (c) => c.spent);
      pct = got > 0 ? Math.min(100, (spent / got) * 100) : 0; if (spent > got) cls = 'over';
    }
    const word = sec.available < 0 ? 'over' : kept ? 'saved' : sec.type === 'debt' ? 'to pay' : 'left';
    const amt = sec.available < 0 ? m(-sec.available) : m(sec.available);
    const c0 = cats[0]; let line = '';
    if (c0 && c0.progress && c0.progress.kind === 'debt') line = `${m(c0.progress.remaining)} still owed`;
    else if (c0 && c0.progress) line = `${Math.round(c0.progress.pct)}% of ${m(c0.progress.target)} goal`;
    return `<div class="bk flat" style="--c:${hue(sec.color)}"><div class="bk-sum">
        <span class="dot"></span><span class="bk-name">${esc(sec.name)}${line ? `<small class="muted">${line}</small>` : ''}</span>
        <span class="bk-amt ${sec.available < 0 ? 'bad' : ''}"><b>${amt}</b><small>${word}</small></span>
        <span class="bar ${cls}"><i style="width:${pct}%"></i></span></div></div>`;
  }
  function sectionCard(s) {
    const type = L.SECTION_TYPES[s.type];
    const kept = s.type === 'save' || s.type === 'invest';
    const head = s.available < 0 ? `<span class="bad">Over by ${m(-s.available)}</span>` : m(s.available);
    return `<div class="card section-card" style="--c:${hue(s.color)}">
      <div class="section-head"><div><div class="name">${esc(s.name)}</div><div class="muted small">${L.round2(s.percent)}% of each paycheck · ${type.label}</div></div>
        <div class="sec-total"><b>${head}</b><span class="muted small">${s.available < 0 ? 'overspent' : kept ? 'saved' : 'available'}</span></div></div>
      ${s.categories.map((c) => {
        const got = L.round2(c.allocated + c.transferIn - c.transferOut);
        let line, barPct, barCls = '', label = kept ? 'saved' : s.type === 'debt' ? 'ready to pay' : 'left';
        if (c.progress && c.progress.kind === 'debt') {
          line = `${m(c.progress.done)} paid · <b>${m(c.progress.remaining)} still owed</b> of ${m(c.progress.target)}`; barPct = c.progress.pct;
        } else if (c.progress) {
          line = `${m(Math.max(0, c.available))} of ${m(c.progress.target)} goal · ${Math.round(c.progress.pct)}%`; barPct = c.progress.pct;
        } else if (got > 0 || c.spent) {
          line = `Received ${m(got)} · ${type.past} ${m(c.spent)}`;
          barPct = got > 0 ? Math.min(100, (c.spent / got) * 100) : 100; if (c.spent > got) barCls = 'over';
        } else { line = `Gets ${L.round2(s.percent * c.percent / 100)}% of each paycheck`; barPct = 0; }
        const amt = c.available < 0 ? `<span class="bad">Over by ${m(-c.available)}</span>` : m(c.available);
        return `<div class="cat-row"><div><div>${esc(c.name)}</div><div class="muted small">${line}</div></div>
          <div class="amt">${amt}<div class="muted small" style="font-weight:400">${c.available < 0 ? 'over budget' : label}</div></div>
          <div class="bar ${barCls}"><i style="width:${barPct}%"></i></div></div>`;
      }).join('')}</div>`;
  }

  function activity() {
    const name = (sid, cid) => { const { section, category } = L.findCategory(state, sid, cid); return section ? section.name : '(deleted bucket)'; };
    const rows = [];
    const parts = (sid, cid) => { const { section, category } = L.findCategory(state, sid, cid); return section ? [category ? category.name : '?', section.name] : ['Deleted category', '']; };
    state.incomes.forEach((i) => rows.push({ kind: 'income', id: i.id, at: i.createdAt || 0, date: i.date, amount: i.amount, what: i.source || 'Income', note: i.note, detail: ['Into ' + walletName(i.walletId), i.original ? lbp(i.original.amount) : '', byTag(i)].filter(Boolean).join(' · ') }));
    state.transactions.forEach((t) => rows.push({ kind: 'spend', id: t.id, at: t.createdAt || 0, date: t.date, amount: -t.amount, what: name(t.sectionId, t.categoryId), note: t.note, detail: [walletName(t.walletId), t.original ? lbp(t.original.amount) : '', byTag(t)].filter(Boolean).join(' · ') }));
    state.walletTransfers.forEach((t) => rows.push({ kind: 'transfer', id: t.id, at: t.createdAt || 0, date: t.date, amount: t.amount, what: `${walletName(t.fromWalletId)}  ⇢  ${walletName(t.toWalletId)}`, note: t.note, detail: ['Wallet move', byTag(t)].filter(Boolean).join(' · '), wallet: true }));
    state.transfers.forEach((t) => rows.push({ kind: 'transfer', id: t.id, at: t.createdAt || 0, date: t.date, amount: t.amount, what: `${name(t.from.sectionId, t.from.categoryId)}  ⇢  ${name(t.to.sectionId, t.to.categoryId)}`, note: t.note, detail: byTag(t) }));
    rows.forEach((r) => {
      const src = r.kind === 'spend' ? state.transactions.find((t) => t.id === r.id) : null;
      if (src) { const sec = parts(src.sectionId, src.categoryId)[1] || 'Deleted bucket'; r.title = src.note || sec; r.bucket = sec; r.sub = [src.note ? '' : '', walletName(src.walletId), byTag(src)].filter(Boolean).join(' · '); r.note = ''; }
      else if (r.kind === 'income') {
        const inc = state.incomes.find((x) => x.id === r.id); const secs = [...new Set((inc.allocations || []).filter((a) => a.amount > 0).map((a) => a.sectionId))];
        const one = secs.length === 1 && state.sections.find((x) => x.id === secs[0]);
        r.title = inc.source || inc.note || 'Money in'; r.bucket = one ? one.name : 'Split by plan'; r.sub = ['Into ' + walletName(inc.walletId), byTag(inc)].filter(Boolean).join(' · '); r.note = inc.source && inc.note ? inc.note : '';
      }
      else if (r.wallet) { r.title = r.what.replace(/\s+⇢\s+/, ' → '); r.sub = r.detail; }
      else { const t = state.transfers.find((x) => x.id === r.id); const a = parts(t.from.sectionId, t.from.categoryId)[0], b = parts(t.to.sectionId, t.to.categoryId)[0]; r.title = `${a} → ${b}`; r.sub = ['Moved between buckets', byTag(t)].filter(Boolean).join(' · '); }
    });
    return rows.sort((a, b) => b.date.localeCompare(a.date) || b.at - a.at);
  }
  const monthKey = (d) => String(d).slice(0, 7);
  const monthLabel = (k) => new Date(k + '-15T12:00:00').toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
  function dayLabel(d) {
    const k = String(d).slice(0, 10); const t = today();
    const y = new Date(Date.now() - 86400000); const yk = new Date(y.getTime() - y.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    if (k === t) return 'Today'; if (k === yk) return 'Yesterday';
    const o = { weekday: 'long', day: 'numeric', month: 'short' }; if (k.slice(0, 4) !== t.slice(0, 4)) o.year = 'numeric';
    return new Date(k + 'T12:00:00').toLocaleDateString('en-GB', o);
  }
  function historyRow(r) {
    const ico = { income: ['in', '＋'], spend: ['out', '−'], transfer: ['tr', '⇄'] };
    const sub = [r.sub, r.note].filter(Boolean).join(' · ');
    return `<div class="h-row" tabindex="0">
      <span class="act-ico ${ico[r.kind][0]}">${ico[r.kind][1]}</span>
      <div class="h-main"><div class="h-title">${esc(r.title || r.what)}</div><div class="h-sub">${r.bucket ? `<span class="h-bk">${r.kind === 'income' ? '→ ' : ''}${esc(r.bucket)}</span>` : ''}${sub ? (r.bucket ? '· ' : '') + esc(sub) : ''}</div></div>
      <div class="h-amt ${r.kind === 'income' ? 'good' : ''}">${r.kind === 'income' ? '+' : r.kind === 'spend' ? '−' : ''}${m(Math.abs(r.amount))}</div>
      <div class="h-tools">${r.wallet ? '' : `<button class="btn sm ghost" data-edit="${r.kind}|${r.id}">✎ Edit</button>`}<button class="btn sm ghost danger" data-del="${r.wallet ? 'wtransfer' : r.kind}|${r.id}">✕ Delete</button></div>
    </div>`;
  }
  function historyDays(rows) {
    const days = []; rows.forEach((r) => { const k = String(r.date).slice(0, 10); const d = days[days.length - 1]; if (d && d.k === k) d.rows.push(r); else days.push({ k, rows: [r] }); });
    return days.map((d) => {
      const out = L.round2(L.sum(d.rows.filter((r) => r.kind === 'spend'), (r) => -r.amount));
      return `<div class="h-day"><div class="h-day-head"><span>${dayLabel(d.k)}</span>${out ? `<span class="muted">−${m(out)}</span>` : ''}</div>
        <div class="card h-card">${d.rows.map(historyRow).join('')}</div></div>`;
    }).join('');
  }

  function activityList(rows, editable) {
    const ico = { income: ['in', '＋'], spend: ['out', '−'], transfer: ['tr', '⇄'] };
    return `<div class="act-list">${rows.map((r) => `<div class="act-row">
        <span class="act-ico ${ico[r.kind][0]}">${ico[r.kind][1]}</span>
        <div class="act-main"><div class="act-what">${esc(r.title || r.what)}</div>
          <div class="muted small">${r.bucket ? `<b class="h-bk">${r.kind === 'income' ? '→ ' : ''}${esc(r.bucket)}</b>` : ''}${fmtDate(r.date)}</div></div>
        <div class="act-amt ${r.kind === 'income' ? 'good' : r.kind === 'spend' ? 'bad' : ''}">${r.kind === 'income' ? '+' : ''}${m(r.amount)}</div>
        ${editable ? `<div class="act-tools">${r.wallet ? '' : `<button class="icon-btn" data-edit="${r.kind}|${r.id}" title="Edit">✎</button>`}<button class="icon-btn" data-del="${r.wallet ? 'wtransfer' : r.kind}|${r.id}" title="Delete">✕</button></div>` : ''}
      </div>`).join('')}</div>`;
  }

  // Bucket tiles: every bucket with what it has right now. `first` adds an extra tile at the start.
  function bucketTiles(attr, selected, first) {
    const bal = L.balances(state);
    return `<div class="bk-pick">${first ? `<button type="button" class="bk-tile all ${selected === '' ? 'on' : ''}" data-${attr}=""><span class="dot"></span><b>${first[0]}</b><small>${first[1]}</small></button>` : ''}${state.sections.map((sec) => {
      const c = sec.categories[0]; const v = sec.id + '|' + c.id; const b = bal.get(sec.id, c.id); const av = b ? b.available : 0;
      return `<button type="button" class="bk-tile ${v === selected ? 'on' : ''}" style="--c:${hue(sec.color)}" data-${attr}="${v}"><span class="dot"></span><b>${esc(sec.name)}</b><small class="${av < 0 ? 'bad' : ''}">${av < 0 ? '−' + m(-av) : m(av)}</small></button>`;
    }).join('')}</div>`;
  }
  let incomeInto = '';   // '' = split by plan, otherwise 'sectionId|categoryId'

  function incomeOverrides() {
    if (incomeInto) { const sid = incomeInto.split('|')[0]; const o = {}; state.sections.forEach((x) => { o[x.id] = x.id === sid ? 100 : 0; }); return o; }
    if (!$('#incCustom') || !$('#incCustom').checked) return null;
    const o = {};
    $$('[data-ov]').forEach((el) => { o[el.dataset.ov] = num(el.value); });
    return o;
  }

  function incomePreviewHtml(amount, overrides) {
    if (!(amount > 0)) return '<p class="muted small" style="margin:0">Type an amount to see where it goes.</p>';
    const split = L.splitIncome(amount, state.sections, overrides);
    const parts = state.sections.map((sec, i) => ({ sec, a: split.sectionAmounts[i].amount })).filter((x) => x.a > 0);
    return `<div class="pv-line">${parts.map((x) => `<span style="--c:${hue(x.sec.color)}"><i></i>${esc(x.sec.name)} <b>+${m(x.a)}</b></span>`).join('')}</div>`;
  }

  function lastIncomeAdviceHtml() {
    const inc = state.incomes.find((i) => i.id === lastIncomeId);
    if (!inc) return '';
    return `<div class="card advice-card mt"><h2>✦ Advisor's take on ${m(inc.amount)}</h2>
      <div class="advice md">${aiBusy && !inc.advice ? '<span class="typing">Thinking about this income…</span>' : md(inc.advice || '')}</div></div>`;
  }

  function spendForm() {
    const ok = (v) => v && state.sections.some((x) => x.id + '|' + x.categories[0].id === v);
    const sel = ok(spendForm.last) ? spendForm.last : (state.sections[0].id + '|' + state.sections[0].categories[0].id);
    return `<div class="card mio-card">
      <div class="row between"><span class="f-label">How much?</span>
        <button class="btn sm" id="spScan" ${scanBusy ? 'disabled' : ''}>${scanBusy ? 'Reading receipt…' : '📷 Scan receipt'}</button><input type="file" id="spScanFile" accept="image/*" capture="environment" class="hidden"></div>
      <div class="amount-row mt-s"><input class="big" id="spAmount" type="text" inputmode="decimal" autocomplete="off" placeholder="0.00">${currencySelect('spCur')}</div>
      <div class="small muted mt-s" id="spConv"></div>
      <label class="f mt">Description<input id="spNote" placeholder="e.g. Groceries, dinner with friends"></label>
      <div class="f-label mt">Take it from</div>
      ${bucketTiles('pick', sel)}
      <select id="spCat" class="hidden">${categoryOptions(sel)}</select>
      <div id="spAvail" class="small mt-s"></div>
      <label class="f mt">Paid with<select id="spWallet">${walletOptions(spendForm.lastWallet)}</select></label>
      <details class="more mt"><summary>Date</summary><label class="f mt-s">Date<input id="spDate" type="date" value="${today()}"></label></details>
      <button class="btn primary mt" id="spSave" style="width:100%">Save</button>
    </div>`;
  }

  function transferForm() {
    return `<div class="card" style="max-width:640px">
      <div class="form-grid">
        <label class="f">From<select id="trFrom">${categoryOptions()}</select></label>
        <label class="f">To<select id="trTo">${categoryOptions()}</select></label>
        <label class="f">Amount<div class="money-input" data-sym="${sym()}"><input id="trAmount" type="text" inputmode="decimal" autocomplete="off" min="0" step="0.01" placeholder="0.00"></div></label>
        <label class="f">Date<input id="trDate" type="date" value="${today()}"></label>
        <label class="f full">Note<input id="trNote" placeholder="Optional"></label>
      </div>
      <button class="btn primary mt" id="trSave">Move money</button></div>`;
  }

  function walletTransferForm() {
    const ws = L.walletBalances(state);
    return `<div class="card" style="max-width:640px">
      <p class="muted small" style="margin-top:0">For example, withdrawing cash from your card. This only moves money between wallets — your buckets don't change.</p>
      <div class="form-grid">
        <label class="f">From<select id="wtFrom">${walletOptions()}</select></label>
        <label class="f">To<select id="wtTo">${walletOptions(state.settings.wallets[1] && state.settings.wallets[1].id)}</select></label>
        <label class="f">Amount<div class="amount-row"><input id="wtAmount" type="text" inputmode="decimal" autocomplete="off" min="0" step="0.01" placeholder="0.00">${currencySelect('wtCur')}</div></label>
        <label class="f">Date<input id="wtDate" type="date" value="${today()}"></label>
        <label class="f full">Note<input id="wtNote" placeholder="Optional"></label>
      </div>
      <button class="btn primary mt" id="wtSave">Move money</button>
      <div class="wallets mt">${ws.map((w) => `<div class="wallet"><div class="muted small">${esc(w.name)}</div><div class="w-bal">${m(w.balance)}</div></div>`).join('')}</div></div>`;
  }

  function recurringPanel() {
    const list = state.recurring;
    return `<div class="grid g12"><div class="card"><h2>Add a recurring bill</h2>
      <div class="form-grid">
        <label class="f full">Name<input id="rcName" placeholder="e.g. Rent, Netflix, Car loan"></label>
        <label class="f">Amount<div class="amount-row"><input id="rcAmount" type="text" inputmode="decimal" autocomplete="off" min="0" step="0.01" placeholder="0.00">${currencySelect('rcCur')}</div></label>
        <label class="f">Day of the month<input id="rcDay" type="text" inputmode="numeric" autocomplete="off" min="1" max="28" value="1"></label>
        <label class="f full">From bucket<select id="rcCat">${categoryOptions()}</select></label>
        <label class="f">Paid from wallet<select id="rcWallet">${walletOptions()}</select></label>
        <label class="f">When it's due<select id="rcAuto"><option value="1">Log it automatically</option><option value="0">Remind me, I'll confirm</option></select></label>
      </div>
      <button class="btn primary mt" id="rcSave">Add bill</button></div>
      <div class="card"><h2>Your recurring bills</h2>
      ${list.length ? `<table><thead><tr><th>Bill</th><th>Day</th><th class="num">Amount</th><th></th></tr></thead><tbody>${list.map((r) => {
        const { section, category } = L.findCategory(state, r.sectionId, r.categoryId);
        return `<tr><td>${esc(r.name)}<div class="muted small">${section ? esc(section.name) : '(deleted bucket)'} · ${esc(walletName(r.walletId))} · ${r.auto ? 'automatic' : 'reminder'}${r.lastLogged === L.monthKey(today()) ? ' · ✓ this month' : ''}</div></td>
          <td>${ord(r.day)}</td><td class="num">${m(r.amount)}</td><td class="num"><button class="icon-btn" data-delrc="${r.id}" title="Delete">✕</button></td></tr>`;
      }).join('')}</tbody></table>` : '<div class="empty">No recurring bills yet.</div>'}
      <p class="muted small">Automatic bills are logged the first time you open the app on or after their day. Reminders show on the dashboard (and as a notification) until you mark them paid.</p></div></div>`;
  }

  function bucketStatus(value) {
    const [sid, cid] = value.split('|');
    const { section, category } = L.findCategory(state, sid, cid);
    const b = L.balances(state).get(sid, cid);
    if (!section || !b) return '';
    let html = `<div class="stat"><div class="label">${esc(section.name)}</div><div class="value ${b.available < 0 ? 'bad' : ''}">${m(b.available)}</div><div class="muted small">available to use</div></div>
      <table class="mt"><tr><td class="muted">Allocated from income</td><td class="num">${m(b.allocated)}</td></tr>
      ${b.transferIn || b.transferOut ? `<tr><td class="muted">Moved in / out</td><td class="num">${m(b.transferIn)} / ${m(b.transferOut)}</td></tr>` : ''}
      <tr><td class="muted">${L.SECTION_TYPES[section.type].past} so far</td><td class="num">${m(b.spent)}</td></tr>`;
    if (category.target) {
      html += section.type === 'debt'
        ? `<tr><td class="muted">Total debt</td><td class="num">${m(category.target)}</td></tr><tr><td class="muted">Still owed</td><td class="num bad">${m(Math.max(0, category.target - b.spent))}</td></tr>`
        : `<tr><td class="muted">Goal</td><td class="num">${m(category.target)}</td></tr>`;
    }
    return html + '</table>';
  }

  // ---------------- Render & events ----------------
  // ---------------- Phone navigation: bottom bar + sheets ----------------
  const MORE_PAGES = ['goals', 'plan', 'history', 'settings', 'income', 'spend'];
  function updateMobileBar() {
    $$('[data-mtab]').forEach((b) => b.classList.toggle('active', b.dataset.mtab === page || (b.dataset.mtab === 'more' && ['advisor', 'reports', 'settings'].includes(page)) || (b.dataset.mtab === 'history' && page === 'reports' && false)));
  }
  function sheet(title, items, extra) {
    const rootEl = $('#sheetRoot');
    rootEl.innerHTML = `<div class="sheet-bg"><div class="sheet" role="dialog" aria-label="${esc(title)}"><div class="sheet-grip"></div><div class="sheet-title">${esc(title)}</div>
      ${extra || ''}<div class="sheet-grid">${items.map((it, i) => `<button class="sheet-item" data-si="${i}"><span class="si-icon">${it.icon}</span><span class="si-text"><b>${esc(it.label)}</b>${it.sub ? `<small>${esc(it.sub)}</small>` : ''}</span></button>`).join('')}</div></div></div>`;
    const bg = $('.sheet-bg', rootEl), sh = $('.sheet', rootEl);
    const close = () => { bg.classList.add('closing'); setTimeout(() => { rootEl.innerHTML = ''; }, 220); };
    bg.addEventListener('click', (e) => { if (e.target === bg) close(); });
    $$('[data-si]', rootEl).forEach((b) => (b.onclick = () => { const it = items[+b.dataset.si]; rootEl.innerHTML = ''; it.run(); }));
    // swipe down to close
    let y0 = null;
    sh.addEventListener('touchstart', (e) => { y0 = e.touches[0].clientY; }, { passive: true });
    sh.addEventListener('touchmove', (e) => { if (y0 == null) return; const dy = Math.max(0, e.touches[0].clientY - y0); sh.style.transform = `translateY(${dy}px)`; }, { passive: true });
    sh.addEventListener('touchend', (e) => { const dy = (e.changedTouches[0].clientY - (y0 || 0)); y0 = null; if (dy > 80) close(); else sh.style.transform = ''; });
    return { el: rootEl, close };
  }
  function openAddSheet() {
    sheet('Add', [
      { icon: '＋', label: 'Money in', sub: 'You got paid', run: () => go('income') },
      { icon: '−', label: 'Money out', sub: 'You bought or paid something', run: () => { spendTab = 'spend'; go('spend'); } },
      { icon: '📷', label: 'Scan a receipt', sub: 'Fills in Money out for you', run: () => { spendTab = 'spend'; go('spend'); const f = $('#spScanFile'); if (f) f.click(); } },
      { icon: '⇄', label: 'Move money', sub: 'Between buckets or wallets', run: () => { spendTab = 'transfer'; go('spend'); } }
    ]);
  }
  function openMoreSheet() {
    const keys = Object.keys(root.books);
    const switcher = keys.length > 1 ? `<div class="sheet-books">${keys.map((k) => `<button class="book-chip ${k === root.active ? 'active' : ''}" data-book="${k}">${esc(root.meta[k].name || 'Budget')}${root.meta[k].shared ? ' 👥' : ''}</button>`).join('')}</div>` : '';
    const status = root.account ? `<div class="sheet-status small muted">Signed in as <b>${esc(root.account.username)}</b>${syncState.status === 'ok' ? ' · <span class="good">✓ Synced</span>' : syncState.status === 'offline' ? ' · Offline' : ''}</div>` : '';
    const sh = sheet('More', [
      { icon: '✦', label: 'Ask AI', sub: 'Advice about your money', run: () => go('advisor') },
      { icon: '▦', label: 'Charts & reports', sub: 'Where your money went · PDF & Excel', run: () => go('reports') },
      { icon: '◎', label: 'Goals & debts', sub: 'What you’re saving for and what you owe', run: () => go('goals') },
      { icon: '⚙', label: 'Settings', sub: 'Account, wallets, theme', run: () => go('settings') }
    ], status + switcher);
    $$('[data-book]', sh.el).forEach((b) => (b.onclick = () => { sh.el.innerHTML = ''; switchBook(b.dataset.book); }));
  }

  function render() {
    $$('#nav button').forEach((b) => b.classList.toggle('active', b.dataset.page === page));
    updateMobileBar();
    const focused = document.activeElement && document.activeElement.id;
    $('#main').innerHTML = pages[page]();
    bind();
    if (focused && $('#' + focused)) $('#' + focused).focus();
  }

  function go(p) {
    if (p !== 'settings' || page !== 'settings') settingsPane = null;
    goalsReorder = false;
    if (page === 'plan' && p !== 'plan') { draftPlan = null; planEditing = false; }
    if (p !== 'spend') lastPaymentMsg = null;
    if (p !== 'income') lastIncomeId = null;
    page = p; render(); $('#main').scrollTop = 0;
    animateEntrance();
  }

  function animateEntrance() {
    const main = $('#main');
    main.classList.remove('page-enter'); void main.offsetWidth; main.classList.add('page-enter');
    clearTimeout(animateEntrance.t);
    animateEntrance.t = setTimeout(() => main.classList.remove('page-enter'), 1300);
    $$('[data-count]').forEach(countUp);
  }

  function countUp(el) {
    const target = Number(el.dataset.count) || 0;
    if (!target || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const start = performance.now(), dur = 900;
    const step = (now) => {
      const t = Math.min(1, (now - start) / dur), e = 1 - Math.pow(1 - t, 3);
      if (!el.isConnected) return;
      el.textContent = m(target * e);
      if (t < 1) requestAnimationFrame(step); else el.textContent = m(target);
    };
    requestAnimationFrame(step);
  }

  function bind() {
    $$('[data-go]').forEach((b) => (b.onclick = (e) => { e.preventDefault(); if (b.dataset.mode) spendTab = b.dataset.mode; go(b.dataset.go); }));
    const handlers = { dashboard: bindDashboard, income: bindIncome, spend: bindSpend, plan: bindPlan, goals: bindGoals, reports: bindReports, history: bindHistory, advisor: bindAdvisor, settings: bindSettings };
    handlers[page]();
  }

  function bindDashboard() {
    if ($('#bookSwitch2')) $('#bookSwitch2').onchange = (e) => switchBook(e.target.value);
    $$('[data-paydue]').forEach((b) => (b.onclick = async () => {
      const r = state.recurring.find((x) => x.id === b.dataset.paydue); if (!r) return;
      const tx = L.recurringTx(r, today()); state.transactions.push(tx); r.lastLogged = L.monthKey(today());
      await persist(); toast(L.paymentMessage(state, tx)); render();
    }));
    $$('[data-reask]').forEach((b) => (b.onclick = () => { const inc = state.incomes.find((i) => i.id === b.dataset.reask); if (inc) adviseOnIncome(inc); }));
  }

  function bindIncome() {
    const amt = () => readAmount('#incAmount', '#incCur').usd;
    const refresh = () => {
      const a = readAmount('#incAmount', '#incCur');
      $('#incConv').textContent = a.cur === 'LBP' && a.raw ? `${lbp(a.raw)} = ${m(a.usd)} at ${state.settings.lbpRate.toLocaleString('en-US')} LBP per $1` : '';
      $('#incPreview').innerHTML = incomePreviewHtml(a.usd, incomeOverrides());
    };
    $$('[data-into]').forEach((t) => (t.onclick = () => { incomeInto = t.dataset.into; $$('[data-into]').forEach((x) => x.classList.toggle('on', x === t)); refresh(); }));
    // typing in a percentage box only updates the numbers next to it (no redraw = no jumping cursor)
    const bindOverrides = () => 0 && $$('[data-ov]').forEach((el) => (el.oninput = () => {
      const o = incomeOverrides(); const split = L.splitIncome(amt(), state.sections, o);
      split.sectionAmounts.forEach((sa) => { const b = $(`[data-secamt="${sa.sectionId}"]`); if (b) b.textContent = m(sa.amount); });
      split.allocations.forEach((a) => { const d = $(`[data-catamt="${a.categoryId}"]`); if (d) d.textContent = m(a.amount); });
      const total = L.round2(L.sum(Object.values(o))); const t = $('#ovTotal'); if (t) { t.textContent = total + '%'; t.className = Math.abs(total - 100) < 0.001 ? 'good' : 'bad'; }
    }));
    $('#incAmount').oninput = refresh;
    $('#incCur').onchange = refresh;
    $('#incSave').onclick = async () => {
      const amt0 = readAmount('#incAmount', '#incCur');
      const amount = amt0.usd;
      const err = $('#incErr');
      if (!(amount > 0)) { err.textContent = 'Enter an amount greater than zero.'; return; }
      const v = L.validatePlan(state.sections);
      if (!v.ok) { err.innerHTML = 'Your split plan needs fixing first: ' + esc(v.errors[0]); return; }
      const ov = incomeOverrides();
      if (ov) { const t = L.round2(L.sum(Object.values(ov))); if (Math.abs(t - 100) > 0.001) { err.textContent = `Bucket percentages add up to ${t}% — they need to total 100%.`; return; } }
      const split = L.splitIncome(amount, state.sections, ov);
      const income = { id: L.uid('inc'), createdAt: Date.now(), by: whoAmI(), date: $('#incDate').value || today(), amount, walletId: $('#incWallet').value, original: amt0.original, source: $('#incSource').value.trim(), note: '', allocations: split.allocations, advice: '' };
      state.incomes.push(income);
      await persist();
      lastIncomeId = income.id;
      const into = incomeInto && state.sections.find((x) => x.id === incomeInto.split('|')[0]);
      toast(into ? `${m(amount)} added to ${into.name}.` : `${m(amount)} logged and split into your ${state.sections.length} buckets.`);
      incomeInto = '';
      if (state.settings.autoAdviceOnIncome) adviseOnIncome(income); else render();
    };
  }

  function bindSpend() {
    $$('[data-tab]').forEach((b) => (b.onclick = () => { spendTab = b.dataset.tab; lastPaymentMsg = null; render(); }));
    if (spendTab === 'spend') {
      const upd = () => {
        spendForm.last = $('#spCat').value; const [sid, cid] = spendForm.last.split('|'); const bb = L.balances(state).get(sid, cid);
        $('#spAvail').innerHTML = bb ? (bb.available >= 0 ? `<span class="muted">You have <b class="good">${m(bb.available)}</b> left here.</span>` : `<span class="bad">This bucket is already over by ${m(-bb.available)}.</span>`) : '';
      };
      $('#spCat').onchange = () => { upd(); $$('[data-pick]').forEach((x) => x.classList.toggle('on', x.dataset.pick === $('#spCat').value)); };
      $$('[data-pick]').forEach((t) => (t.onclick = () => { $('#spCat').value = t.dataset.pick; $('#spCat').onchange(); }));
      upd();
      const conv = () => { const a = readAmount('#spAmount', '#spCur'); $('#spConv').textContent = a.cur === 'LBP' && a.raw ? `${lbp(a.raw)} = ${m(a.usd)}` : ''; };
      $('#spAmount').oninput = conv; $('#spCur').onchange = conv;
      $('#spWallet').onchange = () => { spendForm.lastWallet = $('#spWallet').value; };
      $('#spScan').onclick = () => $('#spScanFile').click();
      $('#spScanFile').onchange = () => { const f = $('#spScanFile').files[0]; if (f) scanReceipt(f); };
      $('#spSave').onclick = async () => {
        const a = readAmount('#spAmount', '#spCur');
        const amount = a.usd;
        if (!(amount > 0)) return toast('Enter an amount greater than zero.', true);
        const [sectionId, categoryId] = $('#spCat').value.split('|');
        const tx = { id: L.uid('tx'), createdAt: Date.now(), by: whoAmI(), date: $('#spDate').value || today(), sectionId, categoryId, amount, original: a.original, walletId: $('#spWallet').value, method: walletName($('#spWallet').value), note: $('#spNote').value.trim() };
        state.transactions.push(tx);
        await persist();
        lastPaymentMsg = L.paymentMessage(state, tx) + (isShared() ? ' Everyone in this budget can see it now.' : '');
        render();
      };
    } else if (spendTab === 'wallet') {
      $('#wtSave').onclick = async () => {
        const a = readAmount('#wtAmount', '#wtCur');
        if (!(a.usd > 0)) return toast('Enter an amount greater than zero.', true);
        if ($('#wtFrom').value === $('#wtTo').value) return toast('Pick two different wallets.', true);
        state.walletTransfers.push({ id: L.uid('wt'), createdAt: Date.now(), by: whoAmI(), date: $('#wtDate').value || today(), fromWalletId: $('#wtFrom').value, toWalletId: $('#wtTo').value, amount: a.usd, original: a.original, note: $('#wtNote').value.trim() });
        await persist();
        lastPaymentMsg = `${m(a.usd)} moved from ${walletName($('#wtFrom').value)} to ${walletName($('#wtTo').value)}.`;
        render();
      };
    } else if (spendTab === 'recurring') {
      $('#rcSave').onclick = async () => {
        const a = readAmount('#rcAmount', '#rcCur');
        const name = $('#rcName').value.trim();
        if (!name) return toast('Give the bill a name.', true);
        if (!(a.usd > 0)) return toast('Enter an amount greater than zero.', true);
        const [sectionId, categoryId] = $('#rcCat').value.split('|');
        const day = Math.min(28, Math.max(1, Math.round(num($('#rcDay').value)) || 1));
        if ($('#rcAuto').value === '0') { try { if (window.Notification && Notification.permission === 'default') Notification.requestPermission(); } catch (_) {} }
        state.recurring.push({ id: L.uid('rc'), name, amount: a.usd, sectionId, categoryId, walletId: $('#rcWallet').value, day, auto: $('#rcAuto').value === '1', lastLogged: Number(today().slice(8, 10)) >= day ? L.monthKey(today()) : '' });
        await persist(); toast(`${name} added — next one on the ${ord(day)}.`); render();
      };
      $$('[data-delrc]').forEach((b) => (b.onclick = async () => {
        if (!(await confirmBox('Delete recurring bill?', 'Past payments stay in History.', 'Delete'))) return;
        markDeleted(b.dataset.delrc); state.recurring = state.recurring.filter((r) => r.id !== b.dataset.delrc); await persist(); render();
      }));
    } else {
      $('#trSave').onclick = async () => {
        const amount = L.round2(num($('#trAmount').value));
        if (!(amount > 0)) return toast('Enter an amount greater than zero.', true);
        if ($('#trFrom').value === $('#trTo').value) return toast('Pick two different buckets.', true);
        const [fs, fc] = $('#trFrom').value.split('|'); const [ts, tc] = $('#trTo').value.split('|');
        state.transfers.push({ id: L.uid('tr'), createdAt: Date.now(), by: whoAmI(), date: $('#trDate').value || today(), from: { sectionId: fs, categoryId: fc }, to: { sectionId: ts, categoryId: tc }, amount, note: $('#trNote').value.trim() });
        await persist();
        const a = L.findCategory(state, fs, fc).category.name, b = L.findCategory(state, ts, tc).category.name;
        lastPaymentMsg = `${m(amount)} moved from ${a} to ${b}.`;
        render();
      };
    }
  }

  function bindPlan() {
    const rerender = () => { const y = $('#main').scrollTop; render(); $('#main').scrollTop = y; };
    if (!planEditing) {
      $('#planEdit').onclick = () => { planEditing = true; draftPlan = null; render(); $('#main').scrollTop = 0; };
      return;
    }
    $$('[data-k]').forEach((el) => {
      const evt = el.type === 'color' || el.tagName === 'SELECT' ? 'change' : 'input';
      el.addEventListener(evt, () => {
        const sec = draftPlan[+el.dataset.s]; const k = el.dataset.k;
        const target = el.dataset.c != null ? sec.categories[+el.dataset.c] : sec;
        target[k] = ['percent', 'pp', 'target', 'apr', 'minPayment'].includes(k) ? num(el.value) : el.value;
        if (k === 'color' || k === 'type') rerender();       // a picker changed: safe to redraw
        else {
          // a bucket with one part: keep that part's name in step with the bucket name
          if (k === 'name' && el.dataset.c == null && sec.categories.length === 1 && (!sec.categories[0].name || sec.categories[0].name === sec._lastName || sec.categories[0].name === 'General')) { sec.categories[0].name = el.value; const ci = $(`[data-s="${el.dataset.s}"][data-c="0"][data-k="name"]`); if (ci) ci.value = el.value; }
          if (k === 'name' && el.dataset.c == null) sec._lastName = el.value;
          updateLive();
        } // typing: update numbers in place (no jumping cursor)
      });
    });
    $$('[data-bk]').forEach((el) => el.addEventListener('input', () => {
      const si = +el.dataset.bk; const sec = draftPlan[si]; const want = Math.max(0, num(el.value)); const cur = secPP(sec);
      if (cur > 0) sec.categories.forEach((c) => (c.pp = L.round2((Number(c.pp) || 0) * want / cur)));
      else sec.categories.forEach((c, i) => (c.pp = i === 0 ? want : 0));
      // fix rounding so the parts add up exactly to what was typed
      const diff = L.round2(want - secPP(sec)); if (diff && sec.categories.length) sec.categories[0].pp = L.round2(sec.categories[0].pp + diff);
      sec.categories.forEach((c, ci) => { const x = $(`[data-s="${si}"][data-c="${ci}"][data-k="pp"]`); if (x) x.value = c.pp || ''; });
      updateLive();
    }));
    function updateLive() {
      const ex = planExample;
      const v = draftCheck();
      $('#planStatus').innerHTML = planMeter(v.total);
      $('#planErrors').innerHTML = v.errors.map((e) => `<div>• ${esc(e)}</div>`).join('');
      $('#planSave').disabled = !v.ok;
      draftPlan.forEach((sec, si) => {
        const t = $(`[data-sectot="${si}"]`); if (t) t.textContent = pctTxt(secPP(sec));
        const bi = $(`[data-bk="${si}"]`); if (bi && document.activeElement !== bi) bi.value = secPP(sec) || '';
        sec.categories.forEach((c, ci) => {
          const x = $(`[data-cathelp="${si}|${ci}"]`);
          if (x) x.innerHTML = `<span class="muted small">e.g. of ${m(ex)}</span><b>${m(ex * (Number(c.pp) || 0) / 100)}</b>`;
        });
      });
    }
    $$('[data-details]').forEach((b) => (b.onclick = () => {
      const k = b.dataset.details; const row = b.closest('[data-openable]');
      if (planOpen.has(k)) planOpen.delete(k); else planOpen.add(k);
      row.classList.toggle('open', planOpen.has(k));
      if (planOpen.has(k)) { const f = $('.pc-details input:not([type=color])', row); if (f) setTimeout(() => f.focus(), 50); }
    }));
    $('#planAddSec').onclick = () => { draftPlan.push({ id: L.uid('sec'), name: '', type: 'spend', percent: 0, color: L.PALETTE[draftPlan.length % L.PALETTE.length], categories: [{ id: L.uid('cat'), name: '', percent: 100, pp: 0, target: 0, note: '' }] }); rerender(); const ins = $$('.sp-name-in'); if (ins.length) ins[ins.length - 1].focus(); };
    $$('[data-addcat]').forEach((b) => (b.onclick = () => { draftPlan[+b.dataset.addcat].categories.push({ id: L.uid('cat'), name: '', percent: 0, pp: 0, target: 0, note: '' }); rerender(); const ins = $$(`[data-s="${b.dataset.addcat}"][data-k="name"][data-c]`); if (ins.length) ins[ins.length - 1].focus(); }));
    $$('[data-delcat]').forEach((b) => (b.onclick = async () => {
      const [si, ci] = b.dataset.delcat.split('|').map(Number); const sec = draftPlan[si];
      if (sec.categories.length === 1) return toast('A bucket needs at least one category — delete the bucket instead.', true);
      if (hasHistory(sec.id, sec.categories[ci].id) && !(await confirmBox('Delete category?', `"${sec.categories[ci].name}" has history. Its past entries will stay in History but show as a deleted category.`, 'Delete'))) return;
      sec.categories.splice(ci, 1); rerender();
    }));
    $$('[data-delsec]').forEach((b) => (b.onclick = async () => {
      const sec = draftPlan[+b.dataset.delsec];
      if (!(await confirmBox('Delete bucket?', `Delete "${sec.name}" and all its categories? Past entries stay in History.`, 'Delete'))) return;
      draftPlan.splice(+b.dataset.delsec, 1); rerender();
    }));
    $('#planCancel').onclick = () => { draftPlan = null; planEditing = false; render(); $('#main').scrollTop = 0; };
    $('#planSave').onclick = async () => {
      draftPlan.forEach((x) => { x.name = x.name.trim() || 'Untitled'; x.categories.forEach((c) => (c.name = c.name.trim() || 'Untitled')); });
      const plan = planFromDraft(draftPlan); const chk = L.validatePlan(plan);
      if (!chk.ok) return toast(chk.errors[0], true);
      state.sections = plan;
      state.planUpdatedAt = Date.now();
      await persist(); toast('Plan saved. Your next paycheck will use it.'); draftPlan = null; planEditing = false; render(); $('#main').scrollTop = 0;
    };
  }

  function hasHistory(sid, cid) {
    return state.incomes.some((i) => i.allocations.some((a) => a.categoryId === cid && a.amount)) ||
      state.transactions.some((t) => t.categoryId === cid) || state.transfers.some((t) => t.from.categoryId === cid || t.to.categoryId === cid);
  }

  function bindHistory() {
    $$('[data-filter]').forEach((b) => (b.onclick = () => { historyFilter = b.dataset.filter; render(); }));
    $$('[data-hm]').forEach((b) => (b.onclick = () => { if (b.dataset.hm) { historyMonth = b.dataset.hm; render(); } }));
    if ($('#hMonth')) $('#hMonth').onchange = (e) => { historyMonth = e.target.value; render(); };
    if ($('#hClear')) $('#hClear').onclick = () => { historySearch = ''; render(); };
    const hs = $('#hSearch'); let hsT;
    if (hs) hs.oninput = () => { clearTimeout(hsT); hsT = setTimeout(() => { historySearch = hs.value; const pos = hs.selectionStart; render(); const n = $('#hSearch'); if (n) { n.focus(); n.setSelectionRange(pos, pos); } }, 250); };
    $$('.h-row').forEach((row) => (row.onclick = (e) => { if (e.target.closest('button')) return; const was = row.classList.contains('open'); $$('.h-row.open').forEach((x) => x.classList.remove('open')); if (!was) row.classList.add('open'); }));
    const listOf = { income: 'incomes', spend: 'transactions', transfer: 'transfers', wtransfer: 'walletTransfers' };
    $$('[data-del]').forEach((b) => (b.onclick = async () => {
      const [kind, id] = b.dataset.del.split('|');
      const msg = kind === 'income' ? 'Deleting an income also removes the money it added to every bucket.' : 'This entry will be removed and the bucket balance restored.';
      if (!(await confirmBox('Delete entry?', msg, 'Delete'))) return;
      markDeleted(id); state[listOf[kind]] = state[listOf[kind]].filter((x) => x.id !== id);
      await persist(); render();
    }));
    $$('[data-edit]').forEach((b) => (b.onclick = () => {
      const [kind, id] = b.dataset.edit.split('|');
      const item = state[listOf[kind]].find((x) => x.id === id);
      modal(`<h2>Edit ${kind === 'spend' ? 'payment' : kind}</h2>
        <div class="form-grid">
          <label class="f">Amount<input id="eAmount" type="text" inputmode="decimal" autocomplete="off" step="0.01" value="${item.amount}"></label>
          <label class="f">Date<input id="eDate" type="date" value="${item.date.slice(0, 10)}"></label>
          ${kind === 'spend' ? `<label class="f full">Bucket<select id="eCat">${categoryOptions(item.sectionId + '|' + item.categoryId)}</select></label>
            <label class="f">Wallet<select id="eWallet">${walletOptions(item.walletId)}</select></label>` : ''}
          ${kind === 'income' ? `<label class="f">Source<input id="eSource" value="${esc(item.source || '')}"></label><label class="f">Wallet<select id="eWallet">${walletOptions(item.walletId)}</select></label>` : ''}
          <label class="f full">Note<input id="eNote" value="${esc(item.note || '')}"></label>
        </div>
        ${kind === 'income' ? '<p class="muted small">Changing the amount re-splits it using the same proportions it was originally split with.</p>' : ''}
        <div class="row" style="justify-content:flex-end;margin-top:18px"><button class="btn ghost" data-x>Cancel</button><button class="btn primary" data-ok>Save</button></div>`,
      (el, close) => {
        $('[data-x]', el).onclick = close;
        $('[data-ok]', el).onclick = async () => {
          const amount = L.round2(num($('#eAmount', el).value));
          if (!(amount > 0)) return toast('Amount must be greater than zero.', true);
          if (kind === 'income' && amount !== item.amount) {
            const parts = L.distribute(amount, item.allocations.map((a) => a.amount || 0.0001));
            item.allocations.forEach((a, i) => (a.amount = parts[i]));
          }
          if (amount !== item.amount) item.original = null;
          item.updatedAt = Date.now();
          item.amount = amount; item.date = $('#eDate', el).value || item.date; item.note = $('#eNote', el).value.trim();
          if (kind === 'spend') { const [s, c] = $('#eCat', el).value.split('|'); item.sectionId = s; item.categoryId = c; item.walletId = $('#eWallet', el).value; item.method = walletName(item.walletId); }
          if (kind === 'income') { item.source = $('#eSource', el).value.trim(); item.walletId = $('#eWallet', el).value; }
          await persist(); close(); render(); toast('Saved.');
        };
      });
    }));
  }

  function bindAdvisor() {
    const chat = $('#chat'); if (chat) chat.scrollIntoView({ block: 'end' });
    const send = async () => {
      const text = $('#chatInput').value.trim(); if (!text || aiBusy) return;
      state.chat.push({ role: 'user', content: text, date: new Date().toISOString() });
      aiBusy = true; render();
      const history = state.chat.slice(-12).map((c) => ({ role: c.role, content: c.content }));
      while (history.length && history[0].role !== 'user') history.shift();
      const res = await askAdvisor(history);
      state.chat.push({ role: 'assistant', content: res.text, date: new Date().toISOString() });
      if (state.chat.length > 100) state.chat = state.chat.slice(-100);
      aiBusy = false; await persist(); render(); $('#chatInput') && $('#chatInput').focus();
    };
    $('#chatSend').onclick = send;
    $('#chatInput').onkeydown = (e) => { if (e.key === 'Enter') send(); };
    if ($('#chatClear')) $('#chatClear').onclick = async () => { state.chat = []; await persist(); render(); };
  }

  function bindSettings() {
    api.version().then((v) => { if ($('#verText')) $('#verText').textContent = v; $$('.verText2').forEach((x) => { x.textContent = v; }); });
    if ($('#secRecovery2')) $('#secRecovery2').onclick = () => $('#secRecovery') && $('#secRecovery').click();
    $('#sSave').onclick = async () => {
      const s = state.settings;
      s.aiEnabled = $('#sAi').checked; s.autoAdviceOnIncome = $('#sAuto').checked;
      s.apiKey = $('#sKey').value.trim(); s.model = $('#sModel').value.trim() || 'claude-haiku-5-5';
      s.aboutMe = $('#sAbout').value.trim(); s.currency = $('#sCur').value.trim() || 'USD'; s.currencySymbol = $('#sSym').value || '$';
      s.userName = $('#sName').value.trim(); s.lbpRate = Math.max(1, num($('#sRate').value) || 89500);
      if ($('#sModel').value.trim() !== 'claude-haiku-5-5') s.modelChosen = true;
      state.settingsUpdatedAt = Date.now();
      await persist(); toast('Settings saved.');
    };
    $('#bExport').onclick = async () => { const p = await api.exportData(state); if (p) toast('Backup saved to ' + p); };
    $('#bImport').onclick = async () => {
      const data = await api.importData(); if (!data) return;
      if (!(await confirmBox('Import backup?', 'This replaces all current data with the backup. Your API key is kept.', 'Import'))) return;
      const keep = Object.assign({}, state.settings); const old = state;
      state = L.migrate(data); L.DEVICE_KEYS.forEach((k) => { state.settings[k] = keep[k]; });
      state.deleted = Object.assign({}, old.deleted || {});
      [...old.incomes, ...old.transactions, ...old.transfers, ...old.walletTransfers, ...old.recurring].forEach((x) => { if (![...state.incomes, ...state.transactions, ...state.transfers, ...state.walletTransfers, ...state.recurring].some((y) => y.id === x.id)) state.deleted[x.id] = Date.now(); });
      state.planUpdatedAt = state.settingsUpdatedAt = Date.now(); root.books[root.active] = state;
      await persist(); toast('Backup imported.'); render();
    };
    if (api.platform === 'web') $('#bFolder').classList.add('hidden');
    $('#bFolder').onclick = () => api.openDataFolder();
    $('#bReset').onclick = async () => {
      if (!(await confirmBox('Are you sure you want to reset everything?', 'Every transaction will be permanently deleted, along with your plan, goals and debts. This cannot be undone. Tip: download a backup first if you might want it back.', 'Yes, delete everything'))) return;
      const keep = Object.assign({}, state.settings); const old = state;
      state = L.defaultState(); L.DEVICE_KEYS.forEach((k) => { state.settings[k] = keep[k]; });
      state.deleted = Object.assign({}, old.deleted || {});
      [...old.incomes, ...old.transactions, ...old.transfers, ...old.walletTransfers, ...old.recurring].forEach((x) => { state.deleted[x.id] = Date.now(); });
      state.planUpdatedAt = state.settingsUpdatedAt = Date.now(); root.books[root.active] = state;
      await persist(); toast('Reset done.'); render();
    };
    $('#uCheck').onclick = () => { manualUpdateCheck = true; api.checkUpdates(); };
    $$('[data-pane]').forEach((b) => (b.onclick = () => { settingsPane = b.dataset.pane || null; render(); $('#main').scrollTop = 0; }));
    if ($('#sSave2')) $('#sSave2').onclick = () => $('#sSave').click();
    bindAccount();
    $$('[data-theme-pick]').forEach((b) => (b.onclick = async () => { state.settings.theme = b.dataset.themePick; state.settings.themePicked = true; applyTheme(); await persist(); render(); }));
    const readWallets = () => state.settings.wallets.map((w, i) => Object.assign({}, w, { name: ($(`[data-wname="${i}"]`).value || '').trim() || w.name, opening: num($(`[data-wopen="${i}"]`).value) }));
    $('#wAdd').onclick = () => { state.settings.wallets = readWallets(); state.settings.wallets.push({ id: L.uid('w'), name: 'New wallet', opening: 0 }); render(); };
    $('#wSave').onclick = async () => { state.settings.wallets = readWallets(); state.settingsUpdatedAt = Date.now(); await persist(); toast('Wallets saved.'); render(); };
    $$('[data-wdel]').forEach((b) => (b.onclick = async () => {
      const i = +b.dataset.wdel, w = state.settings.wallets[i];
      if (state.settings.wallets.length === 1) return toast('You need at least one wallet.', true);
      const used = state.transactions.some((t) => t.walletId === w.id) || state.incomes.some((t) => t.walletId === w.id);
      if (used && !(await confirmBox('Delete wallet?', `"${w.name}" has history. Its entries will move to "${state.settings.wallets[i === 0 ? 1 : 0].name}".`, 'Delete'))) return;
      const to = state.settings.wallets[i === 0 ? 1 : 0].id;
      state.transactions.forEach((t) => { if (t.walletId === w.id) t.walletId = to; });
      state.incomes.forEach((t) => { if (t.walletId === w.id) t.walletId = to; });
      state.recurring.forEach((t) => { if (t.walletId === w.id) t.walletId = to; });
      state.walletTransfers = state.walletTransfers.filter((t) => t.fromWalletId !== w.id && t.toWalletId !== w.id);
      state.settings.wallets.splice(i, 1); await persist(); render();
    }));
    const setPin = () => pinDialog('Choose a 4-digit PIN', async (pin1) => pinDialog('Type it again', async (pin2) => {
      if (pin1 !== pin2) { toast("PINs didn't match. Try again.", true); return; }
      state.settings.pinHash = await sha(pin1); await persist(); toast('PIN set. Don\'t forget it — it can\'t be recovered.'); render();
    }));
    if ($('#pinOn')) $('#pinOn').onclick = setPin;
    if ($('#pinChange')) $('#pinChange').onclick = setPin;
    if ($('#pinOff')) $('#pinOff').onclick = async () => { state.settings.pinHash = ''; await persist(); toast('PIN turned off.'); render(); };
  }

  // ---------------- Updates ----------------
  api.onUpdate((u) => {
    const pill = $('#updatePill');
    const text = {
      checking: 'Checking for updates…', none: 'You have the latest version.', available: `Update ${u.version} found — downloading…`,
      downloading: `Downloading update… ${u.percent || 0}%`, ready: `Update ${u.version} is ready.`,
      error: 'Update check failed: ' + (u.message || ''), dev: 'Updates work in the installed app.'
    }[u.status] || '';
    // automatic checks stay quiet unless there is actually an update
    const quiet = !manualUpdateCheck && ['none', 'checking', 'error', 'dev'].includes(u.status);
    pill.classList.toggle('hidden', quiet || u.status === 'none' || u.status === 'checking');
    pill.innerHTML = esc(text) + (u.status === 'ready' ? '<button class="btn primary sm" id="uInstall">Restart & update</button>' : '');
    if ($('#uInstall')) $('#uInstall').onclick = () => api.installUpdate();
    if (manualUpdateCheck && ['none', 'error', 'dev'].includes(u.status)) { toast(text, u.status === 'error'); manualUpdateCheck = false; }
    if (u.status === 'none') setTimeout(() => pill.classList.add('hidden'), 10);
  });

  // ---------------- Legal & recovery ----------------
  const SITE = location.protocol === 'file:' ? 'https://leonmarkarian.github.io/leons-ledger/' : './';
  const PRIVACY_URL = SITE + 'privacy.html', TERMS_URL = SITE + 'terms.html';
  const CONTACT = 'leonmarkarian99@gmail.com';

  function showRecoveryCode(code, onDone) {
    modal(`<h2>Save your recovery code</h2>
      <p class="muted">If you ever forget your password, this code is the only way back into your account. We can't see or reset it for you.</p>
      <div class="invite-code recovery-code">${esc(code)}</div>
      <div class="row wrap"><button class="btn" data-copy>Copy</button><button class="btn" data-dl>Download as a file</button></div>
      <label class="row small mt"><input type="checkbox" data-ok-check> I've saved my recovery code somewhere safe</label>
      <div class="row" style="justify-content:flex-end;margin-top:14px"><button class="btn primary" data-ok disabled>Done</button></div>`, (el, close) => {
      $('[data-copy]', el).onclick = async () => { try { await navigator.clipboard.writeText(code); toast('Copied.'); } catch (_) { toast('Select the code and copy it.', true); } };
      $('[data-dl]', el).onclick = () => {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([`Leon's Ledger recovery code\nUsername: ${root.account ? root.account.username : ''}\nRecovery code: ${code}\n\nKeep this private. You need it to reset your password.\n`], { type: 'text/plain' }));
        a.download = 'leons-ledger-recovery-code.txt'; document.body.appendChild(a); a.click(); a.remove();
      };
      $('[data-ok-check]', el).onchange = (e) => { $('[data-ok]', el).disabled = !e.target.checked; };
      $('[data-ok]', el).onclick = () => { close(); if (onDone) onDone(); };
      $('.modal-bg').onmousedown = null;
    });
  }

  function forgotPasswordDialog(prefill, onSuccess) {
    modal(`<h2>Reset your password</h2>
      <p class="muted small">Enter your username, the recovery code you saved when you created your account, and a new password.</p>
      <label class="f">Username<input id="fpUser" value="${esc(prefill || '')}" autocomplete="username"></label>
      <label class="f mt-s">Recovery code<input id="fpCode" placeholder="XXXX-XXXX-XXXX-XXXX" style="text-transform:uppercase" autocomplete="off"></label>
      <label class="f mt-s">New password<input id="fpPass" type="password" placeholder="8+ characters" autocomplete="new-password"></label>
      <div class="row" style="justify-content:flex-end;margin-top:16px"><button class="btn ghost" data-x>Cancel</button><button class="btn primary" data-ok>Reset password</button></div>`, (el, close) => {
      $('[data-x]', el).onclick = close;
      $('[data-ok]', el).onclick = async (e) => {
        e.currentTarget.disabled = true;
        try {
          const r = await call('POST', '/auth/reset', { username: $('#fpUser', el).value.trim(), recoveryCode: $('#fpCode', el).value, newPassword: $('#fpPass', el).value });
          root.account = { token: r.token, username: r.user.username, id: r.user.id }; await api.save(root);
          close(); toast('Password changed — you’re logged in.');
          showRecoveryCode(r.recoveryCode, onSuccess);   // the old code was used up, here's the new one
        } catch (err) { toast(err.message, true); e.currentTarget.disabled = false; }
      };
    });
  }

  function passwordPrompt(title, text, okLabel, danger, extraHtml) {
    return new Promise((resolve) => {
      modal(`<h2>${esc(title)}</h2><p class="muted">${text}</p>
        <label class="f">Password<input id="ppPass" type="password" autocomplete="current-password"></label>${extraHtml || ''}
        <div class="row" style="justify-content:flex-end;margin-top:16px"><button class="btn ghost" data-x>Cancel</button><button class="btn ${danger ? 'danger-solid' : 'primary'}" data-ok>${esc(okLabel)}</button></div>`, (el, close) => {
        $('[data-x]', el).onclick = () => { close(); resolve(null); };
        $('[data-ok]', el).onclick = () => { const v = { password: $('#ppPass', el).value, extra: $('[data-extra]', el) ? $('[data-extra]', el).checked : false }; close(); resolve(v); };
        setTimeout(() => $('#ppPass', el).focus(), 50);
      });
    });
  }

  async function deleteAccountFlow() {
    const r = await passwordPrompt('Delete your account?', 'This permanently deletes your account and your synced budget from our server. Shared budgets stay for the other members. <b>This can’t be undone.</b>', 'Delete account', true,
      '<label class="row small mt"><input type="checkbox" data-extra> Also erase all budgets on this device</label>');
    if (!r) return;
    try {
      await call('POST', '/auth/delete', { password: r.password });
      root.account = null; remoteBooks = null;
      Object.keys(root.books).forEach((k) => { if (k !== 'local') { delete root.books[k]; delete root.meta[k]; } });
      delete root.meta.local.remoteId; delete root.meta.local.rev;
      if (r.extra) { root.books.local = L.defaultState(); root.device.onboarded = false; }
      useBook('local'); await api.save(root); syncState.status = 'off'; drawSync();
      toast('Your account was deleted.');
      if (r.extra) location.reload(); else go('settings');
    } catch (e) { toast(e.message, true); }
  }

  // ---------------- Account, sync & shared budgets ----------------
  async function refreshRemoteBooks() {
    try { const r = await call('GET', '/me'); remoteBooks = r.books; if (root.account) { root.account.hasRecovery = !!r.user.hasRecovery; await api.save(root); } } catch (_) { remoteBooks = null; }
  }
  async function linkRemote(bookInfo, opts) {
    // bring a server budget onto this device
    const remote = await call('GET', '/books/' + bookInfo.id);
    const ownPersonal = !remote.shared && !(opts && opts.asNew);
    const key = ownPersonal ? 'local' : bookInfo.id;
    const localCopy = root.books[key];
    root.books[key] = ownPersonal && localCopy && !L.isEmptyBudget(localCopy) ? L.mergeStates(localCopy, remote.data, { preferRemote: true }) : L.migrate(remote.data);
    root.meta[key] = { name: remote.name, remoteId: remote.id, rev: remote.rev, shared: !!remote.shared };
    await switchBook(key);
  }
  function bindAccount() {
    const busy = (b, on) => { if (b) { b.disabled = on; } };
    const doAuth = async (path, btn) => {
      const username = $('#accUser').value.trim(), password = $('#accPass').value;
      busy(btn, true);
      try {
        const r = await call('POST', path, { username, password });
        root.account = { token: r.token, username: r.user.username, id: r.user.id };
        await api.save(root);
        if (r.recoveryCode) await new Promise((res) => showRecoveryCode(r.recoveryCode, res));
        await refreshRemoteBooks();
        // a personal budget already on the server (logging in on a second device)?
        const mine = (remoteBooks || []).find((b) => !b.shared && b.role === 'owner');
        if (mine && !root.meta.local.remoteId) {
          if (await confirmBox('Use your synced budget?', L.isEmptyBudget(root.books.local) ? 'Your budget from your other device will be downloaded here.' : 'Your budget from your other device will be combined with what is on this device.', 'Yes, sync it')) await linkRemote(mine);
        }
        toast(path === '/auth/signup' ? 'Account created — welcome!' : 'Logged in.');
        render();
      } catch (e) { toast(e.message, true); busy(btn, false); }
    };
    if ($('#accLogin')) $('#accLogin').onclick = (e) => doAuth('/auth/login', e.currentTarget);
    if ($('#accForgot')) $('#accForgot').onclick = (e) => { e.preventDefault(); forgotPasswordDialog($('#accUser').value.trim(), () => render()); };
    if ($('#secPass')) $('#secPass').onclick = () => {
      modal(`<h2>Change password</h2><label class="f">Current password<input id="cpOld" type="password" autocomplete="current-password"></label>
        <label class="f mt-s">New password<input id="cpNew" type="password" placeholder="8+ characters" autocomplete="new-password"></label>
        <p class="muted small">Your other devices will be logged out.</p>
        <div class="row" style="justify-content:flex-end;margin-top:12px"><button class="btn ghost" data-x>Cancel</button><button class="btn primary" data-ok>Change</button></div>`, (el, close) => {
        $('[data-x]', el).onclick = close;
        $('[data-ok]', el).onclick = async () => {
          try { await call('POST', '/auth/password', { oldPassword: $('#cpOld', el).value, newPassword: $('#cpNew', el).value }); close(); toast('Password changed.'); }
          catch (e) { toast(e.message, true); }
        };
      });
    };
    if ($('#secRecovery')) $('#secRecovery').onclick = async () => {
      const r = await passwordPrompt('New recovery code', 'Enter your password to create a new recovery code. Your old code will stop working.', 'Create code');
      if (!r) return;
      try { const x = await call('POST', '/auth/recovery', { password: r.password }); root.account.hasRecovery = true; await api.save(root); showRecoveryCode(x.recoveryCode, () => render()); }
      catch (e) { toast(e.message, true); }
    };
    if ($('#secDelete')) $('#secDelete').onclick = deleteAccountFlow;
    if ($('#accSignup')) $('#accSignup').onclick = (e) => doAuth('/auth/signup', e.currentTarget);
    if ($('#accOut')) $('#accOut').onclick = async (e) => {
      e.preventDefault();
      if (!(await confirmBox('Log out?', 'Your budgets stay on this device. Shared budgets will stop syncing until you log in again.', 'Log out'))) return;
      try { await call('POST', '/auth/logout'); } catch (_) {}
      root.account = null; remoteBooks = null; await api.save(root); syncState.status = 'off'; drawSync(); render();
    };
    if ($('#syncOn')) $('#syncOn').onclick = async (e) => {
      busy(e.currentTarget, true);
      try {
        const meta = root.meta[root.active];
        const r = await call('POST', '/books', { name: meta.name || 'My budget', shared: false, data: L.forUpload(state) });
        Object.assign(meta, { remoteId: r.id, rev: r.rev });
        await persist({ noSync: true }); toast('Sync is on. Log in on your other devices with the same account.'); syncActive(); render();
      } catch (err2) { toast(err2.message, true); busy(e.currentTarget, false); }
    };
    if ($('#syncNow')) $('#syncNow').onclick = async () => { await syncActive(); toast(syncState.status === 'ok' ? 'All synced.' : syncState.msg || 'Could not sync right now.', syncState.status !== 'ok'); };
    if ($('#bookInvite')) $('#bookInvite').onclick = async () => {
      try {
        const meta = root.meta[root.active];
        const r = await call('POST', '/books/' + meta.remoteId + '/invite');
        meta.shared = true; await persist({ noSync: true }); drawSync();
        modal(`<h2>Invite to “${esc(meta.name)}”</h2><p class="muted">Ask them to open Leon's Ledger → Settings → Account & sync, create an account, and enter this code under <b>Shared budgets</b>:</p>
          <div class="invite-code">${r.code}</div><p class="muted small">The code works for 7 days.</p><div class="row" style="justify-content:flex-end"><button class="btn primary" data-x>Done</button></div>`, (el, close) => { $('[data-x]', el).onclick = close; });
      } catch (e) { toast(e.message, true); }
    };
    if ($('#bookNew')) $('#bookNew').onclick = () => {
      modal(`<h2>New shared budget</h2><label class="f">Name<input id="nbName" placeholder="e.g. Wedding, Home"></label>
        <p class="muted small">It starts with the default split plan — adjust it in Split plan. Then invite the other person.</p>
        <div class="row" style="justify-content:flex-end;margin-top:14px"><button class="btn ghost" data-x>Cancel</button><button class="btn primary" data-ok>Create</button></div>`, (el, close) => {
        $('[data-x]', el).onclick = close;
        $('[data-ok]', el).onclick = async () => {
          const name = $('#nbName', el).value.trim() || 'Shared budget';
          try {
            const fresh = L.defaultState(); fresh.settings.wallets = JSON.parse(JSON.stringify(state.settings.wallets)).map((w) => Object.assign(w, { opening: 0 }));
            fresh.settings.currency = state.settings.currency; fresh.settings.currencySymbol = state.settings.currencySymbol; fresh.settings.lbpRate = state.settings.lbpRate;
            fresh.planUpdatedAt = fresh.settingsUpdatedAt = Date.now();
            const r = await call('POST', '/books', { name, shared: true, data: L.forUpload(fresh) });
            root.books[r.id] = fresh; root.meta[r.id] = { name, remoteId: r.id, rev: r.rev, shared: true };
            close(); await switchBook(r.id); go('settings'); toast(`“${name}” created. Tap “Invite someone” to share it.`);
          } catch (e) { toast(e.message, true); }
        };
      });
    };
    if ($('#bookJoin')) $('#bookJoin').onclick = async () => {
      const code = $('#joinCode').value.trim().toUpperCase(); if (!code) return;
      try { const b = await call('POST', '/join', { code }); await linkRemote(b, { asNew: true }); toast(`You joined “${b.name}”.`); go('dashboard'); }
      catch (e) { toast(e.message, true); }
    };
    if ($('#bookLeave')) $('#bookLeave').onclick = async () => {
      const key = root.active, meta = root.meta[key];
      if (!(await confirmBox('Leave this budget?', `“${meta.name}” will be removed from this device and you'll stop seeing it. Others keep it.`, 'Leave'))) return;
      try { await call('POST', '/books/' + meta.remoteId + '/leave'); } catch (_) {}
      delete root.books[key]; delete root.meta[key]; await switchBook('local'); go('dashboard');
    };
    $$('[data-getbook]').forEach((b) => (b.onclick = async () => {
      const info = remoteBooks.find((x) => x.id === b.dataset.getbook);
      try { await linkRemote(info, { asNew: !!info.shared || !!root.meta.local.remoteId }); toast(`“${info.name}” is now on this device.`); }
      catch (e) { toast(e.message, true); }
    }));
    if (root.account && remoteBooks == null) refreshRemoteBooks().then(() => { if (page === 'settings' && remoteBooks && remoteBooks.length) render(); });
  }

  function bindGoals() {
    $$('[data-gadd]').forEach((b) => (b.onclick = async () => {
      const kind = b.dataset.gadd; const name = $(`[data-gname="${kind}"]`).value.trim(); const target = num($(`[data-gamt="${kind}"]`).value);
      if (!name) return toast(kind === 'debt' ? 'Write what you owe.' : 'Write what you are saving for.', true);
      if (!(target > 0)) return toast('Type the amount.', true);
      const order = kind === 'goal' ? L.goalsProgress(state).goals.length : undefined;
      state.goals.push({ id: L.uid('g'), kind, name, target, order, createdAt: Date.now(), updatedAt: Date.now() });
      await persist(); toast(kind === 'debt' ? 'Debt added.' : 'Goal added.'); render();
    }));
    $$('[data-gname], [data-gamt]').forEach((el) => (el.onkeydown = (e) => { if (e.key === 'Enter') { const k = el.dataset.gname || el.dataset.gamt; $(`[data-gadd="${k}"]`).click(); } }));
    if ($('#gOrder')) $('#gOrder').onclick = () => { goalsReorder = true; render(); };
    if ($('#gOrderDone')) $('#gOrderDone').onclick = async () => {
      $$('#gSort .gd-srow').forEach((row, k) => { const g = state.goals.find((x) => x.id === row.dataset.sid); if (g) { g.order = k; g.updatedAt = Date.now(); } });
      goalsReorder = false; await persist(); toast('Order saved.'); render();
    };
    // drag to reorder (mouse and touch), only by the ≡ handle and only in "Change order" mode
    const box = $('#gSort');
    if (box) $$('.gd-handle', box).forEach((h) => h.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      const row = h.closest('.gd-srow'); const startY = e.clientY; const rows = () => $$('.gd-srow', box);
      const hgt = row.getBoundingClientRect().height + 8;
      row.classList.add('dragging'); h.setPointerCapture(e.pointerId);
      let lastY = startY;
      const moveTo = (ev) => {
        const dy = ev.clientY - startY; row.style.transform = `translateY(${dy}px)`;
        const list = rows(); const i = list.indexOf(row);
        if (ev.clientY - lastY > hgt / 2 && i < list.length - 1) { box.insertBefore(list[i + 1], row); lastY += hgt; }
        else if (lastY - ev.clientY > hgt / 2 && i > 0) { box.insertBefore(row, list[i - 1]); lastY -= hgt; }
        row.style.transform = `translateY(${ev.clientY - lastY}px)`;
        rows().forEach((r, k) => { $('.gd-rank', r).textContent = k + 1; });
      };
      const end = () => { row.classList.remove('dragging'); row.style.transform = ''; h.removeEventListener('pointermove', moveTo); h.removeEventListener('pointerup', end); h.removeEventListener('pointercancel', end); };
      h.addEventListener('pointermove', moveTo); h.addEventListener('pointerup', end); h.addEventListener('pointercancel', end);
    }));
    $$('[data-gdel]').forEach((b) => (b.onclick = async () => {
      const g = state.goals.find((x) => x.id === b.dataset.gdel); if (!g) return;
      if (!(await confirmBox('Remove?', `Remove “${g.name}”? ${g.kind === 'debt' ? 'Payments you made stay in History.' : 'Your savings stay where they are.'}`, 'Remove'))) return;
      state.goals = state.goals.filter((x) => x.id !== g.id); state.deleted[g.id] = Date.now();
      await persist(); render();
    }));
    $$('[data-gpay]').forEach((b) => (b.onclick = () => {
      const G = L.goalsProgress(state); const d = G.debts.find((x) => x.id === b.dataset.gpay); if (!d) return;
      const saveSec = state.sections.find((x) => x.type === 'save') || state.sections.find((x) => x.type === 'invest') || state.sections[0];
      const def = saveSec.id + '|' + saveSec.categories[0].id;
      modal(`<h2>Pay ${esc(d.name)}</h2><p class="muted small">${m(d.left)} left to pay.</p>
        <label class="f">How much?<div class="money-input" data-sym="${sym()}"><input id="gpAmt" type="text" inputmode="decimal" autocomplete="off" value="${Math.min(d.left, Math.max(0, G.pool)) || ''}"></div></label>
        <label class="f mt">Take it from<select id="gpFrom">${categoryOptions(def)}</select></label>
        <label class="f mt">Paid with<select id="gpWallet">${walletOptions()}</select></label>
        <div class="row" style="justify-content:flex-end;gap:8px;margin-top:16px"><button class="btn ghost" data-x>Cancel</button><button class="btn primary" data-ok>Pay</button></div>`, (el, close) => {
        $('[data-x]', el).onclick = close;
        $('[data-ok]', el).onclick = async () => {
          const amount = num($('#gpAmt', el).value); if (!(amount > 0)) return toast('Type the amount.', true);
          const [sectionId, categoryId] = $('#gpFrom', el).value.split('|'); const w = $('#gpWallet', el).value;
          state.transactions.push({ id: L.uid('tx'), createdAt: Date.now(), by: whoAmI(), date: today(), sectionId, categoryId, amount, walletId: w, method: walletName(w), note: 'Paid: ' + d.name, debtId: d.id });
          await persist(); close(); toast(`${m(amount)} paid towards ${d.name}.`); render();
        };
      });
    }));
  }

  function bindReports() {
    $$('[data-range]').forEach((b) => (b.onclick = () => { reportRange = Number(b.dataset.range); render(); animateEntrance(); }));
    $('#rpCsv').onclick = async () => {
      const csv = L.toCSV(state), name = `leons-ledger-${today()}.csv`;
      if (api.exportCSV) { const p = await api.exportCSV(name, csv); if (p) toast('Saved to ' + p); return; }
      const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' })); a.download = name; document.body.appendChild(a); a.click(); a.remove();
    };
    $('#rpPrint').onclick = async () => {
      const html = window.LedgerReport.build(state, L, { months: reportRange, logoSvg: $('.brand .logo').innerHTML });
      const name = `Leons-Ledger-report-${today()}.pdf`;
      if (api.exportPDF) { toast('Creating your PDF…'); const p = await api.exportPDF(html, name); if (p) toast('PDF saved to ' + p); return; }
      // phone / browser: print the designed report (choose "Save as PDF")
      const f = document.createElement('iframe');
      f.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0';
      document.body.appendChild(f);
      f.onload = () => { setTimeout(() => { f.contentWindow.focus(); f.contentWindow.print(); setTimeout(() => f.remove(), 60000); }, 300); };
      f.srcdoc = html;
    };
    $('#rpAi').onclick = async () => {
      const month = L.addMonths(L.monthKey(today()), -1);
      const r = L.monthlySeries(state, 2)[0];
      const cats = L.spendingByCategory(state, month + '-01', month + '-31').slice(0, 8).map((c) => `${c.name} (${c.section}) ${m(c.amount)}`).join('; ');
      aiBusy = true; render();
      const res = await askAdvisor([{ role: 'user', content: `Write my monthly money report for ${L.monthLabel(month)}. That month: income ${m(r.income)}, money out ${m(r.out)}, net ${m(r.net)}. Top spending: ${cats || 'none logged'}. Structure it as: a one-line summary, what went well, what didn't, and exactly three specific things to do this month. Keep it short.` }]);
      state.monthlyReports = state.monthlyReports.filter((x) => x.month !== month);
      state.monthlyReports.push({ month, text: res.text, date: today() });
      aiBusy = false; await persist(); render();
    };
  }

  // ---------------- PIN lock ----------------
  async function sha(text) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('leons-ledger:' + text));
    return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  function keypad(title, onDone, opts) {
    const root = opts && opts.lock ? $('#lockRoot') : $('#modalRoot');
    let pin = '';
    root.innerHTML = `<div class="${opts && opts.lock ? 'lock-screen' : 'modal-bg'}"><div class="pin-box">
      ${opts && opts.lock ? `<div class="logo lock-logo">${$('.brand .logo').innerHTML}</div>` : ''}
      <h2>${esc(title)}</h2><div class="pin-dots">${'<i></i>'.repeat(4)}</div><div class="pin-err small bad"></div>
      <div class="pin-pad">${[1, 2, 3, 4, 5, 6, 7, 8, 9, '', 0, '⌫'].map((k) => k === '' ? '<span></span>' : `<button class="btn pin-key" data-k="${k}">${k}</button>`).join('')}</div>
      ${opts && opts.lock ? '' : '<button class="btn ghost mt" data-x>Cancel</button>'}</div></div>`;
    const box = $('.pin-box', root);
    const draw = () => $$('.pin-dots i', box).forEach((d, i) => d.classList.toggle('on', i < pin.length));
    const press = async (k) => {
      if (k === '⌫') pin = pin.slice(0, -1); else if (pin.length < 4) pin += k;
      draw();
      if (pin.length === 4) { const p = pin; pin = ''; const ok = await onDone(p); if (ok === false) { $('.pin-err', box).textContent = 'Wrong PIN'; box.classList.add('shake'); setTimeout(() => { box.classList.remove('shake'); draw(); }, 400); } }
    };
    $$('.pin-key', box).forEach((b) => (b.onclick = () => press(b.dataset.k)));
    const onKey = (e) => { if (!root.contains(box)) return document.removeEventListener('keydown', onKey); if (/^[0-9]$/.test(e.key)) press(e.key); if (e.key === 'Backspace') press('⌫'); };
    document.addEventListener('keydown', onKey);
    if ($('[data-x]', root)) $('[data-x]', root).onclick = () => { root.innerHTML = ''; };
    return () => { root.innerHTML = ''; document.removeEventListener('keydown', onKey); };
  }
  function pinDialog(title, cb) { const close = keypad(title, async (p) => { close(); await cb(p); }); }
  function lockScreen() {
    return new Promise((resolve) => {
      const close = keypad('Enter your PIN', async (p) => { if ((await sha(p)) === state.settings.pinHash) { close(); resolve(); return true; } return false; }, { lock: true });
    });
  }

  // ---------------- Recurring bills ----------------
  async function processRecurring() {
    const due = L.dueRecurring(state);
    let changed = false;
    for (const r of due) {
      if (r.auto) {
        const tx = L.recurringTx(r, today()); state.transactions.push(tx); r.lastLogged = L.monthKey(today()); changed = true;
        toast(`${r.name}: ${m(r.amount)} logged automatically.`);
      } else if (!r.notified || r.notified !== today()) {
        r.notified = today(); changed = true;
        try { if (window.Notification && Notification.permission === 'granted') new Notification("Bill due — Leon's Ledger", { body: `${r.name}: ${m(r.amount)}`, icon: 'icons/icon-192.png' }); } catch (_) {}
      }
    }
    if (changed) await persist();
    return changed;
  }

  // ---------------- First launch: welcome & setup ----------------
  const CURRENCIES = [['USD', '$'], ['EUR', '€'], ['GBP', '£'], ['AED', 'AED '], ['SAR', 'SAR '], ['CAD', 'C$'], ['AUD', 'A$']];
  const WALLET_CHOICES = ['Cash', 'Bank card', 'Whish Money', 'OMT Pay', 'Savings account', 'Credit card'];

  function needsOnboarding() {
    if (root.device.onboarded) return false;
    const hasData = Object.values(root.books).some((b) => (b.incomes || []).length || (b.transactions || []).length) || !!root.account;
    if (hasData) { root.device.onboarded = true; api.save(root); return false; }
    return true;
  }

  // ---- Intro slides shown before setup ----
  const INTRO = [
    { t: 'Money in, money out', s: 'All in one place', art: () => `
      <div class="ia ia-flow">
        <div class="ia-chip in" style="--d:.15s"><span>＋</span><b>Salary</b><em>+$1,700</em></div>
        <div class="ia-chip out" style="--d:.45s"><span>−</span><b>Groceries</b><em>−$64</em></div>
        <div class="ia-chip out" style="--d:.75s"><span>−</span><b>Rent</b><em>−$520</em></div>
        <div class="ia-total" style="--d:1.15s"><small>Left to spend</small><b>$1,116</b></div>
      </div>` },
    { t: 'Plan it once', s: 'Divides automatically', art: () => `
      <div class="ia ia-split">
        <div class="ia-pay"><small>Paycheck</small><b>$1,000</b></div>
        <div class="ia-arrow">↓</div>
        ${[['Needs', 50, 0], ['Wants', 20, 1], ['Savings', 20, 2], ['Debt', 10, 3]].map(([n, p, i]) => `
          <div class="ia-row" style="--d:${0.5 + i * 0.18}s"><span>${n}</span><i style="--w:${p * 2}%;background:${L.PALETTE[i]}"></i><b>$${p * 10}</b></div>`).join('')}
      </div>` },
    { t: 'Meet your goals on time', s: '', art: () => `
      <div class="ia ia-goal">
        <svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="50" class="trk"/><circle cx="60" cy="60" r="50" class="prg"/></svg>
        <div class="ia-goal-in"><b>100%</b><small>Japan trip</small></div>
        <div class="ia-check">✓ On time</div>
      </div>` },
    { t: 'Ask for advice about your finances', s: '', art: () => `
      <div class="ia ia-chat">
        <div class="ia-msg me" style="--d:.2s">Can I afford a trip in June?</div>
        <div class="ia-msg ai typing" style="--d:.8s"><i></i><i></i><i></i></div>
        <div class="ia-msg ai" style="--d:1.7s">Yes. Put <b>$250</b> a month into Travel and you'll have it by May.</div>
      </div>` },
    { t: 'Share your budget', s: 'Same account, different people', art: () => `
      <div class="ia ia-share">
        <div class="ia-av a" style="--d:.15s">L</div>
        <div class="ia-av b" style="--d:.35s">M</div>
        <svg class="ia-lines" viewBox="0 0 240 120"><path d="M40 30 C 90 30, 100 60, 120 60" /><path d="M200 30 C 150 30, 140 60, 120 60" /></svg>
        <div class="ia-book" style="--d:.8s"><small>Our home</small><b>$2,430</b><span>✓ Synced</span></div>
      </div>` }
  ];
  function introHtml(i) {
    const last = i === INTRO.length - 1;
    return `<div class="intro">
      <div class="intro-top"><div class="intro-logo">${$('.brand .logo').innerHTML}</div>${last ? '<span></span>' : '<button class="link intro-skip" data-iskip>Skip</button>'}</div>
      <div class="intro-track" style="--i:${i}">${INTRO.map((sl, k) => `
        <section class="intro-slide ${k === i ? 'on' : ''}" aria-hidden="${k !== i}">
          <div class="intro-art">${k === i ? sl.art() : ''}</div>
          <h1>${sl.t}</h1>${sl.s ? `<p>${sl.s}</p>` : ''}
        </section>`).join('')}</div>
      <div class="intro-bottom">
        <div class="intro-dots">${INTRO.map((_, k) => `<i class="${k === i ? 'on' : ''}" data-igo="${k}"></i>`).join('')}</div>
        ${last ? `<button class="btn primary ob-main" data-next>Get started</button>
          <button class="btn ghost ob-main" data-login>I already have an account</button>
          <p class="muted small ob-legal">By continuing you agree to the <a href="${TERMS_URL}" target="_blank" rel="noopener">Terms</a> and <a href="${PRIVACY_URL}" target="_blank" rel="noopener">Privacy Policy</a>.</p>`
        : `<button class="btn primary ob-main" data-inext>Next</button>`}
      </div></div>`;
  }

  function onboarding() {
    return new Promise((resolve) => {
      const host = $('#onboardRoot');
      const ob = { slide: 0, step: 0, name: '', cur: 'USD', lira: false, rate: 89500, wallets: ['Cash', 'Bank card'], tpl: 'balanced', mode: 'new' };
      const finish = async (opts) => {
        if (!(opts && opts.keepBook)) {
          const st = L.defaultState();
          st.settings.userName = ob.name.trim();
          const c = CURRENCIES.find((x) => x[0] === ob.cur) || CURRENCIES[0];
          st.settings.currency = c[0]; st.settings.currencySymbol = c[1];
          st.settings.lbpRate = ob.lira ? Math.max(1, num(ob.rate) || 89500) : 89500;
          st.settings.wallets = (ob.wallets.length ? ob.wallets : ['Cash']).map((n, i) => ({ id: 'w_' + i + '_' + n.toLowerCase().replace(/[^a-z0-9]+/g, ''), name: n, opening: 0 }));
          st.sections = L.templateSections(ob.tpl);
          st.planUpdatedAt = st.settingsUpdatedAt = Date.now();
          L.DEVICE_KEYS.forEach((k) => { st.settings[k] = root.device[k]; });
          root.books.local = st; useBook('local');
        }
        root.device.onboarded = true; await api.save(root);
        if (opts && opts.keepAfter) { applyTheme(); render(); resolve(null); return; }
        host.classList.add('closing');
        setTimeout(() => { host.innerHTML = ''; host.classList.remove('closing'); resolve(opts && opts.goto); }, 300);
      };
      const STEPS = ['welcome', 'you', 'wallets', 'plan', 'account', 'done'];
      const draw = () => {
        const key = ob.mode === 'login' ? 'login' : STEPS[ob.step];
        if (key === 'welcome') { drawIntro(); return; }
        const dots = ob.mode === 'login' ? '' : `<div class="ob-dots">${STEPS.slice(1, 5).map((_, i) => `<i class="${i + 1 <= ob.step ? 'on' : ''}"></i>`).join('')}</div>`;
        const logoHtml = $('.brand .logo').innerHTML;
        const body = {
          welcome: () => `<div class="ob-logo">${logoHtml}</div>
            <h1>Welcome to Leon's Ledger</h1>
            <p class="muted">Split every paycheck automatically, see where your money goes, and get advice from a built-in AI.</p>
            <div class="ob-feats">
              <div><span>%</span><b>Auto-split income</b><small>Every payment divided into your buckets.</small></div>
              <div><span>✦</span><b>AI advisor</b><small>Advice based on your real numbers.</small></div>
              <div><span>👥</span><b>Budget together</b><small>Share a budget with a partner or team.</small></div>
            </div>
            <button class="btn primary ob-main" data-next>Get started</button>
            <button class="btn ghost ob-main" data-login>I already have an account</button>
            <p class="muted small ob-legal">By continuing you agree to the <a href="${TERMS_URL}" target="_blank" rel="noopener">Terms</a> and <a href="${PRIVACY_URL}" target="_blank" rel="noopener">Privacy Policy</a>.</p>`,
          you: () => `<h2>About you</h2><p class="muted">This makes the app and its AI advice feel like yours.</p>
            <label class="f">Your first name<input id="obName" value="${esc(ob.name)}" placeholder="e.g. Leon" autocomplete="given-name"></label>
            <label class="f mt">Main currency<select id="obCur">${CURRENCIES.map(([c]) => `<option ${c === ob.cur ? 'selected' : ''}>${c}</option>`).join('')}</select></label>
            <label class="row small mt"><input type="checkbox" id="obLira" ${ob.lira ? 'checked' : ''}> I also pay in Lebanese lira (LBP)</label>
            <label class="f mt-s ${ob.lira ? '' : 'hidden'}" id="obRateBox">LBP per 1 ${esc(ob.cur)}<input id="obRate" inputmode="numeric" value="${ob.rate}"></label>`,
          wallets: () => `<h2>Where's your money?</h2><p class="muted">Pick the places you pay from. You can add or rename them later.</p>
            <div class="ob-chips">${[...new Set([...WALLET_CHOICES, ...ob.wallets])].map((w) => `<button class="ob-chip ${ob.wallets.includes(w) ? 'on' : ''}" data-w="${esc(w)}">${ob.wallets.includes(w) ? '✓ ' : ''}${esc(w)}</button>`).join('')}</div>
            <div class="chat-row mt"><input id="obNewW" placeholder="Add another (e.g. My bank)"><button class="btn" id="obAddW">Add</button></div>`,
          plan: () => `<h2>How should your income split?</h2><p class="muted">Choose a starting plan — every percentage can be changed later.</p>
            <div class="ob-plans">${Object.entries(L.TEMPLATES).map(([k, t]) => `<button class="ob-plan ${k === ob.tpl ? 'on' : ''}" data-tpl="${k}">
              <div class="row between"><b>${esc(t.name)}</b><span class="tag">${esc(t.tag)}</span></div>
              <small class="muted">${esc(t.desc)}</small>
              <div class="split-bar mt-s">${t.sections.map((x, i) => `<i style="width:${x[2]}%;background:${L.PALETTE[i]}"></i>`).join('')}</div>
              <div class="legend" style="margin-top:6px">${t.sections.map((x, i) => `<span><b style="background:${L.PALETTE[i]}"></b>${esc(x[0])} ${x[2]}%</span>`).join('')}</div></button>`).join('')}</div>`,
          account: () => `<h2>Sync & share <span class="tag">optional</span></h2>
            <p class="muted">A free account lets you use the app on your phone and computer, share budgets, and get more AI requests each day. Your PIN and private chats never leave your device.</p>
            <label class="f">Username<input id="obUser" autocomplete="username" placeholder="e.g. leon"></label>
            <label class="f mt-s">Password<input id="obPass" type="password" autocomplete="new-password" placeholder="8+ characters"></label>
            <button class="btn primary ob-main mt" id="obCreate">Create my account</button>
            <button class="btn ghost ob-main" data-next>Skip for now</button>`,
          done: () => `<div class="ob-logo">${logoHtml}</div><h1>You're all set${ob.name ? ', ' + esc(ob.name.trim()) : ''}!</h1>
            <p class="muted">Start by logging your next paycheck — it will be split into your buckets automatically.</p>
            <button class="btn primary ob-main" data-finish="income">Log my first income</button>
            <button class="btn ghost ob-main" data-finish="dashboard">Explore the app</button>`,
          login: () => `<h2>Welcome back</h2><p class="muted">Log in to bring your synced budgets to this device.</p>
            <label class="f">Username<input id="obLUser" autocomplete="username"></label>
            <label class="f mt-s">Password<input id="obLPass" type="password" autocomplete="current-password"></label>
            <button class="btn primary ob-main mt" id="obLogin">Log in</button>
            <div class="row between mt-s"><a href="#" data-back-new class="small">← Back</a><a href="#" id="obForgot" class="small">Forgot password?</a></div>`
        }[key]();
        const nav = ['you', 'wallets', 'plan'].includes(key) ? `<div class="row between ob-nav"><button class="btn ghost" data-back>Back</button><button class="btn primary" data-next>Continue</button></div>` : '';
        host.innerHTML = `<div class="ob-screen"><div class="ob-card" data-step="${key}">${dots}${body}${nav}</div></div>`;
        bind(key);
      };
      const drawIntro = (dir) => {
        const old = $('.intro', host);
        if (old && dir) {
          // slide the track, then swap in the new art so its animation plays
          $('.intro-track', old).style.setProperty('--i', ob.slide);
          $$('.intro-slide', old).forEach((x, k) => { x.classList.toggle('on', k === ob.slide); x.querySelector('.intro-art').innerHTML = k === ob.slide ? INTRO[k].art() : ''; });
          $$('.intro-dots i', old).forEach((x, k) => x.classList.toggle('on', k === ob.slide));
          const last = ob.slide === INTRO.length - 1;
          const wasLast = !!$('[data-login]', old);
          if (last !== wasLast) { const tmp = document.createElement('div'); tmp.innerHTML = introHtml(ob.slide); $('.intro-bottom', old).replaceWith($('.intro-bottom', tmp)); $('.intro-top', old).replaceWith($('.intro-top', tmp)); }
        } else {
          host.innerHTML = `<div class="ob-screen intro-screen">${introHtml(ob.slide)}</div>`;
          const tr = $('.intro', host); let x0 = null, y0 = null;
          tr.addEventListener('touchstart', (e) => { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; }, { passive: true });
          tr.addEventListener('touchend', (e) => {
            if (x0 == null) return; const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0; x0 = null;
            if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) go2(ob.slide + (dx < 0 ? 1 : -1));
          });
          if (!drawIntro.keys) { drawIntro.keys = true; document.addEventListener('keydown', (e) => { if (!$('.intro', host)) return; if (e.key === 'ArrowRight') go2(ob.slide + 1); if (e.key === 'ArrowLeft') go2(ob.slide - 1); }); }
        }
        bindIntro();
      };
      const go2 = (k) => { k = Math.max(0, Math.min(INTRO.length - 1, k)); if (k === ob.slide) return; ob.slide = k; drawIntro(true); };
      const bindIntro = () => {
        $$('[data-inext]', host).forEach((b) => (b.onclick = () => go2(ob.slide + 1)));
        $$('[data-iskip]', host).forEach((b) => (b.onclick = () => go2(INTRO.length - 1)));
        $$('[data-igo]', host).forEach((b) => (b.onclick = () => go2(+b.dataset.igo)));
        bind('welcome');
      };
      const save = () => {
        if ($('#obName')) ob.name = $('#obName').value;
        if ($('#obCur')) ob.cur = $('#obCur').value;
        if ($('#obLira')) ob.lira = $('#obLira').checked;
        if ($('#obRate')) ob.rate = $('#obRate').value;
      };
      const bind = (key) => {
        $$('[data-next]', host).forEach((b) => (b.onclick = () => { save(); ob.step = Math.min(STEPS.length - 1, ob.step + 1); draw(); }));
        $$('[data-back]', host).forEach((b) => (b.onclick = () => { save(); ob.step = Math.max(0, ob.step - 1); draw(); }));
        $$('[data-finish]', host).forEach((b) => (b.onclick = () => finish({ goto: b.dataset.finish })));
        if ($('[data-login]', host)) $('[data-login]', host).onclick = () => { ob.mode = 'login'; draw(); };
        if ($('[data-back-new]', host)) $('[data-back-new]', host).onclick = (e) => { e.preventDefault(); ob.mode = 'new'; draw(); };
        if ($('#obLira')) $('#obLira').onchange = (e) => { $('#obRateBox').classList.toggle('hidden', !e.target.checked); };
        if ($('#obCur')) $('#obCur').onchange = () => { save(); draw(); };
        $$('[data-w]', host).forEach((b) => (b.onclick = () => { const w = b.dataset.w; ob.wallets = ob.wallets.includes(w) ? ob.wallets.filter((x) => x !== w) : [...ob.wallets, w]; draw(); }));
        if ($('#obAddW')) $('#obAddW').onclick = () => { const v = $('#obNewW').value.trim(); if (v && !ob.wallets.includes(v)) ob.wallets.push(v); draw(); };
        $$('[data-tpl]', host).forEach((b) => (b.onclick = () => { ob.tpl = b.dataset.tpl; draw(); }));
        if ($('#obCreate')) $('#obCreate').onclick = async (e) => {
          e.currentTarget.disabled = true;
          try {
            const r = await call('POST', '/auth/signup', { username: $('#obUser').value.trim(), password: $('#obPass').value });
            root.account = { token: r.token, username: r.user.username, id: r.user.id, hasRecovery: true };
            await api.save(root);
            await finish({ goto: null, keepAfter: true });     // creates the budget from the choices
            const meta = root.meta.local;
            try { const b = await call('POST', '/books', { name: 'My budget', shared: false, data: L.forUpload(state) }); Object.assign(meta, { remoteId: b.id, rev: b.rev }); await api.save(root); } catch (_) {}
            host.innerHTML = '';
            showRecoveryCode(r.recoveryCode, () => { onboardingDone(); });
          } catch (err) { toast(err.message, true); e.currentTarget.disabled = false; }
        };
        if ($('#obLogin')) $('#obLogin').onclick = async (e) => {
          e.currentTarget.disabled = true;
          try {
            const r = await call('POST', '/auth/login', { username: $('#obLUser').value.trim(), password: $('#obLPass').value });
            root.account = { token: r.token, username: r.user.username, id: r.user.id }; await api.save(root);
            await refreshRemoteBooks();
            const mine = (remoteBooks || []).find((b) => !b.shared && b.role === 'owner');
            await finish({ keepBook: true, goto: 'dashboard' });
            if (mine) await linkRemote(mine);
            toast('Welcome back' + (r.user.username ? ', ' + nice(r.user.username) : '') + '!');
          } catch (err) { toast(err.message, true); e.currentTarget.disabled = false; }
        };
        if ($('#obForgot')) $('#obForgot').onclick = (e) => { e.preventDefault(); forgotPasswordDialog($('#obLUser').value.trim(), async () => {
          await refreshRemoteBooks(); const mine = (remoteBooks || []).find((b) => !b.shared && b.role === 'owner');
          await finish({ keepBook: true, goto: 'dashboard' }); if (mine) await linkRemote(mine); }); };
        const first = $('input', host); if (first && key !== 'wallets') setTimeout(() => first.focus(), 60);
      };
      // after creating an account inside onboarding, show the final screen
      const onboardingDone = () => {
        host.innerHTML = `<div class="ob-screen"><div class="ob-card"><div class="ob-logo">${$('.brand .logo').innerHTML}</div><h1>You're all set${ob.name ? ', ' + esc(ob.name.trim()) : ''}!</h1>
          <p class="muted">Your account is ready and your budget is syncing. Log in with the same account on your other devices.</p>
          <button class="btn primary ob-main" data-go2="income">Log my first income</button><button class="btn ghost ob-main" data-go2="dashboard">Explore the app</button></div></div>`;
        $$('[data-go2]', host).forEach((b) => (b.onclick = () => { host.innerHTML = ''; go(b.dataset.go2); syncActive(); }));
      };
      draw();
    });
  }

  // ---------------- Pointer effects: cursor light + ripples ----------------
  let pointerFrame = 0, lastEvt = null;
  document.addEventListener('mousemove', (e) => {
    lastEvt = e;
    if (pointerFrame) return;
    pointerFrame = requestAnimationFrame(() => {
      pointerFrame = 0;
      const el = lastEvt.target.closest && lastEvt.target.closest('.btn, nav button, .tabs button, .card, .plan-sec');
      if (!el) return;
      const r = el.getBoundingClientRect();
      el.style.setProperty('--mx', (lastEvt.clientX - r.left) + 'px');
      el.style.setProperty('--my', (lastEvt.clientY - r.top) + 'px');
      const card = el.closest('.card, .plan-sec');
      if (card && card !== el) { const c = card.getBoundingClientRect(); card.style.setProperty('--mx', (lastEvt.clientX - c.left) + 'px'); card.style.setProperty('--my', (lastEvt.clientY - c.top) + 'px'); }
    });
  }, { passive: true });
  document.addEventListener('pointerdown', (e) => {
    const b = e.target.closest && e.target.closest('.btn, nav button, .tabs button');
    if (!b || b.disabled) return;
    const r = b.getBoundingClientRect(), size = Math.max(r.width, r.height);
    const span = document.createElement('span');
    span.className = 'ripple';
    span.style.cssText = `width:${size}px;height:${size}px;left:${e.clientX - r.left - size / 2}px;top:${e.clientY - r.top - size / 2}px`;
    b.appendChild(span);
    setTimeout(() => span.remove(), 650);
  });

  // ---------------- Boot ----------------
  $$('#nav button').forEach((b) => (b.onclick = () => go(b.dataset.page)));
  const isPhone = () => matchMedia('(max-width: 760px)').matches;
  const closeDrawer = () => document.body.classList.remove('sb-open');
  $('#sbToggle').onclick = () => {
    if (isPhone()) document.body.classList.toggle('sb-open');
    else { document.body.classList.toggle('sb-collapsed'); root.device.sbCollapsed = document.body.classList.contains('sb-collapsed'); api.save(root); }
  };
  $('#sbBackdrop').onclick = closeDrawer;
  $$('#nav button').forEach((b) => { b.title = b.textContent.trim(); b.addEventListener('click', () => { if (isPhone()) closeDrawer(); }); });
  (() => { let x0 = null; const sb = $('.sidebar');
    sb.addEventListener('touchstart', (e) => { x0 = e.touches[0].clientX; }, { passive: true });
    sb.addEventListener('touchend', (e) => { if (x0 != null && x0 - e.changedTouches[0].clientX > 60) closeDrawer(); x0 = null; }); })();
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDrawer(); });
  $('#fab').onclick = openAddSheet;
  $$('[data-mtab]').forEach((b) => (b.onclick = () => (b.dataset.mtab === 'more' ? openMoreSheet() : go(b.dataset.mtab))));
  $('#navAdd').onclick = () => { closeDrawer(); openAddSheet(); };
  (async () => {
    loadRoot(await api.load());
    applyTheme();
    document.body.classList.toggle('sb-collapsed', !!root.device.sbCollapsed);
    if (state.settings.pinHash) await lockScreen();
    if (needsOnboarding()) {
      await discover();                       // so account creation/login works during setup
      render();
      const target = await onboarding();
      if (target) page = target;
    }
    await processRecurring();
    await persist();
    const v = await api.version();
    $('#versionLabel').textContent = 'v' + v;
    render();
    animateEntrance();
    setInterval(async () => { if (await processRecurring()) render(); }, 30 * 60 * 1000);
    $('#bookSwitch').onchange = (e) => { closeDrawer(); switchBook(e.target.value); };
    await discover(); drawSync();
    if (page === 'settings') render();
    syncActive();
    setInterval(() => syncActive(), 60 * 1000);
    window.addEventListener('focus', () => syncActive());
    document.addEventListener('visibilitychange', () => { if (!document.hidden) syncActive(); });
  })();
})();
