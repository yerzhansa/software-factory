// design-diff Figma extractor: body for the use_figma tool (read-only).
// Set NODE_ID (the frame of one screen, modal or drawer) and CAPTURE_ID (a label plus a random suffix) below,
// pass the whole file as `code`, then run save-capture.py --id <capture id> to write the capture file.
// Returns a compact capture (shared style table, empty fields left out) that save-capture.py expands
// into the format extract.js writes: CSS property names, px strings, rgba() colours.
const NODE_ID = '__NODE_ID__';
const CAPTURE_ID = '__CAPTURE_ID__';
const MAX_BYTES = 70000;

const root = await figma.getNodeByIdAsync(NODE_ID);
if (!root) throw new Error(`node ${NODE_ID} not found`);
let page = root;
while (page && page.type !== 'PAGE') page = page.parent;
if (page) await figma.setCurrentPageAsync(page);
const origin = root.absoluteBoundingBox;

const r1 = (n) => Math.round(n * 2) / 2;
const pxs = (n) => `${Math.round(n * 100) / 100}px`;
const rgba = (c, o = 1) => `rgba(${Math.round(c.r * 255)}, ${Math.round(c.g * 255)}, ${Math.round(c.b * 255)}, ${Math.round((c.a ?? 1) * o * 1000) / 1000})`;
const solid = (paints) => {
  if (!Array.isArray(paints)) return null;
  const p = [...paints].reverse().find((x) => x.visible !== false && x.type === 'SOLID');
  return p ? rgba(p.color, p.opacity ?? 1) : null;
};
const gradient = (paints) => Array.isArray(paints) && paints.some((x) => x.visible !== false && x.type.startsWith('GRADIENT'));
const image = (paints) => Array.isArray(paints) && paints.some((x) => x.visible !== false && x.type === 'IMAGE');
const WEIGHTS = { thin: 100, hairline: 100, 'extra light': 200, extralight: 200, 'ultra light': 200, light: 300,
  regular: 400, normal: 400, book: 400, medium: 500, 'semi bold': 600, semibold: 600, 'demi bold': 600,
  bold: 700, 'extra bold': 800, extrabold: 800, black: 900, heavy: 900 };
const weight = (style) => WEIGHTS[style.toLowerCase().replace(/italic/g, '').trim()] ?? 400;
const ICON_TYPES = new Set(['VECTOR', 'BOOLEAN_OPERATION', 'STAR', 'POLYGON', 'LINE', 'ELLIPSE']);
const CONTROL_RE = /button|btn|input|text ?field|select|dropdown|combo|checkbox|radio|toggle|switch|\btab\b|link|chip/i;
const roleOf = (name) => {
  const n = name.toLowerCase();
  if (/checkbox/.test(n)) return 'checkbox';
  if (/radio/.test(n)) return 'radio';
  if (/toggle|switch/.test(n)) return 'switch';
  if (/select|dropdown|combobox/.test(n)) return 'combobox';
  if (/input|field/.test(n)) return 'textbox';
  if (/\btab\b/.test(n)) return 'tab';
  if (/link/.test(n)) return 'link';
  return 'button';
};

function isIcon(node) {
  if (ICON_TYPES.has(node.type)) return node.width <= 48 && node.height <= 48;
  if (!('children' in node) || node.width > 48 || node.height > 48) return false;
  if (/icon|ic[-_/]/i.test(node.name)) return true;
  const kids = node.findAll ? node.findAll(() => true) : [];
  return kids.length > 0 && kids.every((k) => ICON_TYPES.has(k.type) || k.type === 'GROUP' || k.type === 'FRAME');
}

function iconPaint(node) {
  const shapes = 'findAll' in node ? [node, ...node.findAll((k) => ICON_TYPES.has(k.type))] : [node];
  for (const s of shapes) {
    const stroke = 'strokes' in s ? solid(s.strokes) : null;
    if (stroke) return { stroke, fill: 'none' };
    const fill = 'fills' in s ? solid(s.fills) : null;
    if (fill) return { fill, stroke: 'none' };
  }
  return {};
}

