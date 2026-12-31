const $ = (id) => document.getElementById(id);
const canvas = $('canvas');
const ctx = canvas.getContext('2d');
const state = {
  version: 0,
  doc: null,
  quests: new Map(),
  lines: new Map(),
  entries: new Map(),
  settings: null,
  format: '3.1.0',
  lineOrder: [],
  selectedLine: null,
  selectedQuest: null,
  hoverQuest: null,
  view: { x: 0, y: 0, zoom: 1 },
  dragging: false,
  dragStart: null,
  pointer: new Map(),
  pinch: null,
  themes: [],
  theme: null,
  themeImages: {},
  themePromises: {},
  glyphCache: new Map(),
  fontImg: null,
  fontWidths: {},
  itemIndex: { icons: {}, cell: 16 },
  atlasImg: null,
  sideOpen: false,
  dirty: false,
  drawPending: false,
};
const COLORS = [
  '#000000','#0000AA','#00AA00','#00AAAA','#AA0000','#AA00AA','#AA5500','#AAAAAA',
  '#555555','#5555FF','#55FF55','#55FFFF','#FF5555','#FF55FF','#FFAA00','#FFFFFF'
];
const FALLBACK_WIDTHS = (() => {
  const s = ' !"#$%&\'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~';
  const w = {};
  for (const c of s) {
    if ('il!.,:;|\'`'.includes(c)) w[c] = 2;
    else if ('ftI[](){}/\\'.includes(c)) w[c] = 4;
    else if ('mwMW@'.includes(c)) w[c] = 6;
    else if (c === ' ') w[c] = 4;
    else w[c] = 5;
  }
  return w;
})();

