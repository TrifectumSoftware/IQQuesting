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
  tilePatterns: new Map(),
  fontImg: null,
  fontWidths: {},
  itemIndex: { icons: {}, cell: 64 },
  atlasImg: null,
  sideOpen: false,
  dirty: false,
  drawPending: false,
  editorTasks: {},
  rawSnapshot: '',
  lastTextField: null,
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
    const pkey = `${file}:${sx + pl}:${sy + pt}:${srcCw}:${srcCh}`;
    let pattern = state.tilePatterns.get(pkey);
    if (!pattern) {
      const tile = document.createElement('canvas');
      tile.width = srcCw; tile.height = srcCh;
      tile.getContext('2d').drawImage(img, sx + pl, sy + pt, srcCw, srcCh, 0, 0, srcCw, srcCh);
      pattern = ctx.createPattern(tile, 'repeat');
      state.tilePatterns.set(pkey, pattern);
    }
    if (pattern) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(x + dl, y + dt, dstCw, dstCh);
      ctx.clip();
      ctx.translate(x + dl, y + dt);
      ctx.fillStyle = pattern;
      ctx.fillRect(0, 0, dstCw, dstCh);
      ctx.restore();
    } else {
      draw(sx + pl, sy + pt, srcCw, srcCh, x + dl, y + dt, dstCw, dstCh);
    }
  } else {
    draw(sx + pl, sy + pt, srcCw, srcCh, x + dl, y + dt, dstCw, dstCh);
  }
  return true;
}
function fontWidth(ch) {
  if (state.fontWidths[ch] !== undefined) return state.fontWidths[ch];
  return FALLBACK_WIDTHS[ch] ?? 5;
}
function parseTextCode(text, i) {
  if (text[i] !== '&' && text[i] !== '§') return null;
  if (text.startsWith('&g&#', i) && /^&g&#[0-9a-fA-F]{6}&#[0-9a-fA-F]{6}/.test(text.slice(i))) {
    return { len: 18, type: 'gradient', start: '#' + text.slice(i + 4, i + 10), end: '#' + text.slice(i + 12, i + 18) };
  }
  if (text[i + 1] === '#' && /^[0-9a-fA-F]{6}/.test(text.slice(i + 2))) {
    return { len: 8, type: 'color', color: '#' + text.slice(i + 2, i + 8) };
  }
  if (i + 1 >= text.length) return null;
  const c = text[i + 1].toLowerCase();
  if (/[0-9a-f]/.test(c)) return { len: 2, type: 'color', color: COLORS[parseInt(c, 16)] };
  if (c === 'r') return { len: 2, type: 'reset' };
  if (c === 'q') return { len: 2, type: 'rainbow' };
  if (c === 'g') return { len: 2, type: 'noop' };
  if (c === 'z' || c === 'v') return { len: 2, type: 'noop' };
  if (/[k-o]/.test(c)) return { len: 2, type: 'noop' };
  return null;
}
function mixHex(a, b, t) {
  const pa = parseInt(a.slice(1), 16), pb = parseInt(b.slice(1), 16);
  const ar = (pa >> 16) & 255, ag = (pa >> 8) & 255, ab = pa & 255;
  const br = (pb >> 16) & 255, bg = (pb >> 8) & 255, bb = pb & 255;
  const r = Math.round(ar + (br - ar) * t), g = Math.round(ag + (bg - ag) * t), bl = Math.round(ab + (bb - ab) * t);
  return '#' + ((1 << 24) | (r << 16) | (g << 8) | bl).toString(16).slice(1);
}
const RAINBOW = ['#FF5555', '#FFAA00', '#FFFF55', '#55FF55', '#55FFFF', '#5555FF', '#FF55FF'];
function drawMinecraftText(text, x, y, color = '#FFFFFF', shadow = false) {
  if (!text) return 0;
  let maxX = x;
  let col = color, rainbow = false, gradient = null, gradPos = 0;
  const lines = String(text).split('\n');
  for (let li = 0; li < lines.length; li++) {
    let cx = x;
    const s = lines[li];
    let i = 0;
    while (i < s.length) {
      const tc = parseTextCode(s, i);
      if (tc) {
        if (tc.type === 'color') { col = tc.color; rainbow = false; gradient = null; }
        else if (tc.type === 'reset') { col = color; rainbow = false; gradient = null; }
        else if (tc.type === 'rainbow') { rainbow = true; gradient = null; }
        else if (tc.type === 'gradient') { rainbow = false; gradient = tc; gradPos = 0; }
        i += tc.len;
        continue;
      }
      const ch = s[i];
      let drawCol = col;
      if (gradient) { drawCol = mixHex(gradient.start, gradient.end, Math.min(1, gradPos / 28)); gradPos++; }
      else if (rainbow) { drawCol = RAINBOW[Math.floor((cx - x) / 4) % RAINBOW.length]; }
      const w = fontWidth(ch);
      if (ch !== ' ') {
        if (shadow) drawGlyph(ch, cx + 1, y + 1, '#000000');
        drawGlyph(ch, cx, y, drawCol);
      }
      cx += w;
      i++;
    }
    if (cx > maxX) maxX = cx;
    y += 9;
  }
  return maxX - x;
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
function cleanMinecraftText(text) {
  return String(text == null ? '' : text)
    .replace(/\[\/?[a-zA-Z0-9_-]+\]/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
}
function measureMinecraftText(text) {
  let w = 0;
  for (let i = 0; i < text.length;) {
    const tc = parseTextCode(text, i);
    if (tc) { i += tc.len; continue; }
    w += fontWidth(text[i]);
    i++;
  }
  return w;
}
function wrapMinecraftText(text, maxWidth) {
  const out = [];
  const paras = String(text == null ? '' : text).split('\n');
  for (const para of paras) {
    if (!para) { out.push(''); continue; }
    let line = '', lineW = 0, lastSpace = -1;
    let i = 0;
    while (i < para.length) {
      const ch = para[i];
      const tc = parseTextCode(para, i);
      if (tc) {
        line += para.slice(i, i + tc.len);
        i += tc.len;
        continue;
      }
      const cw = fontWidth(ch);
      if (lineW + cw > maxWidth && line.length > 0) {
        const breakAt = lastSpace >= 0 ? lastSpace : line.length;
        let head = line.slice(0, breakAt);
        let tail = line.slice(breakAt);
        if (lastSpace >= 0) tail = tail.replace(/^ +/, '');
        let active = '';
        for (let k = 0; k < head.length;) {
          const hc = parseTextCode(head, k);
          if (hc) {
            if (hc.type === 'color' && hc.len === 2) active = head.slice(k, k + 2);
            else if (hc.type === 'reset') active = '';
            else if (hc.type === 'gradient' || hc.type === 'rainbow') active = head.slice(k, k + hc.len);
            k += hc.len;
          } else k++;
        }
        out.push(head);
        line = active + tail;
        lineW = measureMinecraftText(line);
        lastSpace = line.lastIndexOf(' ');
        if (lastSpace >= 0) continue;
      }
      if (ch === ' ') lastSpace = line.length;
      line += ch;
      lineW += cw;
      i++;
    }
    out.push(line);
  }
  return out;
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
    const cell = state.itemIndex.cell || 64;
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(state.atlasImg, pos[0], pos[1], cell, cell, x, y, size, size);
    ctx.restore();
    return;
  }
  if (state.atlasImg && state.itemIndex.icons && state.itemIndex.icons._placeholder) {
    const pos2 = state.itemIndex.icons._placeholder;
    const cell = state.itemIndex.cell || 64;
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(state.atlasImg, pos2[0], pos2[1], cell, cell, x, y, size, size);
    ctx.restore();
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
      const name = cleanMinecraftText(questProp(q, 'name:8', 'Quest'));
      const descRaw = cleanMinecraftText(questProp(q, 'desc:8', ''));
      const maxTextW = Math.min(260, Math.max(120, rect.width - 32));
      const titleLines = wrapMinecraftText(name, maxTextW);
      const descLinesAll = descRaw ? wrapMinecraftText(descRaw, maxTextW) : [];
      const lineH = 10, pad = 8;
      const gap = descLinesAll.length ? 2 : 0;
      const maxLines = Math.max(1, Math.floor((Math.max(40, rect.height - 24) - pad * 2 - gap - 3) / lineH));
      let allLines = titleLines.concat(descLinesAll);
      if (allLines.length > maxLines) allLines = allLines.slice(0, maxLines);
      let textW = 0;
      for (const l of allLines) textW = Math.max(textW, measureMinecraftText(l));
      const tw = Math.max(80, Math.min(maxTextW + pad * 2 + 2, textW + pad * 2 + 2));
      const th = pad * 2 + allLines.length * lineH + gap;
      const tx = Math.max(6, Math.min(rect.width - tw - 6, p.x + p.w + 8));
      const ty = Math.max(6, Math.min(rect.height - th - 6, p.y));
      ctx.save();
      ctx.fillStyle = 'rgba(16,0,16,0.94)';
      ctx.fillRect(tx, ty, tw, th);
      ctx.strokeStyle = '#50000000';
      ctx.lineWidth = 1;
      ctx.strokeRect(tx + 0.5, ty + 0.5, tw - 1, th - 1);
      ctx.strokeStyle = '#505000FF';
      ctx.strokeRect(tx + 1.5, ty + 1.5, tw - 3, th - 3);
      let tyText = ty + pad;
      for (let li = 0; li < allLines.length; li++) {
        if (allLines[li]) drawMinecraftText(allLines[li], tx + pad, tyText, '#FFFFFF', true);
        tyText += lineH;
        if (descLinesAll.length && li + 1 === titleLines.length) tyText += 2;
      }
      ctx.restore();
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
      const cell = state.itemIndex.cell || 64;
      const scale = 20 / cell;
      iconEl.style.backgroundImage = "url('/assets/items/atlas.webp')";
      iconEl.style.backgroundSize = `${(state.itemIndex.width || 1024) * scale}px ${(state.itemIndex.height || 896) * scale}px`;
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
const MC_COLORS = [
  { code: '0', name: 'Black', css: '#000000' }, { code: '1', name: 'Dark Blue', css: '#0000AA' },
  { code: '2', name: 'Dark Green', css: '#00AA00' }, { code: '3', name: 'Dark Aqua', css: '#00AAAA' },
  { code: '4', name: 'Dark Red', css: '#AA0000' }, { code: '5', name: 'Dark Purple', css: '#AA00AA' },
  { code: '6', name: 'Gold', css: '#AA5500' }, { code: '7', name: 'Gray', css: '#AAAAAA' },
  { code: '8', name: 'Dark Gray', css: '#555555' }, { code: '9', name: 'Blue', css: '#5555FF' },
  { code: 'a', name: 'Green', css: '#55FF55' }, { code: 'b', name: 'Aqua', css: '#55FFFF' },
  { code: 'c', name: 'Red', css: '#FF5555' }, { code: 'd', name: 'Light Purple', css: '#FF55FF' },
  { code: 'e', name: 'Yellow', css: '#FFAA00' }, { code: 'f', name: 'White', css: '#FFFFFF' }
];
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
function cloneJson(v) { return JSON.parse(JSON.stringify(v == null ? {} : v)); }
function buildPalette() {
  const pal = $('colorPalette');
  if (!pal) return;
  pal.innerHTML = '';
  for (const c of MC_COLORS) {
    const b = el('button', 'swatch');
    b.type = 'button';
    b.title = c.name + ' (§' + c.code + ')';
    b.style.background = c.css;
    b.onmousedown = (ev) => ev.preventDefault();
    b.onclick = () => insertColor(c.code);
    pal.appendChild(b);
  }
  const reset = el('button', 'swatch reset', 'R');
  reset.type = 'button';
  reset.title = 'Reset color (§r)';
  reset.onmousedown = (ev) => ev.preventDefault();
  reset.onclick = () => insertColor('r');
  pal.appendChild(reset);
}
function insertColor(code) {
  const target = state.lastTextField || $('fDesc');
  if (!target) return;
  const start = target.selectionStart ?? target.value.length;
  const end = target.selectionEnd ?? start;
  const text = '§' + code;
  target.value = target.value.slice(0, start) + text + target.value.slice(end);
  const pos = start + text.length;
  target.focus();
  target.setSelectionRange(pos, pos);
  target.dispatchEvent(new Event('input', { bubbles: true }));
}
function sortedTaskEntries(tasks) {
  return Object.entries(tasks || {})
    .filter(([k, v]) => v && typeof v === 'object')
    .sort((a, b) => (getNum(a[1], 'index:3', 0) - getNum(b[1], 'index:3', 0)) || a[0].localeCompare(b[0], undefined, { numeric: true }));
}
function normalizedTasks(tasks) {
  const out = {};
  sortedTaskEntries(tasks).forEach(([, t], i) => {
    const copy = cloneJson(t);
    copy['index:3'] = i;
    const items = copy['requiredItems:9'];
    if (items && typeof items === 'object') {
      const sorted = Object.entries(items)
        .filter(([k, v]) => v && typeof v === 'object')
        .sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }));
      const io = {};
      sorted.forEach(([, item], j) => { io[`${j}:10`] = item; });
      copy['requiredItems:9'] = io;
    }
    out[`${i}:10`] = copy;
  });
  return out;
}
function textInput(val, onInput, placeholder = '') {
  const i = document.createElement('input');
  i.type = 'text';
  i.value = val == null ? '' : val;
  i.placeholder = placeholder;
  i.addEventListener('input', () => onInput(i.value));
  return i;
}
function numInput(val, onInput) {
  const i = document.createElement('input');
  i.type = 'number';
  i.value = Number(val) || 0;
  i.addEventListener('input', () => onInput(Number(i.value) || 0));
  return i;
}
function checkBox(label, checked, onChange) {
  const lab = el('label', 'chk');
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.checked = !!checked;
  cb.addEventListener('change', () => onChange(cb.checked ? 1 : 0));
  lab.appendChild(cb);
  lab.appendChild(document.createTextNode(label));
  return lab;
}
function renderTaskEditor() {
  const list = $('taskList');
  if (!list) return;
  list.innerHTML = '';
  const tasks = state.editorTasks || {};
  const entries = sortedTaskEntries(tasks);
  if (!entries.length) list.appendChild(el('div', 'hint', 'No tasks yet.'));
  for (const [key, task] of entries) {
    const card = el('div', 'task-card');
    const head = el('div', 'task-head');
    head.appendChild(el('span', 'task-type', task['taskID:8'] || 'task'));
    const rm = el('button', 'tiny-btn', 'Remove');
    rm.type = 'button';
    rm.onclick = () => { delete tasks[key]; renderTaskEditor(); state.dirty = true; };
    head.appendChild(rm);
    card.appendChild(head);
    const itemsBox = task['requiredItems:9'];
    if (itemsBox && typeof itemsBox === 'object') {
      const itemsWrap = el('div', 'task-items');
      const items = Object.entries(itemsBox)
        .filter(([k, v]) => v && typeof v === 'object')
        .sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }));
      for (const [ik, item] of items) {
        const row = el('div', 'item-row');
        const rowHead = el('div', 'item-row-head');
        rowHead.appendChild(el('span', 'mini-label', 'Required item'));
        const rmItem = el('button', 'tiny-btn', '×');
        rmItem.type = 'button';
        rmItem.onclick = () => { delete itemsBox[ik]; renderTaskEditor(); state.dirty = true; };
        rowHead.appendChild(rmItem);
        row.appendChild(rowHead);
        const grid = el('div', 'task-grid');
        const addField = (label, node) => {
          const f = el('label', 'mini-field');
          f.appendChild(el('span', '', label));
          f.appendChild(node);
          grid.appendChild(f);
        };
        addField('Item ID', textInput(item['id:8'] || '', v => { item['id:8'] = v; state.dirty = true; }, 'minecraft:stone'));
        addField('Meta', numInput(item['Damage:2'] || 0, v => { item['Damage:2'] = v | 0; state.dirty = true; }));
        addField('Count', numInput(item['Count:3'] || 1, v => { item['Count:3'] = v | 0; state.dirty = true; }));
        addField('OreDict', textInput(item['OreDict:8'] || '', v => { item['OreDict:8'] = v; state.dirty = true; }, ''));
        row.appendChild(grid);
        itemsWrap.appendChild(row);
      }
      const addItem = el('button', 'tiny-btn', '+ Item');
      addItem.type = 'button';
      addItem.onclick = () => {
        let i = 0;
        while (itemsBox[`${i}:10`]) i++;
        itemsBox[`${i}:10`] = { 'Count:3': 1, 'Damage:2': 0, 'OreDict:8': '', 'id:8': 'minecraft:stone' };
        renderTaskEditor();
        state.dirty = true;
      };
      itemsWrap.appendChild(addItem);
      card.appendChild(itemsWrap);
      const flags = el('div', 'task-flags');
      const flagNames = [
        ['consume:1', 'consume'], ['autoConsume:1', 'auto consume'], ['ignoreNBT:1', 'ignore NBT'],
        ['partialMatch:1', 'partial match'], ['groupDetect:1', 'group detect'], ['requireOnlyOneItem:1', 'only one item'],
        ['autoGenerated:1', 'auto generated']
      ];
      for (const [fk, label] of flagNames) {
        if (!(fk in task) && (fk === 'ignoreNBT:1' || fk === 'partialMatch:1')) task[fk] = 1;
        flags.appendChild(checkBox(label, !!task[fk], v => { task[fk] = v; state.dirty = true; }));
      }
      card.appendChild(flags);
    }
    list.appendChild(card);
  }
}
function addTask() {
  const taskType = ($('newTaskType') && $('newTaskType').value) || 'bq_standard:retrieval';
  const tasks = state.editorTasks || (state.editorTasks = {});
  let key = 0;
  while (tasks[`${key}:10`]) key++;
  let maxIdx = -1;
  for (const t of Object.values(tasks)) maxIdx = Math.max(maxIdx, getNum(t, 'index:3', 0));
  const task = { 'index:3': maxIdx + 1, 'taskID:8': taskType };
  if (taskType === 'bq_standard:retrieval' || taskType === 'bq_standard:optional_retrieval') {
    Object.assign(task, {
      'autoConsume:1': 0, 'autoGenerated:1': 0, 'consume:1': 0, 'groupDetect:1': 0,
      'ignoreNBT:1': 1, 'partialMatch:1': 1, 'requireOnlyOneItem:1': 0,
      'requiredItems:9': { '0:10': { 'Count:3': 1, 'Damage:2': 0, 'OreDict:8': '', 'id:8': 'minecraft:stone' } }
    });
  }
  tasks[`${key}:10`] = task;
  renderTaskEditor();
  state.dirty = true;
}
function setupEditor() {
  buildPalette();
  const nameEl = $('fName'), descEl = $('fDesc');
  if (nameEl) nameEl.addEventListener('focus', () => { state.lastTextField = nameEl; });
  if (descEl) descEl.addEventListener('focus', () => { state.lastTextField = descEl; });
  if ($('addTaskBtn')) $('addTaskBtn').onclick = addTask;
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
  state.rawSnapshot = $('fRaw').value;
  state.editorTasks = cloneJson(q['tasks:9'] || {});
  renderTaskEditor();
  draw();
}
function applyEntity() {
  const qid = state.selectedQuest;
  if (!qid) return;
  const rawNow = $('fRaw').value;
  let q;
  try { q = JSON.parse(rawNow); } catch (e) { toast('Invalid quest JSON'); return; }
  if (rawNow === state.rawSnapshot) {
    q['tasks:9'] = normalizedTasks(state.editorTasks || {});
  } else if (!q['tasks:9'] || typeof q['tasks:9'] !== 'object') {
    q['tasks:9'] = {};
  }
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
  const cleanRaw = JSON.stringify(q, null, 2);
  $('fRaw').value = cleanRaw;
  state.rawSnapshot = cleanRaw;
  state.editorTasks = cloneJson(q['tasks:9'] || {});
  renderTaskEditor();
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
    api('/assets/items/index.json').catch(() => ({ icons: {}, cell: 64, width: 64, height: 64 })),
    loadImage('/assets/items/atlas.webp'),
    api('/assets/bq/bq_themes.json').catch(() => []),
    api('/api/auth/me').catch(() => null),
  ]);
  state.fontImg = fontImg;
  state.itemIndex = itemIndex || { icons: {}, cell: 64, width: 64, height: 64 };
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
setupEditor();
init();