function textStyles(node) {
  const seg = node.getStyledTextSegments(['fontName', 'fontSize', 'fills', 'lineHeight', 'letterSpacing',
    'textCase', 'textDecoration'])[0];
  const fs = seg.fontSize;
  const s = {
    'font-family': seg.fontName.family, 'font-size': pxs(fs), 'font-weight': String(weight(seg.fontName.style)),
    'font-style': /italic/i.test(seg.fontName.style) ? 'italic' : 'normal', color: solid(seg.fills) || 'rgba(0, 0, 0, 1)',
  };
  const lh = seg.lineHeight;
  s['line-height'] = lh.unit === 'PIXELS' ? pxs(lh.value) : lh.unit === 'PERCENT' ? pxs((fs * lh.value) / 100) : 'normal';
  const ls = seg.letterSpacing;
  s['letter-spacing'] = ls.unit === 'PIXELS' ? pxs(ls.value) : pxs((fs * ls.value) / 100);
  s['text-transform'] = { UPPER: 'uppercase', LOWER: 'lowercase', TITLE: 'capitalize' }[seg.textCase] || 'none';
  s['text-decoration-line'] = { UNDERLINE: 'underline', STRIKETHROUGH: 'line-through' }[seg.textDecoration] || 'none';
  s['text-align'] = { CENTER: 'center', RIGHT: 'right', JUSTIFIED: 'justify' }[node.textAlignHorizontal] || 'left';
  if (node.textTruncation === 'ENDING') s['text-overflow'] = 'ellipsis';
  if (node.maxLines && node.maxLines > 1) s['-webkit-line-clamp'] = String(node.maxLines);
  return { styles: s, lineBox: lh.unit === 'AUTO' ? r1(fs * 1.21) : null };
}

function boxStyles(node, s) {
  if ('fills' in node) {
    const bg = solid(node.fills);
    if (bg) s['background-color'] = bg;
    if (gradient(node.fills)) s['background-image'] = 'linear-gradient(figma)';
    else if (image(node.fills)) s['background-image'] = 'url(figma-image)';
  }
  if ('strokes' in node && solid(node.strokes)) {
    const c = solid(node.strokes);
    const ind = 'strokeTopWeight' in node && typeof node.strokeTopWeight === 'number';
    const w = { top: ind ? node.strokeTopWeight : node.strokeWeight, right: ind ? node.strokeRightWeight : node.strokeWeight,
      bottom: ind ? node.strokeBottomWeight : node.strokeWeight, left: ind ? node.strokeLeftWeight : node.strokeWeight };
    const dashed = Array.isArray(node.dashPattern) && node.dashPattern.length > 0;
    for (const side of ['top', 'right', 'bottom', 'left']) {
      if (typeof w[side] !== 'number' || w[side] <= 0) continue;
      s[`border-${side}-width`] = pxs(w[side]);
      s[`border-${side}-style`] = dashed ? 'dashed' : 'solid';
      s[`border-${side}-color`] = c;
    }
  }
  if ('topLeftRadius' in node) {
    for (const [k, v] of [['top-left', node.topLeftRadius], ['top-right', node.topRightRadius],
      ['bottom-right', node.bottomRightRadius], ['bottom-left', node.bottomLeftRadius]]) {
      if (v) s[`border-${k}-radius`] = pxs(v);
    }
  } else if ('cornerRadius' in node && typeof node.cornerRadius === 'number' && node.cornerRadius) {
    for (const k of ['top-left', 'top-right', 'bottom-right', 'bottom-left']) s[`border-${k}-radius`] = pxs(node.cornerRadius);
  }
  if ('effects' in node) {
    const shadows = node.effects.filter((e) => e.visible !== false && (e.type === 'DROP_SHADOW' || e.type === 'INNER_SHADOW'))
      .map((e) => `${rgba(e.color)} ${pxs(e.offset.x)} ${pxs(e.offset.y)} ${pxs(e.radius)} ${pxs(e.spread || 0)}${e.type === 'INNER_SHADOW' ? ' inset' : ''}`);
    if (shadows.length) s['box-shadow'] = shadows.join(', ');
  }
  if ('opacity' in node && node.opacity < 1) s.opacity = String(Math.round(node.opacity * 100) / 100);
  if ('clipsContent' in node && node.clipsContent) { s['overflow-x'] = 'hidden'; s['overflow-y'] = 'hidden'; }
}

function layoutStyles(node, s) {
  if (!('layoutMode' in node) || node.layoutMode === 'NONE' || node.layoutMode === 'GRID') return false;
  const row = node.layoutMode === 'HORIZONTAL';
  s.display = 'flex';
  s['flex-direction'] = row ? 'row' : 'column';
  if (node.layoutWrap === 'WRAP') s['flex-wrap'] = 'wrap';
  const set = (k, v) => { if (v) s[k] = pxs(v); };
  set('padding-top', node.paddingTop); set('padding-right', node.paddingRight);
  set('padding-bottom', node.paddingBottom); set('padding-left', node.paddingLeft);
  set(row ? 'column-gap' : 'row-gap', node.primaryAxisAlignItems === 'SPACE_BETWEEN' ? 0 : node.itemSpacing);
  const justify = { CENTER: 'center', MAX: 'flex-end', SPACE_BETWEEN: 'space-between' }[node.primaryAxisAlignItems];
  if (justify) s['justify-content'] = justify;
  if (node.layoutWrap === 'WRAP') set(row ? 'row-gap' : 'column-gap', node.counterAxisSpacing ?? 0);
  return true;
}

const hasPaint = (s) => s['background-color'] || s['background-image'] || s['box-shadow'] || s['border-top-width'] ||
  s['border-right-width'] || s['border-bottom-width'] || s['border-left-width'];