function toast(msg, ms = 2600) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), ms);
}
function scheduleDraw() {
  if (state.drawPending) return;
  state.drawPending = true;
  requestAnimationFrame(() => {
    state.drawPending = false;
    draw();
  });
}
function idKey(v) {
  const h = v['questIDHigh:4'] ?? v['questLineIDHigh:4'] ?? 0;
  const l = v['questIDLow:4'] ?? v['questLineIDLow:4'] ?? 0;
  return `${h}:${l}`;
}
function lineKey(v) {
  return `${v['questLineIDHigh:4'] ?? 0}:${v['questLineIDLow:4'] ?? 0}`;
}
function getNum(v, k, d = 0) { const x = v ? v[k] : undefined; return typeof x === 'number' ? x : d; }
function parseDoc(doc) {
  const quests = new Map();
  const lines = new Map();
  const entries = new Map();
  const qdb = doc['questDatabase:9'] || {};
  for (const q of Object.values(qdb)) {
    if (!q || typeof q !== 'object') continue;
    quests.set(idKey(q), q);
  }
  const ldb = doc['questLines:9'] || {};
  const list = [];
  for (const l of Object.values(ldb)) {
    if (!l || typeof l !== 'object') continue;
    const lid = lineKey(l);
    const meta = {};
    for (const [k, v] of Object.entries(l)) if (k !== 'quests:9') meta[k] = v;
    const map = new Map();
    for (const e of Object.values(l['quests:9'] || {})) {
      if (!e || typeof e !== 'object') continue;
      map.set(idKey(e), e);
    }
    lines.set(lid, meta);
    entries.set(lid, map);
    list.push([lid, meta]);
  }
  list.sort((a, b) => (getNum(a[1], 'order:3', 9999) - getNum(b[1], 'order:3', 9999)) || a[0].localeCompare(b[0]));
  state.quests = quests;
  state.lines = lines;
  state.entries = entries;
  state.settings = doc['questSettings:10'] || null;
  state.format = doc['format:8'] || '3.1.0';
  state.lineOrder = list.map(x => x[0]);
  state.doc = doc;
  state.dirty = false;
}
function buildDoc() {
  const out = { 'questSettings:10': state.settings || {}, 'format:8': state.format };
  const qdb = {};
  const qKeys = [...state.quests.keys()].sort();
  qKeys.forEach((k, i) => { qdb[`${i}:10`] = state.quests.get(k); });
  out['questDatabase:9'] = qdb;
  const ldb = {};
  state.lineOrder.forEach((lid, i) => {
    const meta = Object.assign({}, state.lines.get(lid) || {});
    meta['order:3'] = i;
    const em = state.entries.get(lid) || new Map();
    const ent = {};
    const eKeys = [...em.keys()].sort();
    eKeys.forEach((qid, j) => { ent[`${j}:10`] = em.get(qid); });
    meta['quests:9'] = ent;
    ldb[`${i}:10`] = meta;
  });
  out['questLines:9'] = ldb;
  return out;
}
function questProp(q, key, d = null) {
  const p = q && q['properties:10'] && q['properties:10']['betterquesting:10'];
  return p && p[key] !== undefined ? p[key] : d;
}
function setQuestProp(q, key, val) {
  if (!q['properties:10']) q['properties:10'] = {};
  if (!q['properties:10']['betterquesting:10']) q['properties:10']['betterquesting:10'] = {};
  q['properties:10']['betterquesting:10'][key] = val;
}
function iconId(q) {
  const ic = questProp(q, 'icon:10');
  return ic && typeof ic === 'object' ? (ic['id:8'] || '') : '';
}
function lineName(lid) {
  const meta = state.lines.get(lid);
  return meta ? (questProp(meta, 'name:8', lid)) : lid;
}
function lineIcon(lid) {
  return questProp(state.lines.get(lid), 'icon:10', null);
}
function isFolder(lid) {
  return !!questProp(state.lines.get(lid), 'isFolder:1', 0);
}
function iconEntry(id, damage = 0) {
  const icons = state.itemIndex && state.itemIndex.icons;
  if (!icons) return icons && icons._placeholder ? icons._placeholder : null;
  if (!id) return icons._placeholder || null;
  const d = Number(damage) || 0;
  return icons[`${id}#${d}`] || icons[`${id}#0`] || icons[id] || icons._placeholder || null;
}
function loadImage(src) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}
function loadThemeAssets() {
  const t = state.theme;
  if (!t) return Promise.resolve();
  const urls = new Set();
  for (const tex of Object.values(t.textures || {})) {
    const atlas = tex.atlas || '';
    const file = atlas.split('/').pop();
    if (file) urls.add('/assets/bq/' + file);
  }
  const jobs = [];
  for (const u of urls) {
    if (state.themeImages[u]) continue;
    if (!state.themePromises[u]) {
      state.themePromises[u] = loadImage(u).then(img => {
        if (img) { state.themeImages[u] = img; scheduleDraw(); }
        return img;
      });
    }
    jobs.push(state.themePromises[u]);
  }
  return Promise.all(jobs);
}
function themeColor(key, fallback) {
  const c = state.theme && state.theme.colors && state.theme.colors[key];
  if (!c) return fallback;
  const raw = c.color || c.color1 || null;
  if (!raw) return fallback;
  return '#' + raw.slice(2);
}
function drawThemeTexture(key, x, y, w, h) {
  const t = state.theme;
  if (!t) return false;
  const tex = t.textures && t.textures[key];
  if (!tex) return false;
  const file = (tex.atlas || '').split('/').pop();
  const img = state.themeImages['/assets/bq/' + file];
  if (!img) return false;
  const b = tex.bounds || [0, 0, 8, 8];
  const p = tex.padding || [0, 0, 0, 0];
  const sx = b[0], sy = b[1], sw = b[2], sh = b[3];
  const pl = p[0], pt = p[1], pr = p[2], pb = p[3];
  if (sw <= 0 || sh <= 0) return false;
  if (w <= 0 || h <= 0) return true;
  const dl = Math.min(pl, w), dr = Math.min(pr, Math.max(0, w - dl));
  const dt = Math.min(pt, h), db = Math.min(pb, Math.max(0, h - dt));
  const srcCw = sw - pl - pr, srcCh = sh - pt - pb;
  const dstCw = w - dl - dr, dstCh = h - dt - db;
  const draw = (sx0, sy0, sw0, sh0, dx0, dy0, dw0, dh0) => {
    if (sw0 <= 0 || sh0 <= 0 || dw0 <= 0 || dh0 <= 0) return;
    ctx.drawImage(img, sx0, sy0, sw0, sh0, dx0, dy0, dw0, dh0);
  };
  draw(sx, sy, pl, pt, x, y, dl, dt);
  draw(sx + sw - pr, sy, pr, pt, x + w - dr, y, dr, dt);
  draw(sx, sy + sh - pb, pl, pb, x, y + h - db, dl, db);
  draw(sx + sw - pr, sy + sh - pb, pr, pb, x + w - dr, y + h - db, dr, db);
  draw(sx + pl, sy, srcCw, pt, x + dl, y, dstCw, dt);
  draw(sx + pl, sy + sh - pb, srcCw, pb, x + dl, y + h - db, dstCw, db);
  draw(sx, sy + pt, pl, srcCh, x, y + dt, dl, dstCh);
  draw(sx + sw - pr, sy + pt, pr, srcCh, x + w - dr, y + dt, dr, dstCh);
  if (tex.sliceMode === 2 && srcCw > 0 && srcCh > 0) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(x + dl, y + dt, dstCw, dstCh);
    ctx.clip();
    for (let ty = y + dt; ty < y + dt + dstCh; ty += srcCh) {
      for (let tx = x + dl; tx < x + dl + dstCw; tx += srcCw) {
        const dw = Math.min(srcCw, x + dl + dstCw - tx);
        const dh = Math.min(srcCh, y + dt + dstCh - ty);
        ctx.drawImage(img, sx + pl, sy + pt, dw, dh, tx, ty, dw, dh);
      }
    }
    ctx.restore();
  } else {
    draw(sx + pl, sy + pt, srcCw, srcCh, x + dl, y + dt, dstCw, dstCh);
  }
  return true;
}
function fontWidth(ch) {
  if (state.fontWidths[ch] !== undefined) return state.fontWidths[ch];
  return FALLBACK_WIDTHS[ch] ?? 5;
}
function drawMinecraftText(text, x, y, color = '#FFFFFF', shadow = false) {
  if (!text) return 0;
  let cx = x;
  let col = color;
  const lines = String(text).split('\n');
  for (let li = 0; li < lines.length; li++) {
    cx = x;
    let i = 0;
    const s = lines[li];
    while (i < s.length) {
      const ch = s[i];
      if (ch === '§' && i + 1 < s.length) {
        const code = s[i + 1].toLowerCase();
        if (/[0-9a-f]/.test(code)) col = COLORS[parseInt(code, 16)];
        else if (code === 'r') col = color;
        i += 2;
        continue;
      }
      if (ch === '&' && i + 1 < s.length && /[0-9a-f]/.test(s[i + 1].toLowerCase())) {
        col = COLORS[parseInt(s[i + 1], 16)];
        i += 2;
        continue;
      }
      const w = fontWidth(ch);
      if (ch !== ' ') {
        if (shadow) drawGlyph(ch, cx + 1, y + 1, '#000000');
        drawGlyph(ch, cx, y, col);
      }
      cx += w;
      i++;
    }
    y += 9;
  }
  return cx - x;
}
function glyphCanvas(ch, color) {
  const key = color + '|' + ch;
  let off = state.glyphCache.get(key);
  if (off) return off;
  const code = ch.charCodeAt(0);
  if (code < 32 || code > 126 || !state.fontImg) return null;
  const gx = (code % 16) * 8;
  const gy = Math.floor(code / 16) * 8;
  off = document.createElement('canvas');
  off.width = 8; off.height = 8;
  const c = off.getContext('2d');
  c.imageSmoothingEnabled = false;
  c.drawImage(state.fontImg, gx, gy, 8, 8, 0, 0, 8, 8);
  c.globalCompositeOperation = 'source-in';
  c.fillStyle = color;
  c.fillRect(0, 0, 8, 8);
  state.glyphCache.set(key, off);
  return off;
}
function drawGlyph(ch, x, y, color) {
  const off = glyphCanvas(ch, color);
  if (!off) {
    ctx.save();
    ctx.fillStyle = color;
    ctx.font = '8px monospace';
    ctx.fillText(ch, x, y + 8);
    ctx.restore();
    return;
  }
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(off, 0, 0, 8, 8, x, y, 8, 8);
}
function computeFontWidths() {
  if (!state.fontImg) return;
  const off = document.createElement('canvas');
  off.width = 128; off.height = 128;
  const c = off.getContext('2d');
  c.drawImage(state.fontImg, 0, 0);
  for (let code = 32; code <= 126; code++) {
    const gx = (code % 16) * 8, gy = Math.floor(code / 16) * 8;
    const data = c.getImageData(gx, gy, 8, 8).data;
    let right = 0;
    for (let yy = 0; yy < 8; yy++) {
      for (let xx = 0; xx < 8; xx++) {
        if (data[(yy * 8 + xx) * 4 + 3] > 0) right = Math.max(right, xx + 1);
      }
    }
    state.fontWidths[String.fromCharCode(code)] = right > 0 ? right + 1 : (code === 32 ? 4 : 3);
  }
  state.fontWidths[' '] = 4;
}
function fitView() {
  const lid = state.selectedLine;
  const em = state.entries.get(lid);
  if (!em || em.size === 0) { state.view = { x: 0, y: 0, zoom: 1 }; return; }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [qid, e] of em) {
    const x = getNum(e, 'x:3'), y = getNum(e, 'y:3');
    const w = getNum(e, 'sizeX:3', 24), h = getNum(e, 'sizeY:3', 24);
    minX = Math.min(minX, x); minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + w); maxY = Math.max(maxY, y + h);
  }
  const pad = 48;
  const rect = canvas.getBoundingClientRect();
  const cw = rect.width, ch = rect.height;
  const sx = cw / Math.max(100, maxX - minX + pad * 2);
  const sy = ch / Math.max(100, maxY - minY + pad * 2);
  const zoom = Math.max(0.35, Math.min(3, Math.min(sx, sy)));
  state.view.zoom = zoom;
  state.view.x = (cw - (maxX - minX) * zoom) / 2 - minX * zoom;
  state.view.y = (ch - (maxY - minY) * zoom) / 2 - minY * zoom;
}
function worldToScreen(x, y) {
  return { x: x * state.view.zoom + state.view.x, y: y * state.view.zoom + state.view.y };
}
function screenToWorld(x, y) {
  return { x: (x - state.view.x) / state.view.zoom, y: (y - state.view.y) / state.view.zoom };
}
function drawPanelBox(x, y, w, h) {
  if (!drawThemeTexture('betterquesting:tooltip_bg', x, y, w, h)) {
    ctx.fillStyle = 'rgba(20,25,32,.92)';
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = '#4b5b6d';
    ctx.strokeRect(x + .5, y + .5, w - 1, h - 1);
  }
}
function drawIcon(icon, x, y, size) {
  let id = '', damage = 0;
  if (typeof icon === 'string') id = icon;
  else if (icon && typeof icon === 'object') {
    id = icon['id:8'] || '';
    damage = icon['Damage:2'] || 0;
  }
  const pos = iconEntry(id, damage);
  if (pos && state.atlasImg) {
    const cell = state.itemIndex.cell || 16;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(state.atlasImg, pos[0], pos[1], cell, cell, x, y, size, size);
    return;
  }
  if (state.atlasImg && state.itemIndex.icons && state.itemIndex.icons._placeholder) {
    const pos2 = state.itemIndex.icons._placeholder;
    const cell = state.itemIndex.cell || 16;
    ctx.drawImage(state.atlasImg, pos2[0], pos2[1], cell, cell, x, y, size, size);
    return;
  }
  ctx.fillStyle = '#3b4654';
  ctx.fillRect(x, y, size, size);
  ctx.strokeStyle = '#6b7c91';
  ctx.strokeRect(x + .5, y + .5, size - 1, size - 1);
}
function draw() {
  const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(rect.width * dpr) || canvas.height !== Math.round(rect.height * dpr)) {
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, rect.width, rect.height);
  if (!drawThemeTexture('betterquesting:panel_main', 0, 0, rect.width, rect.height)) {
    ctx.fillStyle = '#fbf3df';
    ctx.fillRect(0, 0, rect.width, rect.height);
  }
  const em = state.entries.get(state.selectedLine) || new Map();
  const quests = em;
  const positions = new Map();
  for (const [qid, e] of quests) {
    const p = worldToScreen(getNum(e, 'x:3'), getNum(e, 'y:3'));
    positions.set(qid, { x: p.x, y: p.y, w: getNum(e, 'sizeX:3', 24) * state.view.zoom, h: getNum(e, 'sizeY:3', 24) * state.view.zoom });
  }
  for (const [qid] of quests) {
    const q = state.quests.get(qid);
    if (!q) continue;
    const pre = q['preRequisites:9'] || {};
    for (const req of Object.values(pre)) {
      if (!req || typeof req !== 'object') continue;
      const rid = idKey(req);
      if (!positions.has(rid)) continue;
      const a = positions.get(rid), b = positions.get(qid);
      const ax = a.x + a.w / 2, ay = a.y + a.h / 2, bx = b.x + b.w / 2, by = b.y + b.h / 2;
      ctx.strokeStyle = themeColor('betterquesting:quest_line_locked', '#8899aa');
      ctx.fillStyle = ctx.strokeStyle;
      ctx.lineWidth = Math.max(1, state.view.zoom * 1.5);
      ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
      const ang = Math.atan2(by - ay, bx - ax);
      const h = Math.max(5, 7 * state.view.zoom);
      ctx.beginPath();
      ctx.moveTo(bx, by);
      ctx.lineTo(bx - h * Math.cos(ang - 0.4), by - h * Math.sin(ang - 0.4));
      ctx.lineTo(bx - h * Math.cos(ang + 0.4), by - h * Math.sin(ang + 0.4));
      ctx.closePath(); ctx.fill();
    }
  }
  for (const [qid, e] of quests) {
    const p = positions.get(qid);
    if (!p) continue;
    const q = state.quests.get(qid);
    const selected = qid === state.selectedQuest;
    const hover = qid === state.hoverQuest;
    const isMain = q && getNum(q['properties:10']?.['betterquesting:10'] || {}, 'isMain:1', 0) === 1;
    const frameKey = isMain ? 'betterquesting:quest_main_0' : (selected ? 'betterquesting:quest_norm_2' : hover ? 'betterquesting:quest_norm_1' : 'betterquesting:quest_norm_0');
    if (!drawThemeTexture(frameKey, p.x, p.y, p.w, p.h)) {
      ctx.fillStyle = selected ? '#3d6f8f' : '#25303c';
      ctx.fillRect(p.x, p.y, p.w, p.h);
      ctx.strokeStyle = selected ? '#8fd3ff' : '#5e7188';
      ctx.strokeRect(p.x + .5, p.y + .5, p.w - 1, p.h - 1);
    }
    const pad = Math.max(2, 4 * state.view.zoom);
    const isz = Math.max(4, Math.min(p.w, p.h) - pad * 2);
    drawIcon(questProp(q, 'icon:10'), p.x + (p.w - isz) / 2, p.y + (p.h - isz) / 2, isz);
  }
  if (state.hoverQuest) {
    const q = state.quests.get(state.hoverQuest);
    const e = em.get(state.hoverQuest);
    if (q && e) {
      const p = positions.get(state.hoverQuest);
      const name = questProp(q, 'name:8', 'Quest');
      const desc = String(questProp(q, 'desc:8', '')).replace(/§./g, '').replace(/\[[^\]]*\]/g, '').slice(0, 160);
      const tw = 240, th = desc ? 58 : 28;
      let tx = Math.min(rect.width - tw - 8, Math.max(8, p.x + p.w + 6));
      let ty = Math.min(rect.height - th - 8, Math.max(8, p.y));
      drawPanelBox(tx, ty, tw, th);
      drawMinecraftText(name, tx + 8, ty + 6, themeColor('betterquesting:text_header', '#FFFFFF'));
      if (desc) drawMinecraftText(desc, tx + 8, ty + 18, themeColor('betterquesting:text_main', '#DDDDDD'));
    }
  }
  $('status').textContent = `${state.selectedLine ? lineName(state.selectedLine) : 'No line'} · ${quests.size} quests · zoom ${state.view.zoom.toFixed(2)}`;
}
function hitQuest(mx, my) {
  const em = state.entries.get(state.selectedLine) || new Map();
  let hit = null;
  for (const [qid, e] of em) {
    const p = worldToScreen(getNum(e, 'x:3'), getNum(e, 'y:3'));
    const w = getNum(e, 'sizeX:3', 24) * state.view.zoom, h = getNum(e, 'sizeY:3', 24) * state.view.zoom;
    if (mx >= p.x && mx <= p.x + w && my >= p.y && my <= p.y + h) hit = qid;
  }
  return hit;
}
function renderLineList() {
  const list = $('lineList');
  list.innerHTML = '';
  for (const lid of state.lineOrder) {
    const meta = state.lines.get(lid);
    if (isFolder(lid)) {
      const row = document.createElement('div');
      row.className = 'line-row folder';
      row.textContent = '- ' + lineName(lid);
      list.appendChild(row);
      continue;
    }
    const row = document.createElement('div');
    row.className = 'line-row' + (lid === state.selectedLine ? ' active' : '');
    const ic = lineIcon(lid);
    const iconEl = document.createElement('div');
    iconEl.className = 'line-icon';
    const pos = iconEntry(ic && typeof ic === 'object' ? (ic['id:8'] || '') : (typeof ic === 'string' ? ic : ''), ic && typeof ic === 'object' ? (ic['Damage:2'] || 0) : 0);
    if (pos) {
      const cell = state.itemIndex.cell || 16;
      const scale = 20 / cell;
      iconEl.style.backgroundImage = "url('/assets/items/atlas.png')";
      iconEl.style.backgroundSize = `${(state.itemIndex.width || 256) * scale}px ${(state.itemIndex.height || 224) * scale}px`;
      iconEl.style.backgroundPosition = `-${pos[0] * scale}px -${pos[1] * scale}px`;
    }
    row.appendChild(iconEl);
    const label = document.createElement('span');
    label.textContent = lineName(lid);
    row.appendChild(label);
    row.onclick = () => {
      state.selectedLine = lid;
      state.selectedQuest = null;
      $('editor').classList.add('hidden');
      state.sideOpen = false;
      $('linesPanel').classList.remove('open');
      fitView();
      renderLineList();
      draw();
    };
    list.appendChild(row);
  }
}
function selectQuest(qid) {
  state.selectedQuest = qid;
  const q = state.quests.get(qid);
  const e = (state.entries.get(state.selectedLine) || new Map()).get(qid);
  if (!q || !e) return;
  $('editor').classList.remove('hidden');
  $('editorTitle').textContent = questProp(q, 'name:8', 'Quest');
  $('fName').value = questProp(q, 'name:8', '');
  $('fDesc').value = questProp(q, 'desc:8', '');
  const ic = questProp(q, 'icon:10') || {};
  $('fIcon').value = ic['id:8'] || '';
  $('fX').value = getNum(e, 'x:3');
  $('fY').value = getNum(e, 'y:3');
  $('fW').value = getNum(e, 'sizeX:3', 24);
  $('fH').value = getNum(e, 'sizeY:3', 24);
  $('fVis').value = questProp(q, 'visibility:8', 'NORMAL');
  $('fRaw').value = JSON.stringify(q, null, 2);
  draw();
}
function applyEntity() {
  const qid = state.selectedQuest;
  if (!qid) return;
  let q;
  try { q = JSON.parse($('fRaw').value); } catch (e) { toast('Invalid quest JSON'); return; }
  setQuestProp(q, 'name:8', $('fName').value);
  setQuestProp(q, 'desc:8', $('fDesc').value);
  setQuestProp(q, 'visibility:8', $('fVis').value);
  const iconIdVal = $('fIcon').value.trim();
  let icon = questProp(q, 'icon:10');
  if (!icon || typeof icon !== 'object') icon = { 'Count:3': 1, 'Damage:2': 0, 'OreDict:8': '', 'id:8': iconIdVal };
  icon['id:8'] = iconIdVal;
  setQuestProp(q, 'icon:10', icon);
  state.quests.set(qid, q);
  const e = (state.entries.get(state.selectedLine) || new Map()).get(qid) || {};
  e['x:3'] = Number($('fX').value) || 0;
  e['y:3'] = Number($('fY').value) || 0;
  e['sizeX:3'] = Math.max(12, Number($('fW').value) || 24);
  e['sizeY:3'] = Math.max(12, Number($('fH').value) || 24);
  state.entries.get(state.selectedLine).set(qid, e);
  state.dirty = true;
  draw();
}
async function api(path, opts = {}) {
  const res = await fetch(path, Object.assign({ headers: { 'Content-Type': 'application/json', 'X-IQ-CSRF': '1' } }, opts));
  let data = null;
  try { data = await res.json(); } catch (e) {}
  if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
  return data;
}
async function loadWorking() {
  const data = await api('/api/v1/quests/working');
  state.version = data.version;
  parseDoc(data.doc);
  if (!state.selectedLine || !state.lines.has(state.selectedLine)) {
    state.selectedLine = state.lineOrder.find(l => !isFolder(l)) || state.lineOrder[0];
  }
  $('meta').textContent = `working v${state.version} · ${state.quests.size} quests · ${[...state.lines.keys()].filter(l => !isFolder(l)).length} lines`;
  renderLineList();
  fitView();
  draw();
}
async function saveWorking(publish) {
  if (!state.selectedLine) return;
  applyEntity();
  const doc = buildDoc();
  try {
    const data = await api('/api/v1/quests/edit', {
      method: 'POST',
      body: JSON.stringify({ base_version: state.version, message: publish ? 'dashboard publish' : 'dashboard edit', doc, publish: publish, channel: 'stable' })
    });
    state.version = data.version;
    state.dirty = false;
    $('meta').textContent = `working v${state.version} · ${state.quests.size} quests`;
    toast(publish ? `Published stable release ${data.release_id || ''}` : `Saved version ${state.version}`);
    draw();
  } catch (e) {
    if (String(e.message).includes('stale version')) {
      toast('Changed elsewhere; reloading latest');
      await loadWorking();
    } else {
      toast('Save failed: ' + e.message);
    }
  }
}
async function initTheme(themes) {
  state.themes = Array.isArray(themes) ? themes : [];
  const sel = $('themeSelect');
  sel.innerHTML = '';
  for (const t of state.themes) {
    const o = document.createElement('option');
    o.value = t.themeID; o.textContent = t.themeName;
    sel.appendChild(o);
  }
  const preferred = state.themes.find(t => t.themeID === 'betterquesting:light') || state.themes[0];
  if (preferred) { sel.value = preferred.themeID; state.theme = preferred; await loadThemeAssets(); }
  sel.onchange = async () => {
    state.theme = state.themes.find(t => t.themeID === sel.value);
    await loadThemeAssets();
    draw();
  };
}
async function init() {
  const [fontImg, itemIndex, atlasImg, themes, me] = await Promise.all([
    loadImage('/assets/mc/ascii.png'),
    api('/assets/items/index.json').catch(() => ({ icons: {}, cell: 16, width: 16, height: 16 })),
    loadImage('/assets/items/atlas.png'),
    api('/assets/bq/bq_themes.json').catch(() => []),
    api('/api/auth/me').catch(() => null),
  ]);
  state.fontImg = fontImg;
  state.itemIndex = itemIndex || { icons: {}, cell: 16, width: 16, height: 16 };
  state.atlasImg = atlasImg;
  computeFontWidths();
  await initTheme(themes);
  try {
    if (!me || me.role !== 'admin') throw new Error('not admin');
    $('app').classList.remove('hidden');
    await loadWorking();
  } catch (e) {
    $('login').classList.remove('hidden');
  }
}
$('loginForm').onsubmit = async (ev) => {
  ev.preventDefault();
  try {
    await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ password: $('password').value }) });
    $('login').classList.add('hidden');
    $('app').classList.remove('hidden');
    await loadWorking();
  } catch (e) {
    $('loginError').textContent = e.message;
  }
};
$('logoutBtn').onclick = async () => { await api('/api/auth/logout', { method: 'POST' }); location.reload(); };
$('menuBtn').onclick = () => { $('linesPanel').classList.toggle('open'); };
$('fitBtn').onclick = () => { fitView(); draw(); };
$('pullBtn').onclick = async () => { if (state.dirty && !confirm('Discard unsaved changes?')) return; await loadWorking(); };
$('saveBtn').onclick = () => saveWorking(false);
$('publishBtn').onclick = () => saveWorking(true);
$('closeEditor').onclick = () => { $('editor').classList.add('hidden'); state.selectedQuest = null; draw(); };
$('applyEntity').onclick = () => { applyEntity(); toast('Applied locally; press Save to commit'); };

