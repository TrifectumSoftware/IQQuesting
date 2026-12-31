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
  editorRewards: {},
  editorPreReqs: {},
  rawSnapshot: '',
  lastTextField: null,
  questIconObj: null,
  lineIconObj: null,
  activeTab: 'general',
  tool: 'select',
  snap: 4,
  showGrid: true,
  linkSource: null,
  drag: null,
  multiSelect: new Set(),
  hoverScreen: null,
  undoStack: [],
  redoStack: [],
  pickerEntries: [],
  pickerCallback: null,
  itemCatalog: null,
  activeRich: null,
  colorLexicon: null,
  baseImg: null,
  basePromise: null,
};
const BIG_OPEN = '\uE000BIG:', BIG_CLOSE = '\uE001';
function parseLosslessJson(text) {
  let out = '', inStr = false, esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; out += ch; continue; }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      const m = text.slice(i).match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/);
      if (m) {
        const tok = m[0];
        if (!/[.eE]/.test(tok)) {
          try {
            const bi = BigInt(tok);
            if (bi > 9007199254740991n || bi < -9007199254740991n) {
              out += JSON.stringify(BIG_OPEN + tok + BIG_CLOSE);
              i += tok.length - 1;
              continue;
            }
          } catch (e) {}
        }
        out += tok;
        i += tok.length - 1;
        continue;
      }
    }
    out += ch;
  }
  return JSON.parse(out, (k, v) => {
    if (typeof v === 'string' && v.startsWith(BIG_OPEN) && v.endsWith(BIG_CLOSE)) {
      const raw = v.slice(BIG_OPEN.length, v.length - BIG_CLOSE.length);
      if (/^-?\d+$/.test(raw)) return BigInt(raw);
    }
    return v;
  });
}
function stringifyLossless(obj, space) {
  const json = JSON.stringify(obj, (k, v) => typeof v === 'bigint' ? BIG_OPEN + v.toString() + BIG_CLOSE : v, space);
  return json.replace(/"\uE000BIG:(-?\d+)\uE001"/g, '$1');
}
function randomBqId() {
  const hi = BigInt(Math.floor(Math.random() * 0x100000000));
  const lo = BigInt(Math.floor(Math.random() * 0x100000000));
  let v = (hi << 32n) | lo;
  if (v >= (1n << 63n)) v -= (1n << 64n);
  return v;
}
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
  state.colorLexicon = null;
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
function ensureBaseAtlas() {
  if (state.baseImg) return Promise.resolve(state.baseImg);
  if (state.basePromise) return state.basePromise;
  state.basePromise = Promise.all([
    api('/assets/items/base.json').catch(() => null),
    loadImage('/assets/items/base.webp')
  ]).then(([base, img]) => {
    if (base && base.icons) state.itemIndex.base = base;
    state.baseImg = img || null;
    if (img) {
      if (state.selectedLine) renderLineList();
      scheduleDraw();
      if (acMenu && acState && acState.input) renderAutoMenu(acState.input.value);
      if ($('iconPicker') && !$('iconPicker').classList.contains('hidden')) renderPickerGrid($('pickerSearch').value);
    }
    return img;
  });
  return state.basePromise;
}
function iconSprite(id, damage = 0) {
  const main = (state.itemIndex && state.itemIndex.icons) || {};
  const key = `${id}#${Number(damage) || 0}`;
  const m = id ? (main[key] || main[`${id}#0`] || main[id]) : null;
  if (m) return {
    img: state.atlasImg, url: '/assets/items/atlas.webp', x: m[0], y: m[1],
    cell: state.itemIndex.cell || 64,
    width: state.itemIndex.width || 1024, height: state.itemIndex.height || 896,
    placeholder: false
  };
  const base = state.itemIndex && state.itemIndex.base;
  if (id && base && base.icons && base.icons[id]) {
    const b = base.icons[id];
    return {
      img: state.baseImg, url: base.url || '/assets/items/base.webp', x: b[0], y: b[1],
      cell: base.cell || 32, width: base.width || 2048, height: base.height || 1344,
      placeholder: false
    };
  }
  if (main._placeholder) {
    const p = main._placeholder;
    return {
      img: state.atlasImg, url: '/assets/items/atlas.webp', x: p[0], y: p[1],
      cell: state.itemIndex.cell || 64,
      width: state.itemIndex.width || 1024, height: state.itemIndex.height || 896,
      placeholder: true
    };
  }
  return null;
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
  if (c === 'l') return { len: 2, type: 'bold' };
  if (c === 'o') return { len: 2, type: 'italic' };
  if (c === 'n') return { len: 2, type: 'underline' };
  if (c === 'm') return { len: 2, type: 'strike' };
  if (c === 'k') return { len: 2, type: 'noop' };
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
  let bold = false, italic = false, underline = false, strike = false;
  const lines = String(text).split('\n');
  for (let li = 0; li < lines.length; li++) {
    let cx = x;
    const s = lines[li];
    let i = 0;
    while (i < s.length) {
      const tc = parseTextCode(s, i);
      if (tc) {
        if (tc.type === 'color') { col = tc.color; rainbow = false; gradient = null; }
        else if (tc.type === 'reset') { col = color; rainbow = false; gradient = null; bold = italic = underline = strike = false; }
        else if (tc.type === 'rainbow') { rainbow = true; gradient = null; }
        else if (tc.type === 'gradient') { rainbow = false; gradient = tc; gradPos = 0; }
        else if (tc.type === 'bold') bold = true;
        else if (tc.type === 'italic') italic = true;
        else if (tc.type === 'underline') underline = true;
        else if (tc.type === 'strike') strike = true;
        i += tc.len;
        continue;
      }
      const ch = s[i];
      let drawCol = col;
      if (gradient) { drawCol = mixHex(gradient.start, gradient.end, Math.min(1, gradPos / 28)); gradPos++; }
      else if (rainbow) { drawCol = RAINBOW[Math.floor((cx - x) / 4) % RAINBOW.length]; }
      const w = fontWidth(ch);
      if (ch !== ' ') {
        if (shadow) {
          drawGlyph(ch, cx + 1, y + 1, '#000000');
          if (bold) drawGlyph(ch, cx + 2, y + 1, '#000000');
        }
        drawGlyph(ch, cx, y, drawCol);
        if (bold) drawGlyph(ch, cx + 1, y, drawCol);
        if (underline) {
          ctx.fillStyle = drawCol;
          ctx.fillRect(cx, y + 8, w + (bold ? 1 : 0), 1);
        }
        if (strike) {
          ctx.fillStyle = drawCol;
          ctx.fillRect(cx, y + 4, w + (bold ? 1 : 0), 1);
        }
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
function snapValue(v) {
  const s = Math.max(1, Number(state.snap) || 1);
  return Math.round(v / s) * s;
}
function snapshotData() {
  return {
    quests: [...state.quests].map(([k, v]) => [k, cloneJson(v)]),
    lines: [...state.lines].map(([k, v]) => [k, cloneJson(v)]),
    entries: [...state.entries].map(([lid, em]) => [lid, [...em].map(([q, e]) => [q, cloneJson(e)])]),
    lineOrder: [...state.lineOrder],
    selectedLine: state.selectedLine,
    selectedQuest: state.selectedQuest
  };
}
function restoreData(snap) {
  state.quests = new Map(snap.quests.map(([k, v]) => [k, v]));
  state.lines = new Map(snap.lines.map(([k, v]) => [k, v]));
  state.entries = new Map(snap.entries.map(([lid, arr]) => [lid, new Map(arr)]));
  state.lineOrder = [...snap.lineOrder];
  state.selectedLine = snap.selectedLine;
  state.multiSelect = new Set();
  state.linkSource = null;
  state.selectedQuest = snap.selectedQuest && (state.entries.get(state.selectedLine) || new Map()).has(snap.selectedQuest) ? snap.selectedQuest : null;
  if (state.selectedQuest) {
    state.multiSelect.add(state.selectedQuest);
    selectQuest(state.selectedQuest);
  } else {
    $('editor').classList.add('hidden');
  }
  renderLineList();
  updateHistoryButtons();
  scheduleDraw();
}
function recordHistory(snap) {
  if (!snap) return;
  state.undoStack.push(snap);
  if (state.undoStack.length > 25) state.undoStack.shift();
  state.redoStack = [];
  updateHistoryButtons();
}
function pushHistory() { recordHistory(snapshotData()); }
function undo() {
  if (!state.undoStack.length) return;
  state.redoStack.push(snapshotData());
  restoreData(state.undoStack.pop());
  state.dirty = true;
  toast('Undo');
}
function redo() {
  if (!state.redoStack.length) return;
  state.undoStack.push(snapshotData());
  restoreData(state.redoStack.pop());
  state.dirty = true;
  toast('Redo');
}
function updateHistoryButtons() {
  if ($('undoBtn')) $('undoBtn').disabled = state.undoStack.length === 0;
  if ($('redoBtn')) $('redoBtn').disabled = state.redoStack.length === 0;
}
function nextMapKey(obj) {
  let i = 0;
  while (obj && obj[`${i}:10`]) i++;
  return `${i}:10`;
}
function newQuestIdPair() {
  const hi = randomBqId(), lo = randomBqId();
  return { hi, lo, key: `${hi}:${lo}` };
}
function newQuestTemplate(pair) {
  return {
    'preRequisites:9': {},
    'properties:10': {
      'betterquesting:10': {
        'autoClaim:1': 0,
        'completion_animation:8': 'default',
        'completion_particle:8': 'default',
        'confetti_icon:10': { 'Count:3': 0, 'Damage:2': 0, 'OreDict:8': '', 'id:8': 'minecraft:stick' },
        'countAsQuest:1': 1,
        'desc:8': 'New quest',
        'globalShare:1': 0,
        'icon:10': { 'Count:3': 1, 'Damage:2': 0, 'OreDict:8': '', 'id:8': 'betterquesting:placeholder' },
        'isMain:1': 0,
        'isSilent:1': 0,
        'lockedProgress:1': 0,
        'name:8': 'New Quest',
        'questLogic:8': 'AND',
        'repeatTime:3': -1,
        'repeat_relative:1': 1,
        'simultaneous:1': 0,
        'taskLogic:8': 'AND',
        'visibility:8': 'NORMAL'
      }
    },
    'questIDHigh:4': pair.hi,
    'questIDLow:4': pair.lo,
    'rewards:9': {},
    'tasks:9': {}
  };
}
function setSelection(ids, primary = null) {
  const entries = state.entries.get(state.selectedLine) || new Map();
  const valid = [...new Set(ids || [])].filter(id => entries.has(id));
  state.multiSelect = new Set(valid);
  const p = primary && valid.includes(primary) ? primary : (valid[valid.length - 1] || null);
  if (p) selectQuest(p);
  else {
    state.selectedQuest = null;
    $('editor').classList.add('hidden');
  }
  scheduleDraw();
}
function createQuestAt(worldX, worldY) {
  if (!state.selectedLine) return;
  const entries = state.entries.get(state.selectedLine);
  if (!entries) return;
  pushHistory();
  const pair = newQuestIdPair();
  const q = newQuestTemplate(pair);
  entries.set(pair.key, {
    'questIDHigh:4': pair.hi, 'questIDLow:4': pair.lo,
    'x:3': snapValue(worldX), 'y:3': snapValue(worldY), 'sizeX:3': 24, 'sizeY:3': 24
  });
  state.quests.set(pair.key, q);
  state.dirty = true;
  setSelection([pair.key], pair.key);
  renderLineList();
  toast('Added new quest');
  return pair.key;
}
function deleteQuests(ids) {
  const entries = state.entries.get(state.selectedLine) || new Map();
  const alive = ids.filter(id => entries.has(id));
  if (!alive.length) return;
  pushHistory();
  const dead = new Set(alive);
  for (const id of alive) {
    entries.delete(id);
    state.quests.delete(id);
  }
  for (const em of state.entries.values()) {
    for (const id of alive) em.delete(id);
  }
  for (const q of state.quests.values()) {
    const pre = q['preRequisites:9'];
    if (!pre || typeof pre !== 'object') continue;
    for (const [k, ref] of Object.entries(pre)) {
      if (ref && typeof ref === 'object' && dead.has(idKey(ref))) delete pre[k];
    }
  }
  state.dirty = true;
  setSelection([], null);
  renderLineList();
  toast(alive.length > 1 ? `Deleted ${alive.length} quests` : 'Deleted quest');
}
function duplicateQuests(ids) {
  const entries = state.entries.get(state.selectedLine) || new Map();
  const alive = ids.filter(id => entries.has(id) && state.quests.has(id));
  if (!alive.length) return;
  pushHistory();
  const remap = new Map();
  for (const id of alive) remap.set(id, newQuestIdPair());
  const newIds = [];
  for (const id of alive) {
    const pair = remap.get(id);
    const srcQ = state.quests.get(id);
    const srcE = entries.get(id);
    const q = cloneJson(srcQ);
    q['questIDHigh:4'] = pair.hi;
    q['questIDLow:4'] = pair.lo;
    const pre = q['preRequisites:9'];
    if (pre && typeof pre === 'object') {
      for (const ref of Object.values(pre)) {
        if (ref && typeof ref === 'object') {
          const oldId = idKey(ref);
          if (remap.has(oldId)) {
            ref['questIDHigh:4'] = remap.get(oldId).hi;
            ref['questIDLow:4'] = remap.get(oldId).lo;
          }
        }
      }
    }
    const e = cloneJson(srcE);
    e['questIDHigh:4'] = pair.hi;
    e['questIDLow:4'] = pair.lo;
    e['x:3'] = getNum(srcE, 'x:3') + 12;
    e['y:3'] = getNum(srcE, 'y:3') + 12;
    entries.set(pair.key, e);
    state.quests.set(pair.key, q);
    newIds.push(pair.key);
  }
  state.dirty = true;
  setSelection(newIds, newIds[newIds.length - 1]);
  renderLineList();
  toast(newIds.length > 1 ? `Duplicated ${newIds.length} quests` : 'Duplicated quest');
}
function questDependsOn(startId, targetId, seen = new Set()) {
  if (startId === targetId) return true;
  if (seen.has(startId)) return false;
  seen.add(startId);
  const q = state.quests.get(startId);
  const pre = q && q['preRequisites:9'];
  if (!pre || typeof pre !== 'object') return false;
  for (const ref of Object.values(pre)) {
    if (!ref || typeof ref !== 'object') continue;
    if (questDependsOn(idKey(ref), targetId, seen)) return true;
  }
  return false;
}
function handleLinkClick(id) {
  if (!state.linkSource) {
    state.linkSource = id;
    if (!state.multiSelect.has(id)) setSelection([id], id);
    toast('Link: choose the target quest');
    scheduleDraw();
    return;
  }
  const src = state.linkSource;
  state.linkSource = null;
  if (src === id) { scheduleDraw(); return; }
  const qsrc = state.quests.get(src), qtgt = state.quests.get(id);
  if (!qsrc || !qtgt) { scheduleDraw(); return; }
  const pre = qtgt['preRequisites:9'] || (qtgt['preRequisites:9'] = {});
  let existingKey = null;
  for (const [k, ref] of Object.entries(pre)) {
    if (ref && typeof ref === 'object' && idKey(ref) === src) existingKey = k;
  }
  if (existingKey) {
    pushHistory();
    delete pre[existingKey];
    state.dirty = true;
    toast('Prerequisite removed');
  } else {
    if (questDependsOn(src, id)) {
      toast('That would create a prerequisite loop');
      scheduleDraw();
      return;
    }
    pushHistory();
    pre[nextMapKey(pre)] = { 'questIDHigh:4': qsrc['questIDHigh:4'], 'questIDLow:4': qsrc['questIDLow:4'] };
    state.dirty = true;
    toast('Prerequisite added');
  }
  if (state.selectedQuest === id) selectQuest(id);
  renderLineList();
  scheduleDraw();
}
function setTool(tool) {
  state.tool = tool;
  state.linkSource = null;
  state.drag = null;
  document.querySelectorAll('.tool-btn').forEach(b => b.classList.toggle('active', b.dataset.tool === tool));
  const hints = {
    select: 'Drag quests to move, drag empty space to pan, Shift-click to multi-select',
    new: 'Click canvas to place a new quest',
    scale: 'Drag a quest to resize, Shift constrains aspect ratio',
    link: 'Click a source quest, then a target quest, to toggle a prerequisite',
    copy: 'Click a quest or selection to duplicate it',
    delete: 'Click a quest or selection to delete it'
  };
  if ($('toolHint')) $('toolHint').textContent = hints[tool] || '';
  canvas.style.cursor = tool === 'new' ? 'crosshair' : tool === 'delete' ? 'not-allowed' : tool === 'link' ? 'pointer' : 'default';
  scheduleDraw();
}
function zoomCanvas(factor) {
  const rect = canvas.getBoundingClientRect();
  const mx = rect.width / 2, my = rect.height / 2;
  const before = screenToWorld(mx, my);
  state.view.zoom = Math.max(0.15, Math.min(6, state.view.zoom * factor));
  const after = screenToWorld(mx, my);
  state.view.x += (after.x - before.x) * state.view.zoom;
  state.view.y += (after.y - before.y) * state.view.zoom;
  scheduleDraw();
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
  const sp = iconSprite(id, damage);
  if (sp && sp.img) {
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(sp.img, sp.x, sp.y, sp.cell, sp.cell, x, y, size, size);
    ctx.restore();
    return;
  }
  if (sp && !sp.img && !sp.placeholder) {
    ensureBaseAtlas();
    const ph = iconSprite('', 0);
    if (ph && ph.img) {
      ctx.save();
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(ph.img, ph.x, ph.y, ph.cell, ph.cell, x, y, size, size);
      ctx.restore();
      return;
    }
  }
  ctx.fillStyle = '#3b4654';
  ctx.fillRect(x, y, size, size);
  ctx.strokeStyle = '#6b7c91';
  ctx.strokeRect(x + .5, y + .5, size - 1, size - 1);
}
function drawGridOverlay(rect) {
  const s = Math.max(1, Number(state.snap) || 1);
  if (s <= 1) return;
  const tl = screenToWorld(0, 0), br = screenToWorld(rect.width, rect.height);
  const major = s * 4;
  ctx.save();
  ctx.lineWidth = 1;
  for (let x = Math.floor(tl.x / s) * s; x <= br.x; x += s) {
    const sx = Math.round(x * state.view.zoom + state.view.x) + 0.5;
    const isMajor = Math.abs(x % major) < 1e-6;
    ctx.strokeStyle = isMajor ? 'rgba(70,45,20,0.18)' : 'rgba(70,45,20,0.07)';
    ctx.beginPath();
    ctx.moveTo(sx, 0);
    ctx.lineTo(sx, rect.height);
    ctx.stroke();
  }
  for (let y = Math.floor(tl.y / s) * s; y <= br.y; y += s) {
    const sy = Math.round(y * state.view.zoom + state.view.y) + 0.5;
    const isMajor = Math.abs(y % major) < 1e-6;
    ctx.strokeStyle = isMajor ? 'rgba(70,45,20,0.18)' : 'rgba(70,45,20,0.07)';
    ctx.beginPath();
    ctx.moveTo(0, sy);
    ctx.lineTo(rect.width, sy);
    ctx.stroke();
  }
  ctx.restore();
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
  if (state.showGrid) drawGridOverlay(rect);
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
    const selected = state.multiSelect.has(qid) || qid === state.selectedQuest;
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
    if (state.multiSelect.has(qid)) {
      ctx.save();
      ctx.strokeStyle = '#37c978';
      ctx.lineWidth = Math.max(1.5, state.view.zoom);
      ctx.strokeRect(p.x + 1, p.y + 1, Math.max(1, p.w - 2), Math.max(1, p.h - 2));
      ctx.restore();
    }
    if (state.tool === 'scale' && (state.multiSelect.has(qid) || qid === state.selectedQuest)) {
      const hs = Math.max(6, 8 * state.view.zoom);
      ctx.save();
      ctx.fillStyle = '#37c978';
      ctx.strokeStyle = '#102018';
      ctx.lineWidth = 1;
      ctx.fillRect(p.x + p.w - hs, p.y + p.h - hs, hs, hs);
      ctx.strokeRect(p.x + p.w - hs + 0.5, p.y + p.h - hs + 0.5, hs - 1, hs - 1);
      ctx.restore();
    }
  }
  if (state.tool === 'link' && state.linkSource) {
    const le = em.get(state.linkSource);
    if (le) {
      const lp = worldToScreen(getNum(le, 'x:3') + getNum(le, 'sizeX:3', 24) / 2, getNum(le, 'y:3') + getNum(le, 'sizeY:3', 24) / 2);
      const tgt = state.hoverScreen || lp;
      ctx.save();
      ctx.strokeStyle = '#37c978';
      ctx.lineWidth = Math.max(1.5, state.view.zoom * 1.5);
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(lp.x, lp.y);
      ctx.lineTo(tgt.x, tgt.y);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    }
  }
  if (state.hoverQuest && !state.drag) {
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
  const selCount = state.multiSelect.size;
  $('status').textContent = `${state.selectedLine ? lineName(state.selectedLine) : 'No line'}: ${quests.size} quests${selCount ? `, ${selCount} selected` : ''}, ${state.tool} tool${state.snap > 1 ? `, snap ${state.snap}` : ''}, zoom ${state.view.zoom.toFixed(2)}`;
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
    const sp = iconSprite(ic && typeof ic === 'object' ? (ic['id:8'] || '') : (typeof ic === 'string' ? ic : ''), ic && typeof ic === 'object' ? (ic['Damage:2'] || 0) : 0);
    if (sp) {
      const scale = 20 / sp.cell;
      iconEl.style.backgroundImage = `url('${sp.url}')`;
      iconEl.style.backgroundSize = `${sp.width * scale}px ${sp.height * scale}px`;
      iconEl.style.backgroundPosition = `-${sp.x * scale}px -${sp.y * scale}px`;
      if (!sp.img && !sp.placeholder) ensureBaseAtlas();
    }
    row.appendChild(iconEl);
    const label = document.createElement('span');
    label.textContent = lineName(lid);
    row.appendChild(label);
    row.onclick = () => {
      state.selectedLine = lid;
      state.selectedQuest = null;
      state.multiSelect = new Set();
      state.linkSource = null;
      state.drag = null;
      $('editor').classList.add('hidden');
      state.sideOpen = false;
      setDrawerOpen(false);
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
function cloneJson(v) { return parseLosslessJson(stringifyLossless(v == null ? {} : v)); }
const LEGACY_HEX_TO_CODE = {};
COLORS.forEach((hex, i) => { LEGACY_HEX_TO_CODE[hex.toUpperCase()] = i.toString(16); });
function cssColorToHex(color) {
  if (!color) return '';
  let m = color.match(/rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/);
  if (m) {
    return '#' + [m[1], m[2], m[3]].map(v => Number(v).toString(16).padStart(2, '0')).join('').toUpperCase();
  }
  if (/^#[0-9a-fA-F]{6}$/.test(color)) return color.toUpperCase();
  return '';
}
function richStyleForElement(node, baseHex) {
  const cs = getComputedStyle(node);
  const hex = cssColorToHex(cs.color);
  let colorToken = '';
  if (hex && hex !== baseHex) {
    const legacy = LEGACY_HEX_TO_CODE[hex];
    colorToken = legacy !== undefined ? '§' + legacy : '&#' + hex.slice(1);
  }
  const weight = parseInt(cs.fontWeight, 10) || (cs.fontWeight === 'bold' ? 700 : 400);
  const deco = (cs.textDecorationLine || cs.textDecoration || '');
  return {
    colorToken,
    bold: weight >= 600,
    italic: cs.fontStyle === 'italic' || cs.fontStyle === 'oblique',
    underline: deco.includes('underline'),
    strike: deco.includes('line-through')
  };
}
function serializeRichEditor(root) {
  const baseHex = cssColorToHex(getComputedStyle(root).color) || '#F1E8D8';
  let out = '';
  let current = { colorToken: '', bold: false, italic: false, underline: false, strike: false };
  function keyOf(st) { return `${st.colorToken}|${st.bold ? 1 : 0}|${st.italic ? 1 : 0}|${st.underline ? 1 : 0}|${st.strike ? 1 : 0}`; }
  function emitStyle(target) {
    const k = keyOf(target);
    if (k === keyOf(current)) return '';
    current = { ...target };
    let code = '§r';
    if (target.colorToken) code += target.colorToken;
    if (target.bold) code += '§l';
    if (target.italic) code += '§o';
    if (target.underline) code += '§n';
    if (target.strike) code += '§m';
    return code;
  }
  function walk(node, style) {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = (node.nodeValue || '').replace(/\u00A0/g, ' ');
      for (const ch of text) {
        if (ch === '\u200B') continue;
        if (ch === '\n') { out += '\n'; continue; }
        out += emitStyle(style) + ch;
      }
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const tag = node.tagName;
    if (tag === 'BR') { out += '\n'; return; }
    if (tag === 'DIV' || tag === 'P' || tag === 'LI') {
      if (out.length && !out.endsWith('\n')) out += '\n';
      if (!node.childNodes.length) { out += '\n'; return; }
      if (node.childNodes.length === 1 && node.firstChild.nodeType === Node.ELEMENT_NODE && node.firstChild.tagName === 'BR') {
        out += '\n';
        return;
      }
      const childStyle = richStyleForElement(node, baseHex);
      for (const child of node.childNodes) walk(child, childStyle);
      return;
    }
    const childStyle = richStyleForElement(node, baseHex);
    if (node.dataset && node.dataset.bqOpen) out += node.dataset.bqOpen;
    for (const child of node.childNodes) walk(child, childStyle);
    if (node.dataset && node.dataset.bqClose) out += node.dataset.bqClose;
  }
  const defaultStyle = { colorToken: '', bold: false, italic: false, underline: false, strike: false };
  for (const child of root.childNodes) walk(child, defaultStyle);
  if (keyOf(current) !== keyOf(defaultStyle)) out += '§r';
  return out;
}
function renderMinecraftRich(container, raw) {
  container.innerHTML = '';
  raw = String(raw == null ? '' : raw);
  const st = { color: '', bold: false, italic: false, underline: false, strike: false, rainbow: false };
  let parent = container;
  const stack = [];
  let runText = '', runColor = '', runKey = '', runState = null;
  let charIndex = 0;
  function styleKey(color) {
    return `${color}|${st.bold ? 1 : 0}|${st.italic ? 1 : 0}|${st.underline ? 1 : 0}|${st.strike ? 1 : 0}`;
  }
  function flushRun() {
    if (!runText) return;
    const needsSpan = !!runColor || (runState && (runState.bold || runState.italic || runState.underline || runState.strike));
    if (needsSpan) {
      const span = document.createElement('span');
      if (runColor) span.style.color = runColor;
      if (runState.bold) span.style.fontWeight = 'bold';
      if (runState.italic) span.style.fontStyle = 'italic';
      const deco = [];
      if (runState.underline) deco.push('underline');
      if (runState.strike) deco.push('line-through');
      if (deco.length) span.style.textDecoration = deco.join(' ');
      span.textContent = runText;
      parent.appendChild(span);
    } else {
      parent.appendChild(document.createTextNode(runText));
    }
    runText = ''; runKey = '';
  }
  function appendChar(ch, color) {
    const key = styleKey(color);
    if (key !== runKey) {
      flushRun();
      runColor = color;
      runState = { bold: st.bold, italic: st.italic, underline: st.underline, strike: st.strike };
      runKey = key;
    }
    runText += ch;
  }
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === '[') {
      const m = raw.slice(i).match(/^\[(\/?)([A-Za-z0-9_-]+)\]/);
      if (m) {
        flushRun();
        if (!m[1]) {
          const span = document.createElement('span');
          span.dataset.bqOpen = m[0];
          span.dataset.bqClose = '[/' + m[2] + ']';
          parent.appendChild(span);
          stack.push({ tag: m[2], parent, el: span });
          parent = span;
        } else {
          for (let k = stack.length - 1; k >= 0; k--) {
            if (stack[k].tag === m[2]) {
              const entry = stack[k];
              stack.length = k;
              parent = entry.parent;
              break;
            }
          }
        }
        i += m[0].length;
        continue;
      }
    }
    const tc = parseTextCode(raw, i);
    if (tc) {
      flushRun();
      if (tc.type === 'color') { st.color = tc.color; st.rainbow = false; }
      else if (tc.type === 'reset') { st.color = ''; st.bold = st.italic = st.underline = st.strike = false; st.rainbow = false; }
      else if (tc.type === 'gradient') { st.color = tc.start; st.rainbow = false; }
      else if (tc.type === 'rainbow') { st.rainbow = true; }
      else if (tc.type === 'bold') st.bold = true;
      else if (tc.type === 'italic') st.italic = true;
      else if (tc.type === 'underline') st.underline = true;
      else if (tc.type === 'strike') st.strike = true;
      i += tc.len;
      continue;
    }
    const ch = raw[i];
    let color = st.color;
    if (st.rainbow && ch !== ' ') color = RAINBOW[charIndex % RAINBOW.length];
    appendChar(ch, color);
    if (ch !== ' ') charIndex++;
    i++;
  }
  flushRun();
}
function syncRichEditor(editor) {
  if (!editor) return;
  const hidden = editor.id === 'fNameRich' ? $('fName') : $('fDesc');
  if (hidden) hidden.value = serializeRichEditor(editor);
}
function syncAllRichEditors() {
  if ($('fNameRich')) syncRichEditor($('fNameRich'));
  if ($('fDescRich')) syncRichEditor($('fDescRich'));
}
function setRichEditor(id, text) {
  const editor = $(id);
  if (!editor) return;
  renderMinecraftRich(editor, text || '');
  updateFormatButtons(editor);
}
function updateFormatButtons(editor) {
  if (!editor) return;
  const bar = document.querySelector(`.format-bar[data-for="${editor.id}"]`);
  if (!bar) return;
  bar.querySelectorAll('.format-btn').forEach(btn => {
    const cmd = btn.dataset.cmd;
    if (!cmd || cmd === 'color' || cmd === 'removeFormat') return;
    let on = false;
    try { on = document.queryCommandState(cmd); } catch (e) {}
    btn.classList.toggle('active', !!on);
  });
}
function applyRichCommand(editor, cmd, value) {
  editor.focus({ preventScroll: true });
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount || !editor.contains(sel.anchorNode)) {
    if (editor._lastRange && editor.contains(editor._lastRange.commonAncestorContainer)) {
      sel.removeAllRanges();
      sel.addRange(editor._lastRange);
    } else {
      const r = document.createRange();
      r.selectNodeContents(editor);
      r.collapse(false);
      sel.removeAllRanges();
      sel.addRange(r);
    }
  }
  const range = sel.getRangeAt(0);
  if (range.collapsed) {
    const span = document.createElement('span');
    if (cmd === 'color') span.style.color = value;
    else if (cmd === 'removeFormat') {
      span.style.color = getComputedStyle(editor).color;
      span.style.fontWeight = 'normal';
      span.style.fontStyle = 'normal';
      span.style.textDecoration = 'none';
    } else {
      let active = false;
      try { active = document.queryCommandState(cmd); } catch (e) {}
      if (cmd === 'bold') span.style.fontWeight = active ? 'normal' : 'bold';
      else if (cmd === 'italic') span.style.fontStyle = active ? 'normal' : 'italic';
      else if (cmd === 'underline') span.style.textDecoration = active ? 'none' : 'underline';
      else if (cmd === 'strike') span.style.textDecoration = active ? 'none' : 'line-through';
    }
    span.appendChild(document.createTextNode('\u200B'));
    range.deleteContents();
    range.insertNode(span);
    const r = document.createRange();
    r.setStart(span.firstChild, 1);
    r.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r);
  } else {
    try { document.execCommand('styleWithCSS', false, true); } catch (e) {}
    if (cmd === 'color') document.execCommand('foreColor', false, value);
    else if (cmd === 'removeFormat') document.execCommand('removeFormat', false, null);
    else document.execCommand(cmd, false, null);
  }
  if (sel.rangeCount) editor._lastRange = sel.getRangeAt(0).cloneRange();
  syncRichEditor(editor);
  updateFormatButtons(editor);
}
function buildColorPopover() {
  const pop = $('colorPopover');
  if (!pop || pop.childElementCount) return;
  pop.innerHTML = '';
  for (const c of MC_COLORS) {
    const b = el('button', 'format-swatch');
    b.type = 'button';
    b.style.background = c.css;
    b.title = c.name;
    b.onmousedown = (ev) => ev.preventDefault();
    b.onclick = () => {
      const ed = pop._editor;
      closeColorPopover();
      if (ed) applyRichCommand(ed, 'color', c.css);
    };
    pop.appendChild(b);
  }
  const def = el('button', 'color-default', 'Default color');
  def.type = 'button';
  def.title = 'Use the default text color';
  def.onmousedown = (ev) => ev.preventDefault();
  def.onclick = () => {
    const ed = pop._editor;
    closeColorPopover();
    if (ed) applyRichCommand(ed, 'removeFormat', null);
  };
  pop.appendChild(def);
}
function openColorPopover(btn, editor) {
  const pop = $('colorPopover');
  if (!pop) return;
  buildColorPopover();
  if (!pop.classList.contains('hidden') && pop._btn === btn) {
    closeColorPopover();
    return;
  }
  pop._editor = editor;
  pop._btn = btn;
  pop.classList.remove('hidden');
  const r = btn.getBoundingClientRect();
  const pr = pop.getBoundingClientRect();
  let left = Math.min(window.innerWidth - pr.width - 8, Math.max(8, r.left));
  let top = r.bottom + 6;
  if (top + pr.height > window.innerHeight - 8) top = Math.max(8, r.top - pr.height - 6);
  pop.style.left = left + 'px';
  pop.style.top = top + 'px';
}
function closeColorPopover() {
  const pop = $('colorPopover');
  if (pop) pop.classList.add('hidden');
}
const AUTO_COLOR_STOPWORDS = new Set(('the a an this that these those it its it\'s you your you\'re you\'ll we our they their i me my he she his her ' +
  'is are was were be been being am do does did have has had can could will would should may might must shall ' +
  'to for of in on at by with from into onto over under between after before while when if then than as and or but nor so yet ' +
  'not no all any some many most each every other another such only just also then once here there what which who whom whose how why where ' +
  'use using used make makes made get gets got give gives take takes open close check keep avoid wear equip install wait remember instead ' +
  'craft crafts crafting place places press right left click clicking sneak look see find found').split(/\s+/));
const AUTO_DANGER_WORDS = new Set(['cannot', 'can\'t', 'won\'t', 'don\'t', 'avoid', 'danger', 'dangerous', 'explode', 'explodes', 'exploding', 'explosion', 'radiation', 'radioactive', 'meltdown', 'kill', 'death', 'damage', 'destroy', 'destroying', 'banned', 'mutually', 'exclusive', 'warning', 'careful', 'beware', 'expensive', 'hot', 'molten']);
const AUTO_HINT_WORDS = new Set(['select', 'choose', 'option', 'hint', 'tip', 'bulk', 'molds', 'mold', 'right-click', 'right-clicking', 'sneak']);
function stripMinecraftFormatting(text) {
  return String(text == null ? '' : text)
    .replace(/&g&#[0-9a-fA-F]{6}&#[0-9a-fA-F]{6}/g, '')
    .replace(/&#[0-9a-fA-F]{6}/g, '')
    .replace(/[§&][0-9a-fk-orqgzv]/gi, '');
}
function dominantColor(counts) {
  let best = null, bestN = -1, total = 0;
  for (const [c, n] of Object.entries(counts)) { total += n; if (n > bestN) { bestN = n; best = c; } }
  if (!best || total < 1) return null;
  if (total === 1) return best;
  if (bestN / total >= 0.5) return best;
  return null;
}
function buildColorLexicon() {
  if (state.colorLexicon) return state.colorLexicon;
  const phraseCounts = new Map();
  const wordCounts = new Map();
  const bump = (map, key, color) => {
    let m = map.get(key);
    if (!m) { m = {}; map.set(key, m); }
    m[color] = (m[color] || 0) + 1;
  };
  const addSpan = (span, color) => {
    if (color === 'f' || color === '0') return;
    const clean = span.replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^[\s.,;:!?()]+|[\s.,;:!?()]+$/g, '');
    if (!clean) return;
    const lower = clean.toLowerCase();
    const wordsInSpan = lower.split(/\s+/);
    if (lower.length >= 2 && /[a-z0-9]/i.test(lower) && wordsInSpan.length <= 5 && (wordsInSpan.length > 1 || !AUTO_COLOR_STOPWORDS.has(lower))) bump(phraseCounts, lower, color);
    for (const w of lower.match(/[a-z][a-z0-9'\-]*/g) || []) {
      if (w.length >= 2 && !AUTO_COLOR_STOPWORDS.has(w)) bump(wordCounts, w, color);
    }
  };
  for (const q of state.quests.values()) {
    const desc = String(questProp(q, 'desc:8', ''));
    let active = null, buf = '';
    const flush = () => { if (active && buf.trim()) addSpan(buf, active); active = null; buf = ''; };
    for (let i = 0; i < desc.length;) {
      const ch = desc[i];
      if (ch === '§' || ch === '&') {
        if (desc.startsWith('&g&#', i) && /^&g&#[0-9a-fA-F]{6}&#[0-9a-fA-F]{6}/.test(desc.slice(i))) { flush(); i += 18; continue; }
        if (desc[i + 1] === '#') {
          const m = desc.slice(i + 2).match(/^[0-9a-fA-F]{6}/);
          if (m) { flush(); i += 8; continue; }
        }
        const c = (desc[i + 1] || '').toLowerCase();
        if (/[0-9a-f]/.test(c)) { flush(); active = c; i += 2; continue; }
        if (c === 'r') { flush(); i += 2; continue; }
        if (/[l-o]/.test(c) || c === 'k') { i += 2; continue; }
        if (c === 'q' || c === 'g' || c === 'z' || c === 'v') { flush(); i += 2; continue; }
      }
      if (active) buf += ch;
      i++;
    }
    flush();
  }
  const phraseMap = new Map();
  for (const [phrase, counts] of phraseCounts) {
    const c = dominantColor(counts);
    if (c) phraseMap.set(phrase, c);
  }
  const wordMap = new Map();
  for (const [word, counts] of wordCounts) {
    const c = dominantColor(counts);
    if (c) wordMap.set(word, c);
  }
  const phrases = [...phraseMap.entries()]
    .map(([key, color]) => ({ key, color, words: key.split(/\s+/) }))
    .filter(p => p.words.length >= 2)
    .sort((a, b) => b.words.length - a.words.length || b.key.length - a.key.length);
  const wordPhrases = [...phraseMap.entries()]
    .map(([key, color]) => ({ key, color, words: key.split(/\s+/) }))
    .filter(p => p.words.length === 1)
    .sort((a, b) => b.key.length - a.key.length);
  state.colorLexicon = { phraseMap, wordMap, phrases, wordPhrases };
  return state.colorLexicon;
}
function autoColorTokenize(text) {
  const tokens = [];
  let i = 0, urlDepth = 0;
  while (i < text.length) {
    const ch = text[i];
    const rest = text.slice(i);
    const um = rest.match(/^https?:\/\/[^\s\[\]]+/);
    if (um) {
      tokens.push({ type: 'raw', raw: um[0] });
      i += um[0].length;
      continue;
    }
    if (ch === '[') {
      const m = rest.match(/^\[quest\]([\s\S]*?)\[\/quest\]/i);
      if (m) {
        tokens.push({ type: 'link', raw: m[0], inner: m[1] });
        i += m[0].length;
        continue;
      }
      const m2 = rest.match(/^\[\/?[A-Za-z0-9_-]+\]/);
      if (m2) {
        const tag = m2[0];
        if (/^\[url\]$/i.test(tag)) urlDepth++;
        else if (/^\[\/url\]$/i.test(tag) && urlDepth > 0) urlDepth--;
        tokens.push({ type: urlDepth > 0 && !/^\[\/?url\]$/i.test(tag) ? 'raw' : 'tag', raw: tag });
        i += tag.length;
        continue;
      }
    }
    if (/\s/.test(ch)) {
      let j = i;
      while (j < text.length && /\s/.test(text[j])) j++;
      tokens.push({ type: urlDepth > 0 ? 'raw' : 'space', raw: text.slice(i, j) });
      i = j;
      continue;
    }
    if (/[A-Za-z0-9]/.test(ch)) {
      let j = i;
      while (j < text.length && /[A-Za-z0-9'’\-]/.test(text[j])) j++;
      const raw = text.slice(i, j);
      tokens.push(urlDepth > 0 ? { type: 'raw', raw } : { type: 'word', raw, lower: raw.toLowerCase() });
      i = j;
      continue;
    }
    tokens.push({ type: urlDepth > 0 ? 'raw' : 'punct', raw: ch });
    i++;
  }
  return tokens;
}
function autoColorPhraseAt(tokens, start, lex) {
  let pos = start;
  const words = [];
  let best = null;
  for (let count = 0; count < 5; count++) {
    if (pos >= tokens.length || tokens[pos].type !== 'word') break;
    words.push(tokens[pos].lower);
    const end = pos;
    if (words.length >= 2) {
      const key = words.join(' ');
      const c = lex.phraseMap.get(key);
      if (c) best = { start, end, color: c, key };
    }
    if (end + 1 >= tokens.length) break;
    const sep = tokens[end + 1];
    if (!sep || sep.type !== 'space' || sep.raw !== ' ') break;
    if (end + 2 >= tokens.length || tokens[end + 2].type !== 'word') break;
    pos = end + 2;
  }
  return best;
}
function autoColorLookup(text) {
  const lex = buildColorLexicon();
  const clean = text.replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase().replace(/^[\s.,;:!?()]+|[\s.,;:!?()]+$/g, '');
  if (!clean) return null;
  if (lex.phraseMap.has(clean)) return lex.phraseMap.get(clean);
  const words = clean.match(/[a-z][a-z0-9'\-]*/g) || [];
  for (const w of words) {
    if (lex.wordMap.has(w)) return lex.wordMap.get(w);
  }
  return null;
}
function autoColorWordColor(token, tokens, i) {
  const lex = buildColorLexicon();
  const raw = token.raw, lower = token.lower;
  if (lex.wordMap.has(lower)) return lex.wordMap.get(lower);
  for (const wp of lex.wordPhrases) {
    if (wp.key === lower) return wp.color;
  }
  if (/^[0-9][0-9,.\-xX]*[a-zA-Z%]*$/.test(raw)) return '6';
  if (/^[A-Z0-9\-]{2,8}$/.test(raw) && /[A-Z]{2,}/.test(raw)) return '6';
  if (AUTO_DANGER_WORDS.has(lower)) return 'c';
  if (AUTO_HINT_WORDS.has(lower)) return 'e';
  if (/^[A-Z][a-z][A-Za-z0-9'\-]*$/.test(raw) && raw.length > 2 && !AUTO_COLOR_STOPWORDS.has(lower)) return '6';
  return null;
}
function autoColorCapitalizedPhrase(tokens, start, lex) {
  let pos = start;
  const words = [];
  let end = start;
  let first = true;
  while (pos < tokens.length && tokens[pos].type === 'word') {
    const raw = tokens[pos].raw;
    const lower = tokens[pos].lower;
    const isCap = /^[A-Z][a-z0-9'\-]*$/.test(raw) || (/^[A-Z0-9\-]{2,}$/.test(raw) && /[A-Z]/.test(raw));
    const isConnector = !first && /^(of|and|or|the|for|with|to|in|on|at|by)$/.test(lower);
    if (!isCap && !isConnector) break;
    if (first && AUTO_COLOR_STOPWORDS.has(lower)) break;
    if (!first && isConnector) {
      // only keep connector if followed by a capitalized word
      const n1 = tokens[pos + 1], n2 = tokens[pos + 2];
      if (!n2 || n1.type !== 'space' || n1.raw !== ' ' || n2.type !== 'word' || !/^[A-Z]/.test(n2.raw)) break;
    }
    words.push(raw);
    end = pos;
    first = false;
    if (pos + 1 >= tokens.length) break;
    const sep = tokens[pos + 1];
    if (!sep || sep.type !== 'space' || sep.raw !== ' ') break;
    if (pos + 2 >= tokens.length) break;
    const next = tokens[pos + 2];
    if (next.type !== 'word') break;
    pos = pos + 2;
  }
  if (!words.length) return null;
  if (words.length === 1) {
    const only = words[0];
    if (only.length < 4 && !/[0-9]/.test(only)) return null;
  }
  const key = words.join(' ').toLowerCase();
  const color = lex.phraseMap.get(key) || words.map(w => lex.wordMap.get(w.toLowerCase())).find(Boolean) || '6';
  return { start, end, color, key };
}
function autoColorizeText(raw) {
  const lex = buildColorLexicon();
  const plain = stripMinecraftFormatting(raw).replace(/\r\n?/g, '\n');
  const tokens = autoColorTokenize(plain);
  const selected = new Array(tokens.length).fill(null);
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok.type === 'link') {
      const inner = tok.inner.replace(/\[[^\]]*\]/g, ' ').trim();
      const color = autoColorLookup(inner) || (AUTO_DANGER_WORDS.has(inner.toLowerCase()) ? 'c' : '6');
      selected[i] = color;
      i++;
      continue;
    }
    if (tok.type !== 'word') { i++; continue; }
    const phrase = autoColorPhraseAt(tokens, i, lex);
    if (phrase) {
      for (let k = phrase.start; k <= phrase.end; k++) selected[k] = phrase.color;
      i = phrase.end + 1;
      continue;
    }
    const cap = autoColorCapitalizedPhrase(tokens, i, lex);
    if (cap) {
      for (let k = cap.start; k <= cap.end; k++) selected[k] = cap.color;
      i = cap.end + 1;
      continue;
    }
    const color = autoColorWordColor(tok, tokens, i);
    if (color) selected[i] = color;
    i++;
  }
  let out = '';
  for (let k = 0; k < tokens.length;) {
    const color = selected[k];
    if (!color) { out += tokens[k].raw; k++; continue; }
    let run = '', j = k;
    while (j < tokens.length) {
      if (selected[j] === color) { run += tokens[j].raw; j++; }
      else if (tokens[j].type === 'space' && tokens[j].raw === ' ' && j + 1 < tokens.length && selected[j + 1] === color) {
        run += tokens[j].raw;
        j++;
      } else break;
    }
    out += '§' + color + run + '§r';
    k = j;
  }
  return out;
}
function autoColorizeDescription(editor) {
  const current = serializeRichEditor(editor);
  if (!stripMinecraftFormatting(current).trim()) {
    toast('Description is empty');
    return;
  }
  const colored = autoColorizeText(current);
  renderMinecraftRich(editor, colored);
  syncRichEditor(editor);
  state.dirty = true;
  updateFormatButtons(editor);
  toast('Auto-colored description');
}
function buildRichToolbars() {
  document.querySelectorAll('.format-bar').forEach(bar => {
    const editor = $(bar.dataset.for);
    if (!editor) return;
    bar.innerHTML = '';
    const addBtn = (html, title, cmd, val, cls, onClick) => {
      const b = el('button', 'format-btn' + (cls ? ' ' + cls : ''));
      b.type = 'button';
      b.innerHTML = html;
      b.title = title;
      b.dataset.cmd = cmd;
      b.onmousedown = (ev) => ev.preventDefault();
      b.onclick = onClick || (() => applyRichCommand(editor, cmd, val));
      bar.appendChild(b);
      return b;
    };
    addBtn('<b>B</b>', 'Bold', 'bold');
    addBtn('<i>I</i>', 'Italic', 'italic');
    addBtn('<u>U</u>', 'Underline', 'underline');
    addBtn('<s>S</s>', 'Strikethrough', 'strike');
    bar.appendChild(el('span', 'format-sep'));
    const colorBtn = addBtn('Color', 'Text color', 'color', null, 'text-btn');
    colorBtn.onclick = () => openColorPopover(colorBtn, editor);
    addBtn('Clear', 'Reset formatting', 'removeFormat', null, 'text-btn');
  });
}
function attachRichEditor(editorId, hiddenId, singleLine) {
  const editor = $(editorId);
  if (!editor) return;
  editor.addEventListener('focus', () => { state.activeRich = editor; });
  editor.addEventListener('input', () => { syncRichEditor(editor); updateFormatButtons(editor); });
  editor.addEventListener('blur', () => {
    const sel = window.getSelection();
    if (sel && sel.rangeCount && editor.contains(sel.getRangeAt(0).commonAncestorContainer)) {
      editor._lastRange = sel.getRangeAt(0).cloneRange();
    }
  });
  editor.addEventListener('keyup', () => updateFormatButtons(editor));
  editor.addEventListener('mouseup', () => updateFormatButtons(editor));
  if (singleLine) {
    editor.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') ev.preventDefault();
    });
  }
  editor.addEventListener('paste', (ev) => {
    ev.preventDefault();
    const text = (ev.clipboardData || window.clipboardData).getData('text/plain');
    document.execCommand('insertText', false, text);
  });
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
function normalizedRewards(rewards) {
  const out = {};
  sortedTaskEntries(rewards).forEach(([, r], i) => {
    const copy = cloneJson(r);
    copy['index:3'] = i;
    const items = copy['rewards:9'];
    if (items && typeof items === 'object') {
      const sorted = Object.entries(items)
        .filter(([k, v]) => v && typeof v === 'object')
        .sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }));
      const io = {};
      sorted.forEach(([, item], j) => { io[`${j}:10`] = item; });
      copy['rewards:9'] = io;
    }
    out[`${i}:10`] = copy;
  });
  return out;
}
function renderItemRows(container, itemsBox, rerender, itemLabel) {
  const items = Object.entries(itemsBox)
    .filter(([k, v]) => v && typeof v === 'object')
    .sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }));
  for (const [ik, item] of items) {
    const row = el('div', 'item-row');
    const rowHead = el('div', 'item-row-head');
    rowHead.appendChild(el('span', 'mini-label', itemLabel || 'Item'));
    const rmItem = el('button', 'tiny-btn', '×');
    rmItem.type = 'button';
    rmItem.onclick = () => { delete itemsBox[ik]; rerender(); state.dirty = true; };
    rowHead.appendChild(rmItem);
    row.appendChild(rowHead);
    const grid = el('div', 'task-grid');
    const addField = (label, node) => {
      const f = el('label', 'mini-field');
      f.appendChild(el('span', '', label));
      f.appendChild(node);
      grid.appendChild(f);
    };
    const idInput = textInput(item['id:8'] || '', v => { item['id:8'] = v; state.dirty = true; }, 'Search item name or ID');
    const metaInput = numInput(item['Damage:2'] || 0, v => { item['Damage:2'] = v | 0; state.dirty = true; });
    addField('Item ID', idInput);
    addField('Meta', metaInput);
    addField('Count', numInput(item['Count:3'] || 1, v => { item['Count:3'] = v | 0; state.dirty = true; }));
    addField('OreDict', textInput(item['OreDict:8'] || '', v => { item['OreDict:8'] = v; state.dirty = true; }, ''));
    attachItemAutocomplete(idInput, metaInput);
    row.appendChild(grid);
    container.appendChild(row);
  }
}
let itemCatalogPromise = null;
let acMenu = null;
let acState = null;
function loadItemCatalog() {
  if (state.itemCatalog) return Promise.resolve(state.itemCatalog);
  if (!itemCatalogPromise) {
    const loadText = async () => {
      if (typeof DecompressionStream !== 'undefined') {
        try {
          const res = await fetch('/assets/items/catalog.tsv.gz');
          if (res.ok && res.body) {
            const stream = res.body.pipeThrough(new DecompressionStream('gzip'));
            return await new Response(stream).text();
          }
        } catch (e) {}
      }
      const res = await fetch('/assets/items/catalog.tsv');
      if (!res.ok) throw new Error('catalog load failed');
      return res.text();
    };
    itemCatalogPromise = loadText()
      .then(text => {
        const rows = [];
        for (const line of text.split('\n')) {
          if (!line) continue;
          const parts = line.split('\t');
          if (parts.length < 3) continue;
          const id = parts[0], damage = Number(parts[1]) || 0, name = parts[2].replace(/§./g, '');
          rows.push({ id, damage, name, search: `${id} ${name} #${damage}`.toLowerCase() });
        }
        state.itemCatalog = rows;
        return rows;
      })
      .catch(() => { itemCatalogPromise = null; return []; });
  }
  return itemCatalogPromise;
}
function ensureAcMenu() {
  if (acMenu) return acMenu;
  acMenu = el('div', 'autocomplete hidden');
  acMenu.id = 'autocompleteMenu';
  document.body.appendChild(acMenu);
  return acMenu;
}
function closeAutocomplete() {
  if (acMenu) acMenu.classList.add('hidden');
  acState = null;
}
function positionAutocomplete(input) {
  if (!acMenu) return;
  const r = input.getBoundingClientRect();
  const width = Math.max(r.width, 300);
  acMenu.style.left = Math.min(window.innerWidth - width - 8, Math.max(8, r.left)) + 'px';
  const below = window.innerHeight - r.bottom - 8;
  const height = Math.min(260, Math.max(120, below > 180 ? below : r.top - 8));
  acMenu.style.width = width + 'px';
  acMenu.style.top = (below > 180 ? r.bottom + 2 : Math.max(8, r.top - height - 2)) + 'px';
  acMenu.style.maxHeight = height + 'px';
}
function filterItemCatalog(query) {
  const q = (query || '').trim().toLowerCase();
  let rows = state.itemCatalog || [];
  if (q) rows = rows.filter(r => r.search.includes(q));
  const scored = rows.map(r => {
    const id = r.id.toLowerCase(), name = r.name.toLowerCase();
    let score = 20;
    if (id === q) score = 100;
    else if (name === q) score = 95;
    else if (id.startsWith(q)) score = 80;
    else if (name.startsWith(q)) score = 70;
    else if (name.includes(q)) score = 50;
    else if (id.includes(q)) score = 40;
    return { r, score };
  });
  scored.sort((a, b) => b.score - a.score || a.r.name.localeCompare(b.r.name) || a.r.damage - b.r.damage);
  return scored.slice(0, 60).map(x => x.r);
}
function renderAutoMenu(query) {
  if (!acMenu || !acState) return;
  const rows = filterItemCatalog(query);
  acState.rows = rows;
  acState.active = rows.length ? 0 : -1;
  acMenu.innerHTML = '';
  if (!rows.length) {
    acMenu.appendChild(el('div', 'autocomplete-row', 'No matching items'));
    return;
  }
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const row = el('div', 'autocomplete-row' + (i === acState.active ? ' active' : ''));
    const sp = iconSprite(r.id, r.damage);
    if (sp) {
      const ic = el('div', 'autocomplete-icon');
      const scale = 20 / sp.cell;
      ic.style.backgroundImage = `url('${sp.url}')`;
      ic.style.backgroundSize = `${sp.width * scale}px ${sp.height * scale}px`;
      ic.style.backgroundPosition = `-${sp.x * scale}px -${sp.y * scale}px`;
      row.appendChild(ic);
    }
    const text = el('div', 'autocomplete-text');
    text.appendChild(el('div', 'autocomplete-name', r.name));
    text.appendChild(el('div', 'autocomplete-id', r.id + (r.damage ? ` #${r.damage}` : '')));
    row.appendChild(text);
    row.onmousedown = (ev) => ev.preventDefault();
    row.onclick = () => selectAutoItem(r);
    row.onmouseenter = () => {
      acState.active = i;
      [...acMenu.children].forEach((c, j) => c.classList.toggle('active', j === i));
    };
    acMenu.appendChild(row);
  }
}
function selectAutoItem(row) {
  const st = acState;
  if (!st) return;
  const input = st.input, metaInput = st.metaInput;
  input.value = row.id;
  if (metaInput) {
    metaInput.value = row.damage;
    metaInput.dispatchEvent(new Event('input', { bubbles: true }));
  }
  input.dispatchEvent(new Event('input', { bubbles: true }));
  if (st.onPick) st.onPick(row);
  closeAutocomplete();
  input.blur();
}
async function showAutocomplete(input, metaInput, onPick) {
  ensureAcMenu();
  acState = { input, metaInput, onPick, rows: [], active: -1 };
  acMenu.classList.remove('hidden');
  acMenu.innerHTML = '<div class="autocomplete-row">Loading item list...</div>';
  positionAutocomplete(input);
  const rows = await loadItemCatalog();
  if (!acState || acState.input !== input) return;
  if (!rows.length) {
    acMenu.innerHTML = '<div class="autocomplete-row">Item list unavailable</div>';
    return;
  }
  renderAutoMenu(input.value);
}
function attachItemAutocomplete(input, metaInput, onPick) {
  input.autocomplete = 'off';
  input.addEventListener('focus', () => showAutocomplete(input, metaInput, onPick));
  input.addEventListener('input', () => showAutocomplete(input, metaInput, onPick));
  input.addEventListener('blur', () => setTimeout(() => {
    if (acState && acState.input === input) closeAutocomplete();
  }, 150));
  input.addEventListener('keydown', (ev) => {
    if (!acMenu || acMenu.classList.contains('hidden') || !acState || acState.input !== input) return;
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      if (!acState.rows.length) return;
      const dir = ev.key === 'ArrowDown' ? 1 : -1;
      acState.active = (acState.active + dir + acState.rows.length) % acState.rows.length;
      [...acMenu.children].forEach((c, j) => c.classList.toggle('active', j === acState.active));
      const activeEl = acMenu.children[acState.active];
      if (activeEl && activeEl.scrollIntoView) activeEl.scrollIntoView({ block: 'nearest' });
    } else if (ev.key === 'Enter') {
      if (acState.rows.length && acState.active >= 0) {
        ev.preventDefault();
        selectAutoItem(acState.rows[acState.active]);
      }
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      closeAutocomplete();
    }
  });
}
function renderRewardEditor() {
  const list = $('rewardList');
  if (!list) return;
  list.innerHTML = '';
  const rewards = state.editorRewards || {};
  const entries = sortedTaskEntries(rewards);
  if (!entries.length) list.appendChild(el('div', 'hint', 'No rewards yet.'));
  for (const [key, reward] of entries) {
    const card = el('div', 'task-card');
    const head = el('div', 'task-head');
    head.appendChild(el('span', 'task-type', reward['rewardID:8'] || 'reward'));
    const rm = el('button', 'tiny-btn', 'Remove');
    rm.type = 'button';
    rm.onclick = () => { delete rewards[key]; renderRewardEditor(); state.dirty = true; };
    head.appendChild(rm);
    card.appendChild(head);
    const itemsBox = reward['rewards:9'];
    if (itemsBox && typeof itemsBox === 'object') {
      const itemsWrap = el('div', 'task-items');
      renderItemRows(itemsWrap, itemsBox, renderRewardEditor, 'Reward item');
      const addItem = el('button', 'tiny-btn', '+ Item');
      addItem.type = 'button';
      addItem.onclick = () => {
        itemsBox[nextMapKey(itemsBox)] = { 'Count:3': 1, 'Damage:2': 0, 'OreDict:8': '', 'id:8': 'minecraft:stone' };
        renderRewardEditor();
        state.dirty = true;
      };
      itemsWrap.appendChild(addItem);
      card.appendChild(itemsWrap);
      const flags = el('div', 'task-flags');
      flags.appendChild(checkBox('ignore disabled', !!reward['ignoreDisabled:1'], v => { reward['ignoreDisabled:1'] = v; state.dirty = true; }));
      card.appendChild(flags);
    }
    list.appendChild(card);
  }
}
function addReward() {
  const rewards = state.editorRewards || (state.editorRewards = {});
  let maxIdx = -1;
  for (const r of Object.values(rewards)) maxIdx = Math.max(maxIdx, getNum(r, 'index:3', 0));
  rewards[nextMapKey(rewards)] = {
    'ignoreDisabled:1': 0, 'index:3': maxIdx + 1, 'rewardID:8': 'bq_standard:item',
    'rewards:9': { '0:10': { 'Count:3': 1, 'Damage:2': 0, 'OreDict:8': '', 'id:8': 'minecraft:stone' } }
  };
  renderRewardEditor();
  state.dirty = true;
}
function jumpToQuest(qid) {
  let lineId = null;
  for (const [lid, em] of state.entries) {
    if (em.has(qid)) { lineId = lid; break; }
  }
  if (!lineId) { toast('Quest is not placed in a line'); return; }
  const changed = lineId !== state.selectedLine;
  state.selectedLine = lineId;
  if (changed) { fitView(); renderLineList(); }
  setSelection([qid], qid);
}
function renderPrereqEditor() {
  const list = $('prereqList');
  if (!list) return;
  list.innerHTML = '';
  const q = state.selectedQuest ? state.quests.get(state.selectedQuest) : null;
  if (!q) return;
  const pre = state.editorPreReqs || {};
  const existing = new Set();
  const refs = Object.entries(pre).filter(([k, v]) => v && typeof v === 'object');
  if (!refs.length) list.appendChild(el('div', 'hint', 'No prerequisites.'));
  for (const [key, ref] of refs) {
    const qid = idKey(ref);
    existing.add(qid);
    const tq = state.quests.get(qid);
    const row = el('div', 'prereq-row');
    const name = el('span', 'prereq-name', tq ? questProp(tq, 'name:8', qid) : qid);
    name.title = 'Jump to quest';
    name.onclick = () => jumpToQuest(qid);
    row.appendChild(name);
    const rm = el('button', 'tiny-btn', 'Remove');
    rm.type = 'button';
    rm.onclick = () => { delete pre[key]; state.dirty = true; renderPrereqEditor(); };
    row.appendChild(rm);
    list.appendChild(row);
  }
  existing.add(state.selectedQuest);
  const sel = $('prereqSelect');
  if (sel) {
    const seen = new Set();
    const options = [];
    for (const [lid, em] of state.entries) {
      const lname = state.lines.get(lid) ? questProp(state.lines.get(lid), 'name:8', '') : '';
      for (const qid of em.keys()) {
        if (existing.has(qid) || seen.has(qid)) continue;
        const tq = state.quests.get(qid);
        if (!tq) continue;
        seen.add(qid);
        options.push({ id: qid, label: questProp(tq, 'name:8', qid) + (lname ? ` - ${lname}` : '') });
      }
    }
    options.sort((a, b) => a.label.localeCompare(b.label));
    sel.innerHTML = '';
    if (!options.length) {
      const o = document.createElement('option');
      o.value = ''; o.textContent = 'No eligible quests';
      sel.appendChild(o);
    } else {
      for (const opt of options) {
        const o = document.createElement('option');
        o.value = opt.id; o.textContent = opt.label;
        sel.appendChild(o);
      }
    }
  }
}
function addPrereqFromSelect() {
  const sel = $('prereqSelect');
  if (!sel || !sel.value) return;
  const tq = state.quests.get(sel.value);
  if (!tq) return;
  const pre = state.editorPreReqs || (state.editorPreReqs = {});
  for (const ref of Object.values(pre)) {
    if (ref && typeof ref === 'object' && idKey(ref) === sel.value) return;
  }
  pre[nextMapKey(pre)] = { 'questIDHigh:4': tq['questIDHigh:4'], 'questIDLow:4': tq['questIDLow:4'] };
  state.dirty = true;
  renderPrereqEditor();
}
function setPickerEntries(catalogRows) {
  const map = new Map();
  for (const r of (catalogRows || [])) {
    const key = `${r.id}#${r.damage}`;
    map.set(key, { key, id: r.id, damage: r.damage, name: r.name || key });
  }
  const icons = (state.itemIndex && state.itemIndex.icons) || {};
  for (const [key, pos] of Object.entries(icons)) {
    if (key === '_placeholder' || !Array.isArray(pos) || map.has(key)) continue;
    const idx = key.lastIndexOf('#');
    const id = idx >= 0 ? key.slice(0, idx) : key;
    const damage = idx >= 0 ? (Number(key.slice(idx + 1)) || 0) : 0;
    map.set(key, { key, id, damage, name: key });
  }
  state.pickerEntries = [...map.values()].sort((a, b) => (a.name || a.key).localeCompare(b.name || b.key) || a.damage - b.damage);
}
function renderPickerGrid(filterText) {
  const grid = $('pickerGrid');
  if (!grid) return;
  grid.innerHTML = '';
  const f = (filterText || '').trim().toLowerCase();
  const list = state.pickerEntries.filter(e => !f || e.key.toLowerCase().includes(f) || (e.name || '').toLowerCase().includes(f));
  for (const e of list.slice(0, 600)) {
    const item = el('div', 'picker-item');
    item.title = (e.name ? e.name + ' - ' : '') + e.key;
    const ic = el('div', 'picker-icon');
    const sp = iconSprite(e.id, e.damage);
    if (sp) {
      const scale = 32 / sp.cell;
      ic.style.backgroundImage = `url('${sp.url}')`;
      ic.style.backgroundSize = `${sp.width * scale}px ${sp.height * scale}px`;
      ic.style.backgroundPosition = `-${sp.x * scale}px -${sp.y * scale}px`;
      if (!sp.img && !sp.placeholder) ensureBaseAtlas();
    }
    item.appendChild(ic);
    item.appendChild(el('span', 'picker-label', e.name || e.key));
    item.onclick = () => {
      if (state.pickerCallback) state.pickerCallback({ 'Count:3': 1, 'Damage:2': e.damage, 'OreDict:8': '', 'id:8': e.id });
      closeIconPicker();
    };
    grid.appendChild(item);
  }
  if (!list.length) grid.appendChild(el('div', 'hint', 'No matching items or blocks.'));
}
function openIconPicker(cb) {
  state.pickerCallback = cb;
  ensureBaseAtlas();
  setPickerEntries([]);
  $('pickerSearch').value = '';
  renderPickerGrid('');
  $('iconPicker').classList.remove('hidden');
  setTimeout(() => $('pickerSearch').focus(), 0);
  loadItemCatalog().then(rows => {
    if (!rows || !rows.length || state.pickerCallback !== cb) return;
    if ($('iconPicker').classList.contains('hidden')) return;
    setPickerEntries(rows);
    renderPickerGrid($('pickerSearch').value);
  });
}
function closeIconPicker() {
  $('iconPicker').classList.add('hidden');
  state.pickerCallback = null;
}
function lineProp(lid, key, dflt) {
  const meta = state.lines.get(lid);
  const p = meta && meta['properties:10'] && meta['properties:10']['betterquesting:10'];
  return p && p[key] !== undefined ? p[key] : dflt;
}
function openLineModal() {
  const lid = state.selectedLine;
  if (!lid) return;
  const meta = state.lines.get(lid) || {};
  const props = (meta['properties:10'] && meta['properties:10']['betterquesting:10']) || {};
  $('lName').value = props['name:8'] || '';
  $('lDesc').value = props['desc:8'] || '';
  const ic = props['icon:10'];
  state.lineIconObj = ic && typeof ic === 'object' ? cloneJson(ic) : null;
  $('lIcon').value = ic && typeof ic === 'object' ? (ic['id:8'] || '') : '';
  $('lBg').value = props['bg_image:8'] || '';
  $('lBgSize').value = props['bg_size:3'] || 256;
  $('lFolder').checked = !!getNum(props, 'isFolder:1', 0);
  $('lineModal').classList.remove('hidden');
}
function closeLineModal() { $('lineModal').classList.add('hidden'); }
function saveLineModal() {
  const lid = state.selectedLine;
  if (!lid) return;
  const meta = state.lines.get(lid);
  if (!meta) return;
  pushHistory();
  if (!meta['properties:10']) meta['properties:10'] = {};
  if (!meta['properties:10']['betterquesting:10']) meta['properties:10']['betterquesting:10'] = {};
  const props = meta['properties:10']['betterquesting:10'];
  props['name:8'] = $('lName').value;
  props['desc:8'] = $('lDesc').value;
  const iconId = $('lIcon').value.trim();
  let icon = state.lineIconObj && state.lineIconObj['id:8'] === iconId
    ? cloneJson(state.lineIconObj)
    : { 'Count:3': 1, 'Damage:2': 0, 'OreDict:8': '', 'id:8': iconId || 'betterquesting:placeholder' };
  props['icon:10'] = icon;
  props['bg_image:8'] = $('lBg').value.trim();
  const bgSize = Number($('lBgSize').value);
  props['bg_size:3'] = Number.isFinite(bgSize) && bgSize > 0 ? bgSize : 256;
  props['isFolder:1'] = $('lFolder').checked ? 1 : 0;
  state.dirty = true;
  closeLineModal();
  renderLineList();
  renderPrereqEditor();
  draw();
  toast('Quest line updated');
}
function setEditorTab(name) {
  state.activeTab = name;
  document.querySelectorAll('#editorTabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('hidden', p.dataset.panel !== name));
}
function syncEditorPosition() {
  if (!state.selectedQuest) return;
  const e = (state.entries.get(state.selectedLine) || new Map()).get(state.selectedQuest);
  if (!e) return;
  if ($('fX')) $('fX').value = getNum(e, 'x:3');
  if ($('fY')) $('fY').value = getNum(e, 'y:3');
  if ($('fW')) $('fW').value = getNum(e, 'sizeX:3', 24);
  if ($('fH')) $('fH').value = getNum(e, 'sizeY:3', 24);
}
function nudgeSelected(dx, dy) {
  const ids = [...state.multiSelect];
  if (!ids.length) return;
  pushHistory();
  const em = state.entries.get(state.selectedLine) || new Map();
  for (const id of ids) {
    const e = em.get(id);
    if (!e) continue;
    e['x:3'] = getNum(e, 'x:3') + dx;
    e['y:3'] = getNum(e, 'y:3') + dy;
  }
  state.dirty = true;
  syncEditorPosition();
  scheduleDraw();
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
      renderItemRows(itemsWrap, itemsBox, renderTaskEditor, 'Required item');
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
  buildRichToolbars();
  buildColorPopover();
  attachRichEditor('fNameRich', 'fName', true);
  attachRichEditor('fDescRich', 'fDesc', false);
  if ($('autoColorBtn')) $('autoColorBtn').onclick = () => autoColorizeDescription($('fDescRich'));
  document.addEventListener('selectionchange', () => {
    const sel = window.getSelection();
    if (sel && sel.rangeCount) {
      const r = sel.getRangeAt(0);
      for (const id of ['fNameRich', 'fDescRich']) {
        const ed = $(id);
        if (ed && ed.contains(r.commonAncestorContainer)) ed._lastRange = r.cloneRange();
      }
    }
    if (state.activeRich) updateFormatButtons(state.activeRich);
  });
  document.addEventListener('click', (ev) => {
    const pop = $('colorPopover');
    if (!pop || pop.classList.contains('hidden')) return;
    if (pop.contains(ev.target)) return;
    if (ev.target && ev.target.closest && ev.target.closest('.format-btn[data-cmd="color"]')) return;
    closeColorPopover();
  });
  if ($('fIcon')) {
    $('fIcon').addEventListener('input', () => { state.questIconObj = null; });
    attachItemAutocomplete($('fIcon'), null, item => {
      state.questIconObj = { 'Count:3': 1, 'Damage:2': item.damage, 'OreDict:8': '', 'id:8': item.id };
    });
  }
  if ($('fIconPick')) $('fIconPick').onclick = () => openIconPicker(icon => {
    state.questIconObj = cloneJson(icon);
    $('fIcon').value = icon['id:8'];
  });
  if ($('addTaskBtn')) $('addTaskBtn').onclick = addTask;
  if ($('addRewardBtn')) $('addRewardBtn').onclick = addReward;
  if ($('addPrereqBtn')) $('addPrereqBtn').onclick = addPrereqFromSelect;
  document.querySelectorAll('#editorTabs button').forEach(b => {
    b.onclick = () => setEditorTab(b.dataset.tab);
  });
  // Icon picker modal
  if ($('pickerSearch')) $('pickerSearch').addEventListener('input', () => renderPickerGrid($('pickerSearch').value));
  if ($('pickerCancel')) $('pickerCancel').onclick = closeIconPicker;
  if ($('pickerCancelX')) $('pickerCancelX').onclick = closeIconPicker;
  // Line modal
  if ($('lineBtn')) $('lineBtn').onclick = openLineModal;
  if ($('lineCancel')) $('lineCancel').onclick = closeLineModal;
  if ($('lineCancelX')) $('lineCancelX').onclick = closeLineModal;
  if ($('lineSave')) $('lineSave').onclick = saveLineModal;
  if ($('lIcon')) {
    $('lIcon').addEventListener('input', () => { state.lineIconObj = null; });
    attachItemAutocomplete($('lIcon'), null, item => {
      state.lineIconObj = { 'Count:3': 1, 'Damage:2': item.damage, 'OreDict:8': '', 'id:8': item.id };
    });
  }
  if ($('lIconPick')) $('lIconPick').onclick = () => openIconPicker(icon => {
    state.lineIconObj = cloneJson(icon);
    $('lIcon').value = icon['id:8'];
  });
  // Designer toolbar
  document.querySelectorAll('.tool-btn').forEach(b => {
    b.onclick = () => setTool(b.dataset.tool);
  });
  if ($('snapSelect')) {
    $('snapSelect').value = String(state.snap);
    $('snapSelect').onchange = () => { state.snap = Math.max(1, Number($('snapSelect').value) || 1); scheduleDraw(); };
  }
  if ($('gridBtn')) {
    $('gridBtn').classList.toggle('active', state.showGrid);
    $('gridBtn').onclick = () => {
      state.showGrid = !state.showGrid;
      $('gridBtn').classList.toggle('active', state.showGrid);
      scheduleDraw();
    };
  }
  if ($('zoomInBtn')) $('zoomInBtn').onclick = () => zoomCanvas(1.2);
  if ($('zoomOutBtn')) $('zoomOutBtn').onclick = () => zoomCanvas(1 / 1.2);
  if ($('fitToolBtn')) $('fitToolBtn').onclick = () => { fitView(); scheduleDraw(); };
  if ($('undoBtn')) $('undoBtn').onclick = undo;
  if ($('redoBtn')) $('redoBtn').onclick = redo;
  updateHistoryButtons();
  updateToolHint();
}
function updateToolHint() {
  const hints = {
    select: 'Drag quests to move, drag empty space to pan, Shift-click to multi-select',
    new: 'Click canvas to place a new quest',
    scale: 'Drag a quest to resize, Shift constrains aspect ratio',
    link: 'Click a source quest, then a target quest, to toggle a prerequisite',
    copy: 'Click a quest or selection to duplicate it',
    delete: 'Click a quest or selection to delete it'
  };
  if ($('toolHint')) $('toolHint').textContent = hints[state.tool] || '';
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
  setRichEditor('fNameRich', $('fName').value);
  setRichEditor('fDescRich', $('fDesc').value);
  const ic = questProp(q, 'icon:10') || {};
  state.questIconObj = ic && typeof ic === 'object' ? cloneJson(ic) : null;
  $('fIcon').value = ic && typeof ic === 'object' ? (ic['id:8'] || '') : '';
  $('fX').value = getNum(e, 'x:3');
  $('fY').value = getNum(e, 'y:3');
  $('fW').value = getNum(e, 'sizeX:3', 24);
  $('fH').value = getNum(e, 'sizeY:3', 24);
  $('fVis').value = questProp(q, 'visibility:8', 'NORMAL');
  if ($('fLogic')) $('fLogic').value = questProp(q, 'questLogic:8', 'AND') === 'OR' ? 'OR' : 'AND';
  if ($('fTaskLogic')) $('fTaskLogic').value = questProp(q, 'taskLogic:8', 'AND') === 'OR' ? 'OR' : 'AND';
  if ($('fRepeat')) $('fRepeat').value = Number(questProp(q, 'repeatTime:3', -1));
  if ($('fMain')) $('fMain').checked = !!questProp(q, 'isMain:1', 0);
  if ($('fAutoClaim')) $('fAutoClaim').checked = !!questProp(q, 'autoClaim:1', 0);
  if ($('fSilent')) $('fSilent').checked = !!questProp(q, 'isSilent:1', 0);
  $('fRaw').value = stringifyLossless(q, 2);
  state.rawSnapshot = $('fRaw').value;
  state.editorTasks = cloneJson(q['tasks:9'] || {});
  state.editorRewards = cloneJson(q['rewards:9'] || {});
  state.editorPreReqs = cloneJson(q['preRequisites:9'] || {});
  renderTaskEditor();
  renderRewardEditor();
  renderPrereqEditor();
  scheduleDraw();
}
function applyEntity() {
  const qid = state.selectedQuest;
  if (!qid) return;
  const rawNow = $('fRaw').value;
  let q;
  try { q = parseLosslessJson(rawNow); } catch (e) { toast('Invalid quest JSON'); return; }
  pushHistory();
  if (rawNow === state.rawSnapshot) {
    q['tasks:9'] = normalizedTasks(state.editorTasks || {});
    q['rewards:9'] = normalizedRewards(state.editorRewards || {});
    q['preRequisites:9'] = cloneJson(state.editorPreReqs || {});
  } else {
    if (!q['tasks:9'] || typeof q['tasks:9'] !== 'object') q['tasks:9'] = {};
    if (!q['rewards:9'] || typeof q['rewards:9'] !== 'object') q['rewards:9'] = {};
    if (!q['preRequisites:9'] || typeof q['preRequisites:9'] !== 'object') q['preRequisites:9'] = {};
  }
  setQuestProp(q, 'name:8', $('fName').value);
  setQuestProp(q, 'desc:8', $('fDesc').value);
  setQuestProp(q, 'visibility:8', $('fVis').value);
  if ($('fLogic')) setQuestProp(q, 'questLogic:8', $('fLogic').value);
  if ($('fTaskLogic')) setQuestProp(q, 'taskLogic:8', $('fTaskLogic').value);
  if ($('fRepeat')) {
    const rep = Number($('fRepeat').value);
    setQuestProp(q, 'repeatTime:3', Number.isFinite(rep) ? rep : -1);
  }
  if ($('fMain')) setQuestProp(q, 'isMain:1', $('fMain').checked ? 1 : 0);
  if ($('fAutoClaim')) setQuestProp(q, 'autoClaim:1', $('fAutoClaim').checked ? 1 : 0);
  if ($('fSilent')) setQuestProp(q, 'isSilent:1', $('fSilent').checked ? 1 : 0);
  const iconIdVal = $('fIcon').value.trim();
  let icon;
  if (state.questIconObj && state.questIconObj['id:8'] === iconIdVal) {
    icon = cloneJson(state.questIconObj);
  } else {
    icon = questProp(q, 'icon:10');
    if (!icon || typeof icon !== 'object') icon = { 'Count:3': 1, 'Damage:2': 0, 'OreDict:8': '', 'id:8': iconIdVal };
    icon['id:8'] = iconIdVal;
  }
  setQuestProp(q, 'icon:10', icon);
  state.quests.set(qid, q);
  const e = (state.entries.get(state.selectedLine) || new Map()).get(qid) || {};
  e['x:3'] = Number($('fX').value) || 0;
  e['y:3'] = Number($('fY').value) || 0;
  e['sizeX:3'] = Math.max(12, Number($('fW').value) || 24);
  e['sizeY:3'] = Math.max(12, Number($('fH').value) || 24);
  state.entries.get(state.selectedLine).set(qid, e);
  state.dirty = true;
  const cleanRaw = stringifyLossless(q, 2);
  $('fRaw').value = cleanRaw;
  state.rawSnapshot = cleanRaw;
  state.editorTasks = cloneJson(q['tasks:9'] || {});
  state.editorRewards = cloneJson(q['rewards:9'] || {});
  state.editorPreReqs = cloneJson(q['preRequisites:9'] || {});
  $('editorTitle').textContent = questProp(q, 'name:8', 'Quest');
  renderTaskEditor();
  renderRewardEditor();
  renderPrereqEditor();
  renderLineList();
  scheduleDraw();
}
async function api(path, opts = {}) {
  const res = await fetch(path, Object.assign({ headers: { 'Content-Type': 'application/json', 'X-IQ-CSRF': '1' } }, opts));
  let data = null;
  try { data = parseLosslessJson(await res.text()); } catch (e) {}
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
  state.undoStack = [];
  state.redoStack = [];
  state.multiSelect = new Set();
  state.selectedQuest = null;
  state.linkSource = null;
  state.drag = null;
  $('editor').classList.add('hidden');
  updateHistoryButtons();
  $('meta').textContent = `working v${state.version} (${state.quests.size} quests, ${[...state.lines.keys()].filter(l => !isFolder(l)).length} lines)`;
  renderLineList();
  fitView();
  draw();
  setTimeout(() => ensureBaseAtlas(), 300);
}
async function saveWorking(publish) {
  if (!state.selectedLine) return;
  applyEntity();
  const doc = buildDoc();
  try {
    const data = await api('/api/v1/quests/edit', {
      method: 'POST',
      body: stringifyLossless({ base_version: state.version, message: publish ? 'dashboard publish' : 'dashboard edit', doc, publish: publish, channel: 'stable' })
    });
    state.version = data.version;
    state.dirty = false;
    $('meta').textContent = `working v${state.version} (${state.quests.size} quests)`;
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
function setDrawerOpen(open) {
  $('linesPanel').classList.toggle('open', open);
  $('drawerBackdrop').classList.toggle('hidden', !open);
}
$('menuBtn').onclick = () => { setDrawerOpen(!$('linesPanel').classList.contains('open')); };
$('drawerBackdrop').onclick = () => setDrawerOpen(false);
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
  state.hoverScreen = { x: mx, y: my };
  if (state.pointer.size === 2) {
    const pts = [...state.pointer.values()];
    state.pinch = { dist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y), zoom: state.view.zoom };
    state.drag = null;
    return;
  }
  const world = screenToWorld(mx, my);
  const hit = hitQuest(mx, my);
  const isPan = ev.button === 1 || ev.button === 2 || (ev.button === 0 && !hit && state.tool === 'select');
  if (isPan) {
    state.drag = { type: 'pan', startX: mx, startY: my, vx: state.view.x, vy: state.view.y, moved: false, button: ev.button };
    return;
  }
  if (ev.button !== 0) return;
  if (state.tool === 'new') {
    createQuestAt(world.x, world.y);
    return;
  }
  if (state.tool === 'link') {
    if (hit) handleLinkClick(hit);
    return;
  }
  if (state.tool === 'delete') {
    if (hit) {
      const ids = state.multiSelect.has(hit) ? [...state.multiSelect] : [hit];
      deleteQuests(ids);
    }
    return;
  }
  if (state.tool === 'copy') {
    if (hit) {
      const ids = state.multiSelect.has(hit) ? [...state.multiSelect] : [hit];
      duplicateQuests(ids);
    }
    return;
  }
  if (!hit) return;
  const multi = ev.shiftKey || ev.ctrlKey || ev.metaKey;
  if (state.tool === 'scale') {
    if (!state.multiSelect.has(hit)) setSelection([hit], hit);
    else { state.selectedQuest = hit; selectQuest(hit); }
    const e = (state.entries.get(state.selectedLine) || new Map()).get(hit);
    if (!e) return;
    state.drag = {
      type: 'resize', id: hit, startWorld: world,
      startW: getNum(e, 'sizeX:3', 24), startH: getNum(e, 'sizeY:3', 24),
      snapshot: snapshotData(), moved: false
    };
    scheduleDraw();
    return;
  }
  if (multi) {
    if (state.multiSelect.has(hit)) {
      state.multiSelect.delete(hit);
      if (state.selectedQuest === hit) {
        const next = [...state.multiSelect].pop() || null;
        if (next) selectQuest(next);
        else { state.selectedQuest = null; $('editor').classList.add('hidden'); }
      }
    } else {
      state.multiSelect.add(hit);
      state.selectedQuest = hit;
      selectQuest(hit);
    }
    scheduleDraw();
    return;
  }
  if (!state.multiSelect.has(hit)) setSelection([hit], hit);
  else {
    state.selectedQuest = hit;
    selectQuest(hit);
  }
  const offsets = new Map();
  const em = state.entries.get(state.selectedLine) || new Map();
  for (const id of state.multiSelect) {
    const e = em.get(id);
    if (e) offsets.set(id, { x: getNum(e, 'x:3'), y: getNum(e, 'y:3') });
  }
  state.drag = { type: 'move', anchor: hit, anchorWorld: world, offsets, snapshot: snapshotData(), moved: false };
});
canvas.addEventListener('pointermove', (ev) => {
  const rect = canvas.getBoundingClientRect();
  const mx = ev.clientX - rect.left, my = ev.clientY - rect.top;
  state.hoverScreen = { x: mx, y: my };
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
  const drag = state.drag;
  if (drag) {
    if (drag.type === 'pan') {
      const dx = mx - drag.startX, dy = my - drag.startY;
      if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
      if (drag.moved) {
        state.view.x = drag.vx + dx;
        state.view.y = drag.vy + dy;
        scheduleDraw();
      }
      return;
    }
    if (drag.type === 'move') {
      const world = screenToWorld(mx, my);
      const em = state.entries.get(state.selectedLine) || new Map();
      const dx = world.x - drag.anchorWorld.x, dy = world.y - drag.anchorWorld.y;
      if (Math.abs(dx) + Math.abs(dy) < 0.001) return;
      drag.moved = true;
      const anchorOff = drag.offsets.get(drag.anchor);
      if (!anchorOff) return;
      const nx = snapValue(anchorOff.x + dx), ny = snapValue(anchorOff.y + dy);
      const ddx = nx - anchorOff.x, ddy = ny - anchorOff.y;
      for (const [id, off] of drag.offsets) {
        const e = em.get(id);
        if (!e) continue;
        e['x:3'] = off.x + ddx;
        e['y:3'] = off.y + ddy;
      }
      state.dirty = true;
      syncEditorPosition();
      scheduleDraw();
      return;
    }
    if (drag.type === 'resize') {
      const world = screenToWorld(mx, my);
      const e = (state.entries.get(state.selectedLine) || new Map()).get(drag.id);
      if (!e) return;
      const dx = world.x - drag.startWorld.x, dy = world.y - drag.startWorld.y;
      if (Math.abs(dx) + Math.abs(dy) < 0.001) return;
      drag.moved = true;
      let nw = Math.max(12, snapValue(drag.startW + dx));
      let nh = Math.max(12, snapValue(drag.startH + dy));
      if (ev.shiftKey && drag.startW > 0 && drag.startH > 0) {
        const ratio = drag.startW / drag.startH;
        if (nw / nh > ratio) nh = Math.max(12, Math.round(nw / ratio));
        else nw = Math.max(12, Math.round(nh * ratio));
      }
      e['sizeX:3'] = nw;
      e['sizeY:3'] = nh;
      state.dirty = true;
      syncEditorPosition();
      scheduleDraw();
      return;
    }
  }
  const hit = hitQuest(mx, my);
  if (hit !== state.hoverQuest || (state.tool === 'link' && state.linkSource)) {
    state.hoverQuest = hit;
    scheduleDraw();
  }
});
function endPointer(ev) {
  const rect = canvas.getBoundingClientRect();
  state.hoverScreen = { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
  const drag = state.drag;
  if (drag) {
    if (drag.type === 'pan') {
      if (!drag.moved && drag.button === 0 && state.tool === 'select') setSelection([], null);
    } else if (drag.moved && (drag.type === 'move' || drag.type === 'resize')) {
      recordHistory(drag.snapshot);
      state.dirty = true;
      syncEditorPosition();
    }
    state.drag = null;
  }
  state.pointer.delete(ev.pointerId);
  if (state.pointer.size < 2) state.pinch = null;
  scheduleDraw();
}
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);
window.addEventListener('resize', () => { scheduleDraw(); });
window.addEventListener('keydown', (ev) => {
  const tag = (ev.target && ev.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || (ev.target && ev.target.isContentEditable)) return;
  const mod = ev.ctrlKey || ev.metaKey;
  const k = ev.key.toLowerCase();
  if (mod && k === 'z') { ev.preventDefault(); if (ev.shiftKey) redo(); else undo(); return; }
  if (mod && k === 'y') { ev.preventDefault(); redo(); return; }
  if (mod || ev.altKey) return;
  if (k === 'v') setTool('select');
  else if (k === 'n') setTool('new');
  else if (k === 's') setTool('scale');
  else if (k === 'l') setTool('link');
  else if (k === 'c') setTool('copy');
  else if (k === 'x') setTool('delete');
  else if (k === 'f') { fitView(); scheduleDraw(); }
  else if (k === 'g') {
    state.showGrid = !state.showGrid;
    if ($('gridBtn')) $('gridBtn').classList.toggle('active', state.showGrid);
    scheduleDraw();
  } else if (k === 'delete' || k === 'backspace') {
    if (state.multiSelect.size) deleteQuests([...state.multiSelect]);
  } else if (k === 'escape') {
    if (state.linkSource) { state.linkSource = null; scheduleDraw(); }
    else if (state.drag) { state.drag = null; scheduleDraw(); }
    else setSelection([], null);
  } else if (k === '+' || k === '=') { zoomCanvas(1.2); }
  else if (k === '-') { zoomCanvas(1 / 1.2); }
  else if (k.startsWith('arrow')) {
    if (state.multiSelect.size) {
      ev.preventDefault();
      const step = ev.shiftKey ? 1 : Math.max(1, state.snap);
      const dx = k === 'arrowleft' ? -step : k === 'arrowright' ? step : 0;
      const dy = k === 'arrowup' ? -step : k === 'arrowdown' ? step : 0;
      nudgeSelected(dx, dy);
    }
  }
});
window.addEventListener('scroll', () => closeAutocomplete(), true);
window.addEventListener('resize', () => closeAutocomplete());
setupEditor();
init();