const nodes = [];
function textOf(node) {
  if (node.type === 'TEXT') return node.characters;
  if (!('findAll' in node)) return '';
  return node.findAll((k) => k.type === 'TEXT' && k.visible).map((k) => k.characters).join(' ');
}

const overlaps = (r, c) => r.x < c.x + c.w && c.x < r.x + r.w && r.y < c.y + c.h && c.y < r.y + r.h;
const intersect = (r, c) => {
  const x = Math.max(r.x, c.x); const y = Math.max(r.y, c.y);
  return { x, y, w: Math.min(r.x + r.w, c.x + c.w) - x, h: Math.min(r.y + r.h, c.y + c.h) - y };
};

function visit(node, parentId, depth, clip) {
  if (node.visible === false || ('opacity' in node && node.opacity === 0)) return;
  const bb = node.absoluteBoundingBox;
  if (!bb) return;
  const rect = { x: r1(bb.x - origin.x), y: r1(bb.y - origin.y), w: r1(bb.width), h: r1(bb.height) };
  if (!overlaps(rect, clip)) return;
  const inner = 'clipsContent' in node && node.clipsContent ? intersect(rect, clip) : clip;
  const styles = {};
  const kinds = [];
  let text = '';
  let lineBox = null;
  const icon = depth > 0 && isIcon(node);
  if (node.type === 'TEXT') {
    const t = textStyles(node);
    Object.assign(styles, t.styles);
    lineBox = t.lineBox;
    text = node.characters.replace(/\s+/g, ' ').trim().slice(0, 160);
    if (text) kinds.push('text');
  } else if (icon) {
    kinds.push('icon');
    Object.assign(styles, iconPaint(node));
  } else {
    boxStyles(node, styles);
    if (hasPaint(styles)) kinds.push('box');
    const isLayout = layoutStyles(node, styles);
    if (/INSTANCE|COMPONENT|FRAME/.test(node.type) && CONTROL_RE.test(node.name) && depth > 0) kinds.push('control');
    if (!kinds.length && (isLayout || depth === 0)) kinds.push('layout');
    if (image(node.fills)) kinds.push(rect.w <= 48 && rect.h <= 48 ? 'icon' : 'image');
  }
  let myId = parentId;
  if (kinds.length && rect.w > 0 && rect.h > 0) {
    myId = nodes.length;
    const control = kinds.includes('control');
    const full = control || kinds.includes('box') ? textOf(node).replace(/\s+/g, ' ').trim().slice(0, 160) : '';
    const n = { id: myId, parent: parentId, tag: node.type.toLowerCase(), kinds, rect, styles, cls: node.name.slice(0, 60) };
    if (control) { n.role = roleOf(node.name); n.name = full.slice(0, 120); }
    if (text) n.text = text;
    if (full) n.fullText = full;
    if (lineBox) n.lineBox = lineBox;
    if (!node.id.startsWith('I')) n.figmaId = node.id;
    nodes.push(n);
  }
  if (icon || node.type === 'TEXT' || !('children' in node)) return;
  for (const child of node.children) visit(child, myId, depth + 1, inner);
}
visit(root, -1, 0, { x: -1e6, y: -1e6, w: 2e6, h: 2e6 });

const rb = root.absoluteRenderBounds || origin;
const table = [];
const seen = new Map();
const SAME_AS_DEFAULT = { 'text-transform': 'none', 'text-decoration-line': 'none', 'font-style': 'normal',
  'letter-spacing': '0px', 'text-align': 'left' };
for (const n of nodes) {
  for (const [k, v] of Object.entries(SAME_AS_DEFAULT)) if (n.styles[k] === v) delete n.styles[k];
  delete n.styles['text-align'];
  const key = JSON.stringify(n.styles);
  if (!seen.has(key)) { seen.set(key, table.length); table.push(n.styles); }
  n.styles = seen.get(key);
  if (n.cls === n.text) delete n.cls;
}
const capture = {
  version: 1, compact: true, captureId: CAPTURE_ID, label: CAPTURE_ID, styleTable: table,
  meta: {
    url: `figma://${figma.fileKey || 'file'}/${root.id}`, title: root.name,
    viewport: { w: r1(origin.width), h: r1(origin.height) }, dpr: 1,
    scope: { requested: NODE_ID, tag: root.type.toLowerCase(), role: '', id: root.id, testid: '', heading: root.name,
      rect: { x: 0, y: 0, w: r1(origin.width), h: r1(origin.height) } },
    fonts: [], capturedAt: new Date().toISOString(), truncated: false, source: 'figma',
    pngRect: { x: r1(rb.x - origin.x), y: r1(rb.y - origin.y), w: r1(rb.width), h: r1(rb.height) },
  },
  cssVars: {},
  nodes,
};
const json = JSON.stringify(capture);
if (json.length > MAX_BYTES) {
  throw new Error(`capture is ${json.length} bytes (${nodes.length} elements); pick a smaller frame: one screen, modal or drawer`);
}
return capture;
