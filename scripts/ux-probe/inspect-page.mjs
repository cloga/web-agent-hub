// Runs inside the browser; keep this function self-contained for page.evaluate.
export function inspectPage() {
  const findings = [];
  const metrics = { controls: 0, textSamples: 0, contrastUnverified: 0 };
  const identify = (el) => el.id ? `#${el.id}` : `${el.tagName.toLowerCase()}${[...el.classList].slice(0, 2).map((c) => `.${c}`).join('')}`;
  const add = (code, severity, el, message, details = {}) =>
    findings.push({ category: code === 'low-contrast' ? 'contrast' : code === 'internal-code' ? 'content' : 'layout',
      code, severity, selector: el ? identify(el) : 'html', message, details });
  const rect = (el) => el.getBoundingClientRect();
  function painted(el) {
    const b = rect(el);
    if (b.width < 2 || b.height < 2) return false;
    for (let node = el; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility !== 'visible' || Number(style.opacity) === 0 || node.hidden) return false;
    }
    return true;
  }
  function visibleBox(el) {
    let box = rect(el);
    if (box.width < 2 || box.height < 2) return null;
    let left = Math.max(0, box.left), right = Math.min(innerWidth, box.right);
    let top = Math.max(0, box.top), bottom = Math.min(innerHeight, box.bottom);
    for (let node = el; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility !== 'visible' || Number(style.opacity) === 0 || node.hidden) return null;
      if (node !== el) {
        box = rect(node);
        if (/(hidden|clip|auto|scroll)/.test(style.overflowX)) {
          left = Math.max(left, box.left); right = Math.min(right, box.right);
        }
        if (/(hidden|clip|auto|scroll)/.test(style.overflowY)) {
          top = Math.max(top, box.top); bottom = Math.min(bottom, box.bottom);
        }
      }
    }
    return right - left > 2 && bottom - top > 2 ? { left, right, top, bottom } : null;
  }
  const dialogs = [...document.querySelectorAll('[aria-modal="true"]')].filter(visibleBox);
  const drawer = document.querySelector('.sidebar.open');
  // An intentional modal/drawer backdrop makes the underlying app noninteractive.
  const activeDrawer = drawer && visibleBox(drawer) && getComputedStyle(drawer).position === 'fixed'
    && document.querySelector('.sidebar-backdrop:not(.hidden)') ? drawer : null;
  const root = dialogs.at(-1) || activeDrawer || document.body;
  const disabled = (el) => Boolean(el.closest(':disabled, [aria-disabled="true"], [inert]'));
  const ownsHit = (el, x, y) => {
    const hit = document.elementFromPoint(x, y);
    return hit && (el.contains(hit) || hit.contains(el));
  };
  const centerVisible = (el, b) => ownsHit(el, (b.left + b.right) / 2, (b.top + b.bottom) / 2);
  if (document.documentElement.scrollWidth > document.documentElement.clientWidth + 2) {
    add('horizontal-overflow', 'error', null, 'Document overflows horizontally.', {
      scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth,
    });
  }
  const candidates = [...root.querySelectorAll('button, a[href], input:not([type="hidden"]), textarea, select, [role="button"]')];
  const outsideViewport = (b) => b.right <= 0 || b.left >= innerWidth || b.bottom <= 0 || b.top >= innerHeight;
  function canReveal(el, container, axis) {
    const b = rect(el), p = rect(container), horizontal = axis === 'x';
    const size = horizontal ? container.clientWidth : container.clientHeight;
    const extent = (horizontal ? container.scrollWidth : container.scrollHeight) - size;
    if (extent <= 2) return false;
    const current = horizontal ? container.scrollLeft : container.scrollTop;
    const rtl = horizontal && getComputedStyle(container).direction === 'rtl';
    const minimum = rtl ? -extent : 0, maximum = rtl ? 0 : extent;
    let start = Math.max(0, horizontal ? p.left + container.clientLeft : p.top + container.clientTop);
    let end = Math.min(horizontal ? innerWidth : innerHeight,
      (horizontal ? p.left + container.clientLeft : p.top + container.clientTop) + size);
    for (let parent = container.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (/(hidden|clip|auto|scroll)/.test(horizontal ? style.overflowX : style.overflowY)) {
        const bounds = rect(parent);
        start = Math.max(start, horizontal ? bounds.left : bounds.top);
        end = Math.min(end, horizontal ? bounds.right : bounds.bottom);
      }
    }
    // Intersect the actual scroll displacement range with shifts that reveal the control.
    const requiredMin = start - (horizontal ? b.left : b.top);
    const requiredMax = end - (horizontal ? b.right : b.bottom);
    return Math.max(current - maximum, requiredMin) <= Math.min(current - minimum, requiredMax) + 1;
  }
  function fixedClipping(el) {
    let fixed = null, scrollX = false, scrollY = false;
    for (let node = el; node; node = node.parentElement) {
      const style = getComputedStyle(node), box = rect(node);
      if (node !== el && !outsideViewport(box)) {
        scrollX ||= /(auto|scroll)/.test(style.overflowX) && canReveal(el, node, 'x');
        scrollY ||= /(auto|scroll)/.test(style.overflowY) && canReveal(el, node, 'y');
      }
      if (style.position === 'fixed') { fixed = node; break; }
    }
    return { fixed, scrollX, scrollY };
  }
  for (const el of candidates) {
    if (disabled(el) || !painted(el)) continue;
    const b = rect(el);
    const { fixed, scrollX, scrollY } = fixedClipping(el);
    if (!fixed || (!outsideViewport(b) && !outsideViewport(rect(fixed)))) continue;
    // The app intentionally translates its closed mobile navigation offscreen.
    const closedDrawer = el.closest('.sidebar:not(.open)');
    if (closedDrawer && outsideViewport(rect(closedDrawer))
      && getComputedStyle(closedDrawer).transform !== 'none') continue;
    if (outsideViewport(rect(fixed)) || ((b.right <= 0 || b.left >= innerWidth) && !scrollX)
      || ((b.bottom <= 0 || b.top >= innerHeight) && !scrollY)) {
      add('control-clipped', 'error', el, 'A control in a fixed surface is completely outside the viewport.');
    }
  }
  const controls = candidates
    .map((el) => ({ el, box: visibleBox(el) })).filter(({ box }) => box);
  metrics.controls = controls.length;
  for (const { el, box } of controls) {
    if (disabled(el)) continue;
    const b = rect(el);
    const { fixed, scrollX, scrollY } = fixedClipping(el);
    let clipped = !scrollX && (b.left < -8 || b.right > innerWidth + 8);
    if (!scrollY && (fixed || document.documentElement.scrollHeight <= innerHeight + 2)) {
      clipped ||= b.top < -8 || b.bottom > innerHeight + 8;
    }
    for (let parent = el.parentElement; parent && !clipped; parent = parent.parentElement) {
      const style = getComputedStyle(parent), p = rect(parent);
      clipped = (/(hidden|clip)/.test(style.overflowX) && (p.left - b.left > 8 || b.right - p.right > 8))
        || (/(hidden|clip)/.test(style.overflowY) && (p.top - b.top > 8 || b.bottom - p.bottom > 8));
    }
    if (clipped && (box.right - box.left) * (box.bottom - box.top) < b.width * b.height * 0.8) {
      add('control-clipped', 'error', el, 'More than 20% of a visible control is clipped.');
    }
    const points = [[0.5, 0.5], [0.2, 0.2], [0.8, 0.2], [0.2, 0.8], [0.8, 0.8]];
    const hits = points.filter(([x, y]) => ownsHit(el,
      box.left + (box.right - box.left) * x, box.top + (box.bottom - box.top) * y)).length;
    if (hits === 0) add('control-obscured', 'error', el, 'All five hit-test points are covered by another element.');
  }
  const core = [...root.querySelectorAll('button, [role="button"], [class*="badge"]')]
    .filter((el) => !disabled(el)).map((el) => ({ el, box: visibleBox(el) })).filter(({ box }) => box);
  for (let i = 0; i < core.length; i++) {
    const a = core[i];
    for (const b of core.slice(i + 1)) {
      if (a.el.parentElement !== b.el.parentElement || a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const width = Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left);
      const height = Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top);
      const area = (box) => (box.right - box.left) * (box.bottom - box.top);
      if (width > 4 && height > 4 && width * height > Math.min(area(a.box), area(b.box)) * 0.2) {
        add('control-overlap', 'error', a.el, `Sibling controls overlap: ${identify(b.el)}.`);
      }
    }
  }
  function color(value) {
    const m = value.match(/^rgba?\(([\d.]+)[, ]+([\d.]+)[, ]+([\d.]+)(?:\s*[,/]\s*([\d.]+))?\)$/);
    return m ? [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]] : null;
  }
  const composite = (fg, bg) => fg.slice(0, 3).map((v, i) => v * fg[3] + bg[i] * (1 - fg[3])).concat(1);
  function luminance(rgb) {
    const channels = rgb.slice(0, 3).map((v) => {
      const c = v / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  }
  function contrast(el, foreground) {
    const chain = [];
    for (let node = el; node; node = node.parentElement) chain.unshift(node);
    let bg = [255, 255, 255, 1];
    // Group opacity, images, filters and blend modes need pixel-level analysis.
    for (const node of chain) {
      const style = getComputedStyle(node);
      const layer = color(style.backgroundColor);
      if (!layer || style.backgroundImage !== 'none' || Number(style.opacity) !== 1
        || style.filter !== 'none' || style.mixBlendMode !== 'normal') return null;
      bg = composite(layer, bg);
    }
    const fg = color(foreground);
    if (!fg) return null;
    const a = luminance(composite(fg, bg)), b = luminance(bg);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  }
  const leaks = /\b(?:status-unavailable|active-turns|dirty-worktree|busy-or-stopped|HTTP\s*5\d\d|Cannot read properties of)(?![\w-])|\b(?:TypeError|ReferenceError):/gi;
  const leaked = new Set();
  for (const el of [root, ...root.querySelectorAll('*')]) {
    if (!(el instanceof HTMLElement) || /^(SCRIPT|STYLE|NOSCRIPT)$/.test(el.tagName)) continue;
    const box = visibleBox(el);
    if (!box || !centerVisible(el, box)) continue;
    const text = [...el.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE)
      .map((node) => node.textContent).join(' ').trim();
    for (const match of text.matchAll(leaks)) {
      if (!leaked.has(match[0])) {
        add('internal-code', 'error', el, `Visible internal technical string: ${match[0]}`);
        leaked.add(match[0]);
      }
    }
    const iconControl = el.matches('button, [role="button"], a[href]') && !el.innerText.trim() && el.querySelector('svg');
    if (disabled(el) || (!text && !iconControl) || el.closest('[aria-hidden="true"]')) continue;
    const style = getComputedStyle(el), size = parseFloat(style.fontSize);
    if (size < 10 || box.right - box.left < 4 || box.bottom - box.top < 4) continue;
    const isControl = Boolean(el.closest('button, [role="button"], a[href]'));
    const large = size >= 24 || (size >= 18.6667 && parseInt(style.fontWeight, 10) >= 700);
    const threshold = isControl || large ? 3 : 4.5;
    const ratio = contrast(el, iconControl ? getComputedStyle(iconControl).color : style.color);
    if (ratio === null) { metrics.contrastUnverified++; continue; }
    metrics.textSamples++;
    if (ratio < threshold) {
      add('low-contrast', isControl ? 'error' : 'warning', el,
        `Contrast ${ratio.toFixed(2)}:1 is below ${threshold}:1.`, { ratio, threshold });
    }
  }
  // Catch technical strings split across inline markup without including hidden text.
  const visibleText = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let previousBlock;
  while (walker.nextNode()) {
    const el = walker.currentNode.parentElement, box = visibleBox(el);
    if (box && centerVisible(el, box) && !/^(SCRIPT|STYLE|NOSCRIPT)$/.test(el.tagName)) {
      let block = el;
      while (block.parentElement && /^(inline|contents)$/.test(getComputedStyle(block).display)) block = block.parentElement;
      if (block !== previousBlock) visibleText.push(' ');
      visibleText.push(walker.currentNode.textContent);
      previousBlock = block;
    }
  }
  for (const match of visibleText.join('').replace(/\s+/g, ' ').matchAll(leaks)) {
    if (!leaked.has(match[0])) {
      add('internal-code', 'error', root, `Visible internal technical string: ${match[0]}`);
      leaked.add(match[0]);
    }
  }
  return { findings, metrics };
}