canvas.addEventListener('wheel', (ev) => {
  ev.preventDefault();
  const rect = canvas.getBoundingClientRect();
  const mx = ev.clientX - rect.left, my = ev.clientY - rect.top;
  const before = screenToWorld(mx, my);
  const factor = Math.exp(-ev.deltaY * 0.0015);
  state.view.zoom = Math.max(0.15, Math.min(6, state.view.zoom * factor));
  const after = screenToWorld(mx, my);
  state.view.x += (after.x - before.x) * state.view.zoom;
  state.view.y += (after.y - before.y) * state.view.zoom;
  scheduleDraw();
}, { passive: false });
canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('pointerdown', (ev) => {
  canvas.setPointerCapture(ev.pointerId);
  const rect = canvas.getBoundingClientRect();
  const mx = ev.clientX - rect.left, my = ev.clientY - rect.top;
  state.pointer.set(ev.pointerId, { x: mx, y: my });
  if (state.pointer.size === 2) {
    const pts = [...state.pointer.values()];
    state.pinch = { dist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y), zoom: state.view.zoom };
    state.dragging = false;
    return;
  }
  const hit = hitQuest(mx, my);
  if (hit && ev.button === 0) {
    selectQuest(hit);
  }
  state.dragging = true;
  state.dragStart = { x: mx, y: my, vx: state.view.x, vy: state.view.y, moved: false };
});
canvas.addEventListener('pointermove', (ev) => {
  const rect = canvas.getBoundingClientRect();
  const mx = ev.clientX - rect.left, my = ev.clientY - rect.top;
  if (state.pointer.has(ev.pointerId)) state.pointer.set(ev.pointerId, { x: mx, y: my });
  if (state.pointer.size === 2 && state.pinch) {
    const pts = [...state.pointer.values()];
    const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    const cx = (pts[0].x + pts[1].x) / 2, cy = (pts[0].y + pts[1].y) / 2;
    const before = screenToWorld(cx, cy);
    state.view.zoom = Math.max(0.15, Math.min(6, state.pinch.zoom * dist / Math.max(1, state.pinch.dist)));
    const after = screenToWorld(cx, cy);
    state.view.x += (after.x - before.x) * state.view.zoom;
    state.view.y += (after.y - before.y) * state.view.zoom;
    scheduleDraw();
    return;
  }
  if (state.dragging && state.dragStart) {
    const dx = mx - state.dragStart.x, dy = my - state.dragStart.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) state.dragStart.moved = true;
    state.view.x = state.dragStart.vx + dx;
    state.view.y = state.dragStart.vy + dy;
    scheduleDraw();
    return;
  }
  const hit = hitQuest(mx, my);
  if (hit !== state.hoverQuest) { state.hoverQuest = hit; scheduleDraw(); }
});
function endPointer(ev) {
  state.pointer.delete(ev.pointerId);
  if (state.pointer.size < 2) state.pinch = null;
  if (state.pointer.size === 0) { state.dragging = false; state.dragStart = null; }
}
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);
window.addEventListener('resize', () => { draw(); });
init();
