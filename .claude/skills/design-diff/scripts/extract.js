// design-diff extractor: measures every visible element inside a scope (page, modal, drawer).
// It installs window.__designDiff = { run, scopes, part } and works two ways:
//   import:  await import('http://127.0.0.1:8777/extract.js?v=1'); await window.__designDiff.run({ label: 'impl-default' })
//            (run POSTs the capture to receiver.py)
//   pasted:  send this whole file as the script, then window.__designDiff.run({ label, post: false })
//            returns { captureId, parts }; return window.__designDiff.part(i) for each part and
//            save-capture.py joins them from the transcript. For pages whose CSP blocks 127.0.0.1.
// scopes() lists open dialogs and drawers; run({ scope: '<css selector>' }) pins one.

(() => {
const PROPS = [
  // typography
  'font-family', 'font-size', 'font-weight', 'font-style', 'line-height', 'letter-spacing',
  'text-transform', 'text-decoration-line', 'text-align', 'color', 'white-space', 'text-overflow',
  '-webkit-line-clamp', 'vertical-align',
  // box
  'background-color', 'background-image', 'opacity', 'box-shadow',
  'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
  'border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style',
  'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
  'border-top-left-radius', 'border-top-right-radius', 'border-bottom-right-radius', 'border-bottom-left-radius',
  'outline-style', 'outline-width', 'outline-color', 'outline-offset',
  // spacing and layout
  'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'display', 'flex-direction', 'flex-wrap', 'align-items', 'justify-content', 'row-gap', 'column-gap',
  'grid-template-columns', 'position', 'overflow-x', 'overflow-y', 'z-index',
  'min-width', 'max-width', 'min-height', 'max-height',
  // icons and interaction
  'fill', 'stroke', 'stroke-width', 'cursor', 'pointer-events', 'transition-duration',
];

// Same table as DEFAULTS in compare.py: values equal to these are left out of a compact capture.
const DEFAULTS = {"font-family":"","font-size":"16px","font-weight":"400","font-style":"normal","line-height":"normal","letter-spacing":"normal","text-transform":"none","text-decoration-line":"none","text-align":"left","color":"rgba(0, 0, 0, 1)","white-space":"normal","text-overflow":"clip","-webkit-line-clamp":"none","vertical-align":"baseline","background-color":"rgba(0, 0, 0, 0)","background-image":"none","opacity":"1","box-shadow":"none","outline-style":"none","outline-width":"0px","outline-color":"rgba(0, 0, 0, 1)","outline-offset":"0px","display":"block","flex-direction":"row","flex-wrap":"nowrap","align-items":"normal","justify-content":"normal","row-gap":"normal","column-gap":"normal","grid-template-columns":"none","position":"static","overflow-x":"visible","overflow-y":"visible","z-index":"auto","min-width":"auto","max-width":"none","min-height":"auto","max-height":"none","fill":"none","stroke":"none","stroke-width":"1px","cursor":"auto","pointer-events":"auto","transition-duration":"0s","border-top-width":"0px","border-top-style":"none","border-top-color":"rgba(0, 0, 0, 1)","border-right-width":"0px","border-right-style":"none","border-right-color":"rgba(0, 0, 0, 1)","border-bottom-width":"0px","border-bottom-style":"none","border-bottom-color":"rgba(0, 0, 0, 1)","border-left-width":"0px","border-left-style":"none","border-left-color":"rgba(0, 0, 0, 1)","border-top-left-radius":"0px","border-top-right-radius":"0px","border-bottom-right-radius":"0px","border-bottom-left-radius":"0px","padding-top":"0px","padding-right":"0px","padding-bottom":"0px","padding-left":"0px","margin-top":"0px","margin-right":"0px","margin-bottom":"0px","margin-left":"0px"};

const CONTROL_TAGS = new Set(['BUTTON', 'A', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY']);
const CONTROL_ROLES = new Set(['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'combobox', 'textbox',
  'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'slider', 'spinbutton', 'searchbox']);
const SCOPE_SELECTOR = '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open]';

const COLOR_PROPS = new Set(['color', 'background-color', 'border-top-color', 'border-right-color', 'border-bottom-color',
  'border-left-color', 'outline-color', 'fill', 'stroke', 'box-shadow', 'background-image']);
const COLOR_FN = /(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([^()]*\)|#[0-9a-fA-F]{3,8}\b|\btransparent\b/gi;
const colorCache = new Map();
let colorCtx;

// Every colour becomes sRGB rgba() so lab()/oklch() from Tailwind v4 compare with hex from a prototype.
function toRgba(c) {
  if (colorCache.has(c)) return colorCache.get(c);
  colorCtx ||= Object.assign(document.createElement('canvas'), { width: 1, height: 1 })
    .getContext('2d', { willReadFrequently: true });
  colorCtx.clearRect(0, 0, 1, 1);
  colorCtx.fillStyle = '#000';
  colorCtx.fillStyle = c;
  colorCtx.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = colorCtx.getImageData(0, 0, 1, 1).data;
  const out = `rgba(${r}, ${g}, ${b}, ${Math.round((a / 255) * 1000) / 1000})`;
  colorCache.set(c, out);
  return out;
}

const normColors = (v) => (v ? v.replace(COLOR_FN, (m) => toRgba(m)) : v);

const round = (n) => Math.round(n * 2) / 2;
const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();

function implicitRole(el) {
  const tag = el.tagName;
  if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
  if (tag === 'A' && el.hasAttribute('href')) return 'link';
  if (tag === 'SELECT') return 'combobox';
  if (tag === 'TEXTAREA') return 'textbox';
  if (tag === 'INPUT') {
    const t = (el.type || 'text').toLowerCase();
    if (t === 'checkbox' || t === 'radio') return t;
    if (t === 'button' || t === 'submit' || t === 'reset') return 'button';
    if (t === 'range') return 'slider';
    return 'textbox';
  }
  if (/^H[1-6]$/.test(tag)) return 'heading';
  if (tag === 'TH') return 'columnheader';
  if (tag === 'TD') return 'cell';
  if (tag === 'IMG') return 'img';
  return '';
}

function accessibleName(el) {
  const label = el.getAttribute('aria-label');
  if (label) return norm(label);
  const by = el.getAttribute('aria-labelledby');
  if (by) {
    const t = by.split(/\s+/).map((id) => document.getElementById(id)?.innerText || '').join(' ');
    if (norm(t)) return norm(t);
  }
  return norm(el.getAttribute('title') || el.getAttribute('alt') || el.getAttribute('placeholder') || '');
}

function ownTextNodes(el) {
  return [...el.childNodes].filter((n) => n.nodeType === 3 && norm(n.textContent));
}

function inkRect(nodes, origin) {
  const range = document.createRange();
  let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
  for (const n of nodes) {
    range.selectNodeContents(n);
    for (const rc of range.getClientRects()) {
      if (!rc.width && !rc.height) continue;
      l = Math.min(l, rc.left); t = Math.min(t, rc.top); r = Math.max(r, rc.right); b = Math.max(b, rc.bottom);
    }
  }
  if (l === Infinity) return null;
  return { x: round(l - origin.left), y: round(t - origin.top), w: round(r - l), h: round(b - t) };
}

// Height of one rendered line: resolves line-height: normal to the px the font really uses.
function lineBox(nodes) {
  const range = document.createRange();
  range.selectNodeContents(nodes[0]);
  const rc = [...range.getClientRects()].find((x) => x.height > 0);
  return rc ? round(rc.height) : null;
}

function pseudo(el, which) {
  const cs = getComputedStyle(el, which);
  const content = cs.content;
  if (!content || content === 'none' || content === 'normal' || cs.display === 'none') return null;
  return {
    content: content.slice(0, 40), color: normColors(cs.color), 'font-size': cs.fontSize, 'font-weight': cs.fontWeight,
    'background-color': normColors(cs.backgroundColor), width: cs.width, height: cs.height,
    'margin-left': cs.marginLeft, 'margin-right': cs.marginRight,
  };
}

function hasPaint(cs) {
  const bg = cs.backgroundColor;
  const bgVisible = bg && !/rgba\(.*,\s*0\)$/.test(bg) && bg !== 'transparent';
  const border = ['Top', 'Right', 'Bottom', 'Left'].some((s) =>
    parseFloat(cs[`border${s}Width`]) > 0 && cs[`border${s}Style`] !== 'none' && !/rgba\(.*,\s*0\)$/.test(cs[`border${s}Color`]));
  return bgVisible || border || cs.boxShadow !== 'none' || cs.backgroundImage !== 'none' || cs.outlineStyle !== 'none';
}

function visibleChildren(el) {
  let n = 0;
  for (const c of el.children) {
    const r = c.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) n += 1;
  }
  return n;
}

function states(el) {
  const s = {};
  const attrs = ['aria-expanded', 'aria-selected', 'aria-checked', 'aria-current', 'aria-invalid', 'aria-disabled',
    'aria-pressed', 'data-state', 'data-disabled'];
  for (const a of attrs) if (el.hasAttribute(a)) s[a] = el.getAttribute(a);
  if (el.disabled) s.disabled = true;
  if (el.required) s.required = true;
  if (el.readOnly) s.readonly = true;
  if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') {
    if (el.type === 'checkbox' || el.type === 'radio') s.checked = el.checked;
    else if (el.type !== 'password' && el.type !== 'hidden') s.value = String(el.value || '').slice(0, 80);
    if (el.placeholder) s.placeholder = el.placeholder;
  }
  return s;
}

function collectTokens() {
  const names = new Set();
  for (const sheet of document.styleSheets) {
    let rules;
    try { rules = sheet.cssRules; } catch { continue; }
    const walk = (list) => {
      for (const rule of list) {
        if (rule.cssRules && !rule.style) { walk(rule.cssRules); continue; }
        if (!rule.style || !rule.selectorText) continue;
        if (!/(^|,|\s):root|(^|,\s*)html\b|\[data-theme/.test(rule.selectorText)) continue;
        for (let i = 0; i < rule.style.length; i += 1) {
          const p = rule.style[i];
          if (p.startsWith('--')) names.add(p);
        }
      }
    };
    walk(rules);
    if (names.size > 4000) break;
  }
  const rootCs = getComputedStyle(document.documentElement);
  const out = {};
  for (const n of names) {
    const v = rootCs.getPropertyValue(n).trim();
    out[n] = /^(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(|^#[0-9a-f]{3,8}$/i.test(v) ? toRgba(v) : v;
  }
  return out;
}

function isVisibleScope(el) {
  const r = el.getBoundingClientRect();
  const cs = getComputedStyle(el);
  return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && cs.opacity !== '0';
}

function describeScope(el) {
  const r = el.getBoundingClientRect();
  const heading = el.querySelector('h1,h2,h3,h4,[role="heading"]');
  return {
    tag: el.tagName.toLowerCase(), role: el.getAttribute('role') || '', id: el.id || '',
    testid: el.getAttribute('data-testid') || '',
    heading: norm(heading?.innerText || accessibleName(el)).slice(0, 80),
    rect: { x: round(r.left), y: round(r.top), w: round(r.width), h: round(r.height) },
  };
}

function scopes() {
  return [...document.querySelectorAll(SCOPE_SELECTOR)].filter(isVisibleScope).map(describeScope);
}

function resolveScope(scope) {
  if (scope instanceof Element) return scope;
  if (scope && scope !== 'auto' && scope !== 'page') {
    const el = document.querySelector(scope);
    if (!el) throw new Error(`scope not found: ${scope}`);
    return el;
  }
  if (scope === 'page') return document.body;
  const open = [...document.querySelectorAll(SCOPE_SELECTOR)].filter(isVisibleScope);
  if (!open.length) return document.body;
  // The topmost open overlay: highest stacking z-index, then last in DOM order.
  const z = (el) => {
    let best = 0;
    for (let n = el; n && n !== document.body; n = n.parentElement) {
      const v = parseInt(getComputedStyle(n).zIndex, 10);
      if (!Number.isNaN(v)) best = Math.max(best, v);
    }
    return best;
  };
  return open.reduce((a, b) => (z(b) >= z(a) ? b : a));
}

async function run(opts = {}) {
  const { label = 'capture', scope = 'auto', post = 'http://127.0.0.1:8777', maxNodes = 6000, settleMs = 400 } = opts;
  // post: false returns a compact capture instead of sending it, for pages whose CSP blocks 127.0.0.1.
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(label)) throw new Error('label: letters, digits, . _ - only');
  await document.fonts.ready;
  await new Promise((r) => setTimeout(r, settleMs));
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

  const root = resolveScope(scope);
  const origin = root.getBoundingClientRect();
  const nodes = [];
  const idOf = new Map();
  let truncated = false;

  const visit = (el, parentId, depth) => {
    if (nodes.length >= maxNodes) { truncated = true; return; }
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.opacity === '0') return;
    const r = el.getBoundingClientRect();
    const tag = el.tagName;
    const role = el.getAttribute('role') || implicitRole(el);
    const texts = ownTextNodes(el);
    const kinds = [];
    const isSvg = tag.toLowerCase() === 'svg';
    if (texts.length) kinds.push('text');
    if (CONTROL_TAGS.has(tag) || CONTROL_ROLES.has(role)) kinds.push('control');
    if (isSvg || (tag === 'IMG' && r.width <= 48 && r.height <= 48)) kinds.push('icon');
    else if (tag === 'IMG') kinds.push('image');
    if (hasPaint(cs)) kinds.push('box');
    const isLayout = /flex|grid/.test(cs.display) && visibleChildren(el) >= 2;
    if (!kinds.length && (isLayout || depth === 0)) kinds.push('layout');
    const before = pseudo(el, '::before');
    const after = pseudo(el, '::after');
    const srOnly = r.width <= 1 || r.height <= 1 || /inset\(50%\)|rect\(0(px)?,? 0/.test(`${cs.clipPath} ${cs.clip}`);
    const visible = cs.visibility !== 'hidden' && r.width > 0 && r.height > 0 && !srOnly;

    let myId = parentId;
    if ((visible || depth === 0) && (kinds.length || before || after)) {
      myId = nodes.length;
      const styles = {};
      for (const p of PROPS) {
        const v = cs.getPropertyValue(p);
        styles[p] = COLOR_PROPS.has(p) ? normColors(v) : v;
      }
      const node = {
        id: myId, parent: parentId, depth, tag: tag.toLowerCase(), role, kinds,
        name: accessibleName(el).slice(0, 120),
        text: norm(texts.map((t) => t.textContent).join(' ')).slice(0, 160),
        fullText: (kinds.includes('control') || kinds.includes('box')) ? norm(el.innerText || '').slice(0, 160) : '',
        testid: el.getAttribute('data-testid') || '',
        cls: (typeof el.className === 'string' ? el.className : '').slice(0, 160),
        rect: { x: round(r.left - origin.left), y: round(r.top - origin.top), w: round(r.width), h: round(r.height) },
        ink: texts.length ? inkRect(texts, origin) : null,
        lineBox: texts.length ? lineBox(texts) : null,
        styles, states: states(el),
      };
      if (el.placeholder && !el.value) {
        const ps = getComputedStyle(el, '::placeholder');
        node.placeholderStyle = { color: normColors(ps.color), 'font-size': ps.fontSize, 'font-weight': ps.fontWeight,
          'font-family': ps.fontFamily, 'line-height': ps.lineHeight, 'letter-spacing': ps.letterSpacing };
      }
      if (before) node.before = before;
      if (after) node.after = after;
      nodes.push(node);
      idOf.set(el, myId);
    }
    if (isSvg) return;
    for (const child of el.children) visit(child, myId, depth + 1);
    if (el.shadowRoot) for (const child of el.shadowRoot.children) visit(child, myId, depth + 1);
  };
  visit(root, -1, 0);

  const capture = {
    version: 1, label,
    meta: {
      url: location.origin + location.pathname, title: document.title,
      viewport: { w: innerWidth, h: innerHeight }, dpr: devicePixelRatio,
      scope: { requested: scope, ...describeScope(root) },
      fonts: [...new Set([...document.fonts].filter((f) => f.status === 'loaded').map((f) => `${f.family.replace(/"/g, '')} ${f.weight}`))],
      capturedAt: new Date().toISOString(), truncated,
    },
    cssVars: collectTokens(),
    nodes,
  };
  if (post === false) return compact(capture);
  const res = await fetch(`${post}/save?name=${label}.json`, { method: 'POST', body: JSON.stringify(capture) });
  if (!res.ok) throw new Error(`receiver refused: ${res.status}`);
  const kindsCount = {};
  for (const n of nodes) for (const k of n.kinds) kindsCount[k] = (kindsCount[k] || 0) + 1;
  return { saved: await res.text(), nodes: nodes.length, kinds: kindsCount, truncated, scope: capture.meta.scope,
    viewport: capture.meta.viewport, dpr: devicePixelRatio, cssVars: Object.keys(capture.cssVars).length };
}

// Properties compare.py reads; a compact capture keeps only these, and only where they apply.
const TEXT_PROPS = ['font-family', 'font-size', 'font-weight', 'font-style', 'line-height', 'letter-spacing',
  'text-transform', 'text-decoration-line', 'color', 'text-overflow', '-webkit-line-clamp'];
const BOX_PROPS = ['background-color', 'background-image', 'opacity', 'box-shadow',
  ...['top', 'right', 'bottom', 'left'].flatMap((side) => [`border-${side}-width`, `border-${side}-style`, `border-${side}-color`]),
  'border-top-left-radius', 'border-top-right-radius', 'border-bottom-right-radius', 'border-bottom-left-radius'];
const LAYOUT_PROPS = ['display', 'flex-direction', 'flex-wrap', 'justify-content', 'row-gap', 'column-gap',
  'padding-top', 'padding-right', 'padding-bottom', 'padding-left'];
const PART = 36000;

function compact(capture) {
  const table = [];
  const seen = new Map();
  for (const n of capture.nodes) {
    const k = new Set(n.kinds);
    const keep = [...LAYOUT_PROPS, ...BOX_PROPS];
    if (k.has('text') || k.has('control')) keep.push(...TEXT_PROPS);
    if (k.has('icon')) keep.push('fill', 'stroke', 'color');
    if (k.has('control')) keep.push('cursor');
    const styles = {};
    for (const p of keep) if (n.styles[p] !== undefined && DEFAULTS[p] !== n.styles[p]) styles[p] = n.styles[p];
    for (const side of ['top', 'right', 'bottom', 'left']) {
      if (!styles[`border-${side}-width`]) { delete styles[`border-${side}-style`]; delete styles[`border-${side}-color`]; }
    }
    const key = JSON.stringify(styles);
    if (!seen.has(key)) { seen.set(key, table.length); table.push(styles); }
    n.styles = seen.get(key);
    delete n.depth;
    for (const f of ['name', 'text', 'fullText', 'testid', 'role', 'cls']) if (!n[f]) delete n[f];
    for (const f of ['ink', 'lineBox']) if (n[f] == null) delete n[f];
    if (n.states && !Object.keys(n.states).length) delete n.states;
    if (n.cls) n.cls = n.cls.slice(0, 40);
  }
  const used = JSON.stringify(table);
  const cssVars = Object.fromEntries(Object.entries(capture.cssVars).filter(([, v]) => v && used.includes(v)));
  const head = { version: 1, compact: true, captureId: capture.label, label: capture.label, meta: capture.meta, cssVars,
    styleTable: table };
  // The browser tool prints results as indented JSON, cuts them at 50 KB and hides long strings,
  // so the capture comes back as several small objects.
  const parts = [];
  let cur = [];
  let size = JSON.stringify(head, null, 4).length;
  for (const n of capture.nodes) {
    const s = JSON.stringify(n, null, 6).length;
    if (cur.length && size + s > PART) { parts.push(cur); cur = []; size = 0; }
    cur.push(n);
    size += s;
  }
  parts.push(cur);
  window.__ddCapture = { id: capture.label, head, parts };
  return { captureId: capture.label, parts: parts.length, next: 'return window.__designDiff.part(i) for each i' };
}

// One slice of the last compact capture; save-capture.py joins the slices from the transcript.
function part(i) {
  const { id, head, parts } = window.__ddCapture;
  return { DDPART: id, i, n: parts.length, ...(i === 0 ? head : {}), nodes: parts[i] };
}

window.__designDiff = { run, scopes, part };
})();
