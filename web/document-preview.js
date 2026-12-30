(() => {
  'use strict';

  const MAX_PREVIEW_BYTES = 20 * 1024 * 1024;
  const MAX_HTML_PREVIEW_BYTES = 5 * 1024 * 1024;
  const MAX_SHEET_ROWS = 500;
  const MAX_SHEET_COLS = 50;

  const PREVIEW_EXT_MAP = Object.freeze({
    docx: 'docx',
    xlsx: 'xlsx',
    pptx: 'pptx',
    html: 'html',
    htm: 'html',
  });

  const PREVIEW_MIME_MAP = Object.freeze({
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
    'text/html': 'html',
  });

  const KIND_LABELS = Object.freeze({
    docx: 'Word 文档',
    xlsx: 'Excel 表格',
    pptx: 'PowerPoint 演示文稿',
    html: 'HTML 隔离沙盒',
  });

  const zipApi = () => (typeof window !== 'undefined' ? window.HubOfficeZipReader : null);
  const unzipArchive = (...args) => zipApi().unzipArchive(...args);
  const parseXmlDoc = (...args) => zipApi().parseXmlDoc(...args);
  const childElements = (...args) => zipApi().childElements(...args);
  const descendantsByLocalName = (...args) => zipApi().descendantsByLocalName(...args);
  const attrByLocalName = (...args) => zipApi().attrByLocalName(...args);
  const relAttr = (...args) => zipApi().relAttr(...args);
  const parseRelationships = (...args) => zipApi().parseRelationships(...args);
  const createSafeImageNode = (...args) => zipApi().createSafeImageNode(...args);
  const isSafeExternalHref = (...args) => zipApi().isSafeExternalHref(...args);

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function detectPreviewKind(att, fallbackPath = '') {
    const mime = String(att?.mime || '').split(';')[0].trim().toLowerCase();
    if (mime && PREVIEW_MIME_MAP[mime]) return PREVIEW_MIME_MAP[mime];
    const name = String(att?.filename || att?.relativePath || fallbackPath || '').split('?')[0].split('#')[0];
    const m = name.match(/\.([a-z0-9]{2,6})$/i);
    if (!m) return null;
    return PREVIEW_EXT_MAP[m[1].toLowerCase()] || null;
  }

  function renderDocxParagraph(pNode, files, rels, blobUrls) {
    const pPr = childElements(pNode, 'pPr')[0];
    const pStyle = pPr ? attrByLocalName(childElements(pPr, 'pStyle')[0], 'val') : '';
    const isList = Boolean(pPr && childElements(pPr, 'numPr').length > 0);
    let tag = 'p';
    let cls = isList ? 'dp-docx-p is-list' : 'dp-docx-p';
    const headingMatch = /^(?:Heading|标题)(\d)/i.exec(pStyle);
    if (/^Title$/i.test(pStyle)) { tag = 'h2'; cls = 'dp-docx-h1'; }
    else if (headingMatch) {
      const level = Math.min(6, Math.max(1, Number(headingMatch[1]) + 1));
      tag = `h${level}`;
      cls = `dp-docx-h${Math.min(4, Number(headingMatch[1]))}`;
    }

    const block = el(tag, cls);
    if (isList) block.appendChild(el('span', 'dp-docx-bullet', '• '));

    const appendRuns = (container, parentNode) => {
      for (const ch of childElements(parentNode)) {
        if (ch.localName === 'hyperlink') {
          const rid = relAttr(ch, 'id');
          const rel = rid ? rels.get(rid) : null;
          if (rel?.external && isSafeExternalHref(rel.target)) {
            const a = el('a', 'dp-docx-link');
            a.href = rel.target;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            appendRuns(a, ch);
            container.appendChild(a);
          } else {
            appendRuns(container, ch);
          }
          continue;
        }
        if (ch.localName !== 'r') continue;
        const rPr = childElements(ch, 'rPr')[0];
        const bold = Boolean(rPr && childElements(rPr, 'b').length > 0 && attrByLocalName(childElements(rPr, 'b')[0], 'val') !== '0');
        const italic = Boolean(rPr && childElements(rPr, 'i').length > 0 && attrByLocalName(childElements(rPr, 'i')[0], 'val') !== '0');
        const strike = Boolean(rPr && childElements(rPr, 'strike').length > 0);
        const blips = descendantsByLocalName(ch, 'blip');
        for (const blip of blips) {
          const rid = relAttr(blip, 'embed');
          const rel = rid ? rels.get(rid) : null;
          if (rel && !rel.external) {
            const img = createSafeImageNode(files, rel.target, blobUrls);
            if (img) container.appendChild(img);
          }
        }
        let text = '';
        for (const part of childElements(ch)) {
          if (part.localName === 't') text += part.textContent || '';
          else if (part.localName === 'tab') text += '    ';
          else if (part.localName === 'br') {
            if (text) { container.appendChild(document.createTextNode(text)); text = ''; }
            container.appendChild(document.createElement('br'));
          }
        }
        if (!text) continue;
        const classes = [];
        if (bold) classes.push('dp-bold');
        if (italic) classes.push('dp-italic');
        if (strike) classes.push('dp-strike');
        if (classes.length > 0) container.appendChild(el('span', classes.join(' '), text));
        else container.appendChild(document.createTextNode(text));
      }
    };

    appendRuns(block, pNode);
    if (!block.textContent.trim() && !block.querySelector('img')) return null;
    return block;
  }

  function renderDocxTable(tblNode, files, rels, blobUrls) {
    const wrap = el('div', 'dp-table-scroll');
    const table = el('table', 'dp-table');
    const rows = childElements(tblNode, 'tr');
    rows.forEach((tr, rowIdx) => {
      const trEl = document.createElement('tr');
      for (const tc of childElements(tr, 'tc')) {
        const cell = document.createElement(rowIdx === 0 ? 'th' : 'td');
        for (const p of childElements(tc, 'p')) {
          const pEl = renderDocxParagraph(p, files, rels, blobUrls);
          if (pEl) cell.appendChild(pEl);
        }
        trEl.appendChild(cell);
      }
      table.appendChild(trEl);
    });
    wrap.appendChild(table);
    return wrap;
  }

  function buildDocxPreviewNode(files, blobUrls) {
    const doc = parseXmlDoc(files.get('word/document.xml'));
    if (!doc) throw new Error('无法解析 Word 文档正文（word/document.xml）。');
    const rels = parseRelationships(files, 'word/_rels/document.xml.rels', 'word');
    const body = descendantsByLocalName(doc.documentElement, 'body')[0] || doc.documentElement;
    const container = el('article', 'dp-docx');
    let count = 0;
    for (const ch of childElements(body)) {
      if (ch.localName === 'p') {
        const node = renderDocxParagraph(ch, files, rels, blobUrls);
        if (node) { container.appendChild(node); count += 1; }
      } else if (ch.localName === 'tbl') {
        container.appendChild(renderDocxTable(ch, files, rels, blobUrls));
        count += 1;
      }
    }
    if (count === 0) container.appendChild(el('p', 'dp-empty', '文档正文为空。'));
    return container;
  }

  function colLettersToIndex(ref) {
    const m = /^([A-Z]+)/i.exec(String(ref || '').trim());
    if (!m) return -1;
    let idx = 0;
    for (const ch of m[1].toUpperCase()) {
      idx = idx * 26 + (ch.charCodeAt(0) - 64);
    }
    return idx - 1;
  }

  function indexToColLetters(idx) {
    let n = idx + 1;
    let out = '';
    while (n > 0) {
      const rem = (n - 1) % 26;
      out = String.fromCharCode(65 + rem) + out;
      n = Math.floor((n - 1) / 26);
    }
    return out;
  }

  function parseSharedStrings(files) {
    const doc = parseXmlDoc(files.get('xl/sharedStrings.xml'));
    if (!doc) return [];
    const list = [];
    for (const si of childElements(doc.documentElement, 'si')) {
      const textParts = descendantsByLocalName(si, 't').map((t) => t.textContent || '');
      list.push(textParts.join(''));
    }
    return list;
  }

  function parseXlsxSheet(sheetDoc, sharedStrings) {
    const sheetData = descendantsByLocalName(sheetDoc.documentElement, 'sheetData')[0];
    if (!sheetData) return { rows: [], maxCols: 0, totalRows: 0, truncated: false };
    const xmlRows = childElements(sheetData, 'row');
    const totalRows = xmlRows.length;
    const rows = [];
    let maxCols = 0;
    let truncated = totalRows > MAX_SHEET_ROWS;

    for (const rNode of xmlRows.slice(0, MAX_SHEET_ROWS)) {
      const rowCells = [];
      for (const cNode of childElements(rNode, 'c')) {
        const ref = attrByLocalName(cNode, 'r');
        const colIdx = ref ? colLettersToIndex(ref) : rowCells.length;
        if (colIdx < 0) continue;
        if (colIdx >= MAX_SHEET_COLS) { truncated = true; continue; }
        const type = attrByLocalName(cNode, 't');
        let value = '';
        if (type === 's') {
          const idx = Number(childElements(cNode, 'v')[0]?.textContent);
          value = Number.isInteger(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx] : '';
        } else if (type === 'inlineStr') {
          value = descendantsByLocalName(cNode, 't').map((t) => t.textContent || '').join('');
        } else if (type === 'b') {
          value = childElements(cNode, 'v')[0]?.textContent === '1' ? 'TRUE' : 'FALSE';
        } else {
          value = childElements(cNode, 'v')[0]?.textContent || '';
        }
        rowCells[colIdx] = value;
        if (colIdx + 1 > maxCols) maxCols = colIdx + 1;
      }
      rows.push(rowCells);
    }
    return { rows, maxCols, totalRows, truncated };
  }

  function buildXlsxPreviewNode(files) {
    const wbDoc = parseXmlDoc(files.get('xl/workbook.xml'));
    if (!wbDoc) throw new Error('无法解析 Excel 工作簿（xl/workbook.xml）。');
    const rels = parseRelationships(files, 'xl/_rels/workbook.xml.rels', 'xl');
    const sharedStrings = parseSharedStrings(files);
    const sheets = [];
    for (const sNode of descendantsByLocalName(wbDoc.documentElement, 'sheet')) {
      const name = attrByLocalName(sNode, 'name') || `Sheet${sheets.length + 1}`;
      const rid = relAttr(sNode, 'id');
      const target = rid ? rels.get(rid)?.target : '';
      const sheetDoc = target ? parseXmlDoc(files.get(target)) : null;
      if (sheetDoc) sheets.push({ name, parsed: parseXlsxSheet(sheetDoc, sharedStrings) });
    }
    if (sheets.length === 0) throw new Error('工作簿中未找到可预览的工作表。');

    const root = el('div', 'dp-xlsx');
    const tabBar = el('div', 'dp-sheet-tabs');
    tabBar.setAttribute('role', 'tablist');
    const stage = el('div', 'dp-sheet-stage');
    let activeIdx = 0;

    const renderSheet = (idx) => {
      activeIdx = idx;
      for (const [i, btn] of Array.from(tabBar.children).entries()) {
        btn.classList.toggle('is-active', i === activeIdx);
        btn.setAttribute('aria-selected', i === activeIdx ? 'true' : 'false');
      }
      stage.textContent = '';
      const { parsed } = sheets[activeIdx];
      if (parsed.rows.length === 0 || parsed.maxCols === 0) {
        stage.appendChild(el('p', 'dp-empty', '该工作表为空。'));
        return;
      }
      if (parsed.truncated) {
        stage.appendChild(el('div', 'dp-trunc-note', `表格较大，已预览前 ${Math.min(parsed.totalRows, MAX_SHEET_ROWS)} 行 × ${MAX_SHEET_COLS} 列（共 ${parsed.totalRows} 行），完整数据请下载原文件。`));
      }
      const scroll = el('div', 'dp-table-scroll');
      const table = el('table', 'dp-table dp-xlsx-table');
      const thead = document.createElement('thead');
      const headTr = document.createElement('tr');
      headTr.appendChild(el('th', 'dp-xlsx-corner', '#'));
      for (let c = 0; c < parsed.maxCols; c += 1) headTr.appendChild(el('th', '', indexToColLetters(c)));
      thead.appendChild(headTr);
      table.appendChild(thead);

      const tbody = document.createElement('tbody');
      parsed.rows.forEach((cells, rIdx) => {
        const tr = document.createElement('tr');
        tr.appendChild(el('th', 'dp-xlsx-rownum', String(rIdx + 1)));
        for (let c = 0; c < parsed.maxCols; c += 1) tr.appendChild(el('td', '', cells[c] ?? ''));
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);
      scroll.appendChild(table);
      stage.appendChild(scroll);
    };

    sheets.forEach((sheet, idx) => {
      const btn = el('button', `dp-sheet-tab${idx === 0 ? ' is-active' : ''}`, sheet.name);
      btn.type = 'button';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', idx === 0 ? 'true' : 'false');
      btn.addEventListener('click', () => renderSheet(idx));
      tabBar.appendChild(btn);
    });

    root.append(tabBar, stage);
    renderSheet(0);
    return root;
  }

  function buildPptxPreviewNode(files, blobUrls) {
    const presDoc = parseXmlDoc(files.get('ppt/presentation.xml'));
    if (!presDoc) throw new Error('无法解析 PPTX 演示文稿（ppt/presentation.xml）。');
    const presRels = parseRelationships(files, 'ppt/_rels/presentation.xml.rels', 'ppt');
    const slidePaths = [];
    for (const sldId of descendantsByLocalName(presDoc.documentElement, 'sldId')) {
      const rid = relAttr(sldId, 'id');
      const target = rid ? presRels.get(rid)?.target : '';
      if (target && files.has(target)) slidePaths.push(target);
    }
    if (slidePaths.length === 0) throw new Error('未找到可预览的幻灯片页面。');

    const root = el('div', 'dp-pptx');
    const navBar = el('div', 'dp-pptx-nav');
    const prevBtn = el('button', 'btn-secondary dp-pptx-nav-btn', '上一页');
    prevBtn.type = 'button';
    const counter = el('span', 'dp-pptx-counter', '');
    const nextBtn = el('button', 'btn-secondary dp-pptx-nav-btn', '下一页');
    nextBtn.type = 'button';
    navBar.append(prevBtn, counter, nextBtn);

    const card = el('section', 'dp-slide-card');
    let current = 0;

    const renderSlide = (idx) => {
      current = Math.max(0, Math.min(slidePaths.length - 1, idx));
      counter.textContent = `第 ${current + 1} / ${slidePaths.length} 页`;
      prevBtn.disabled = current === 0;
      nextBtn.disabled = current === slidePaths.length - 1;
      card.textContent = '';

      const slidePath = slidePaths[current];
      const slideDoc = parseXmlDoc(files.get(slidePath));
      if (!slideDoc) {
        card.appendChild(el('p', 'dp-empty', '当前幻灯片解析失败。'));
        return;
      }
      const slideDir = slidePath.includes('/') ? slidePath.slice(0, slidePath.lastIndexOf('/')) : '';
      const slideFile = slidePath.split('/').pop();
      const slideRels = parseRelationships(files, `${slideDir}/_rels/${slideFile}.rels`, slideDir);

      let hasContent = false;
      for (const sp of descendantsByLocalName(slideDoc.documentElement, 'sp')) {
        const phType = attrByLocalName(descendantsByLocalName(sp, 'ph')[0], 'type');
        const isTitle = phType === 'title' || phType === 'ctrTitle';
        for (const pNode of descendantsByLocalName(sp, 'p')) {
          const text = descendantsByLocalName(pNode, 't').map((t) => t.textContent || '').join('').trim();
          if (!text) continue;
          card.appendChild(el(isTitle ? 'h3' : 'p', isTitle ? 'dp-slide-title' : 'dp-slide-text', text));
          hasContent = true;
        }
      }

      for (const tbl of descendantsByLocalName(slideDoc.documentElement, 'tbl')) {
        const scroll = el('div', 'dp-table-scroll');
        const table = el('table', 'dp-table');
        childElements(tbl, 'tr').forEach((tr, rIdx) => {
          const trEl = document.createElement('tr');
          for (const tc of childElements(tr, 'tc')) {
            const cellText = descendantsByLocalName(tc, 't').map((t) => t.textContent || '').join(' ').trim();
            trEl.appendChild(el(rIdx === 0 ? 'th' : 'td', '', cellText));
          }
          table.appendChild(trEl);
        });
        scroll.appendChild(table);
        card.appendChild(scroll);
        hasContent = true;
      }

      for (const blip of descendantsByLocalName(slideDoc.documentElement, 'blip')) {
        const rid = relAttr(blip, 'embed');
        const rel = rid ? slideRels.get(rid) : null;
        if (rel && !rel.external) {
          const img = createSafeImageNode(files, rel.target, blobUrls, `幻灯片 ${current + 1} 图片`);
          if (img) { card.appendChild(img); hasContent = true; }
        }
      }

      for (const rel of slideRels.values()) {
        if (!rel.external && /notesSlides\/notesSlide\d+\.xml$/i.test(rel.target)) {
          const notesDoc = parseXmlDoc(files.get(rel.target));
          if (notesDoc) {
            const noteText = descendantsByLocalName(notesDoc.documentElement, 't')
              .map((t) => t.textContent || '')
              .join(' ')
              .replace(/\s+/g, ' ')
              .trim();
            if (noteText) {
              const details = el('details', 'dp-slide-notes');
              details.append(el('summary', '', '演讲者备注'), el('p', '', noteText));
              card.appendChild(details);
            }
          }
        }
      }

      if (!hasContent) card.appendChild(el('p', 'dp-empty', '此幻灯片无文本或图片内容。'));
    };

    prevBtn.addEventListener('click', () => renderSlide(current - 1));
    nextBtn.addEventListener('click', () => renderSlide(current + 1));
    root.append(navBar, card);
    renderSlide(0);
    return root;
  }

  function generateNonce() {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
  }

  function createController() {
    let activeBlobUrls = [];
    let activeSandboxListener = null;
    let activeAbort = null;
    let activeItem = null;
    let bound = false;

    const getModalEls = () => ({
      modal: document.getElementById('doc-preview-modal'),
      name: document.getElementById('doc-preview-name'),
      badge: document.getElementById('doc-preview-badge'),
      stage: document.getElementById('doc-preview-stage'),
      download: document.getElementById('doc-preview-download'),
      close: document.getElementById('doc-preview-close'),
    });

    function cleanupActive() {
      if (activeAbort) {
        try { activeAbort.abort(); } catch {}
        activeAbort = null;
      }
      if (activeSandboxListener) {
        window.removeEventListener('message', activeSandboxListener);
        activeSandboxListener = null;
      }
      for (const u of activeBlobUrls) {
        try { URL.revokeObjectURL(u); } catch {}
      }
      activeBlobUrls = [];
    }

    function close() {
      cleanupActive();
      activeItem = null;
      const { modal, stage } = getModalEls();
      if (stage) stage.textContent = '';
      if (modal) modal.classList.add('hidden');
    }

    function ensureBound() {
      if (bound || typeof document === 'undefined') return;
      const { modal, close: closeBtn, download } = getModalEls();
      if (!modal) return;
      bound = true;
      closeBtn?.addEventListener('click', close);
      modal.addEventListener('click', (e) => {
        if (e.target === modal) close();
      });
      download?.addEventListener('click', () => {
        if (!activeItem?.url) return;
        const useRedirect = Number(activeItem.size) > 15 * 1024 * 1024;
        const href = useRedirect
          ? (activeItem.url.includes('?') ? `${activeItem.url}&redirect=1` : `${activeItem.url}?redirect=1`)
          : activeItem.url;
        const a = document.createElement('a');
        a.href = href;
        a.download = activeItem.filename || 'download';
        a.rel = 'noopener noreferrer';
        document.body.appendChild(a);
        a.click();
        a.remove();
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !modal.classList.contains('hidden')) {
          e.preventDefault();
          close();
        }
      });
    }

    function mountHtmlSandbox(stage, htmlText) {
      const nonce = generateNonce();
      const notice = el('div', 'dp-sandbox-banner', '已启用隔离沙盒（无 Cookie / 无本地存储 / 禁联网 / 一次性渲染）');
      const iframe = el('iframe', 'dp-sandbox-frame');
      iframe.setAttribute('sandbox', 'allow-scripts');
      iframe.setAttribute('referrerpolicy', 'no-referrer');
      iframe.setAttribute('title', activeItem?.filename || 'HTML 沙盒预览');
      iframe.src = `/preview-sandbox.html#nonce=${nonce}`;

      const onMsg = (event) => {
        if (!iframe.contentWindow || event.source !== iframe.contentWindow) return;
        if (event.data?.type !== 'wah-html-preview-ready' || event.data?.nonce !== nonce) return;
        window.removeEventListener('message', onMsg);
        if (activeSandboxListener === onMsg) activeSandboxListener = null;
        try {
          iframe.contentWindow.postMessage({ type: 'wah-html-preview', nonce, html: htmlText }, '*');
        } catch {}
      };
      activeSandboxListener = onMsg;
      window.addEventListener('message', onMsg);
      stage.append(notice, iframe);
    }

    function resolveSafeSameOriginUrl(rawUrl) {
      const trimmed = String(rawUrl || '').trim();
      if (!trimmed) return '';
      try {
        const base = typeof window !== 'undefined' && window.location?.origin ? window.location.origin : 'https://hub.invalid';
        const parsed = new URL(trimmed, base);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
        if (parsed.origin !== base) return '';
        return `${parsed.pathname}${parsed.search}${parsed.hash}`;
      } catch {
        return '';
      }
    }

    async function open({ url, filename = '文档预览', mime = '', size = 0 } = {}) {
      const kind = detectPreviewKind({ filename, mime }, filename);
      const safeUrl = resolveSafeSameOriginUrl(url);
      if (!safeUrl || !kind) return false;
      ensureBound();
      const { modal, name, badge, stage } = getModalEls();
      if (!modal || !stage) return false;

      cleanupActive();
      activeItem = { url: safeUrl, filename, mime, size, kind };
      if (name) name.textContent = filename;
      if (badge) badge.textContent = KIND_LABELS[kind] || kind.toUpperCase();
      stage.textContent = '';

      const maxAllowed = kind === 'html' ? MAX_HTML_PREVIEW_BYTES : MAX_PREVIEW_BYTES;
      if (Number(size) > maxAllowed) {
        stage.appendChild(el('div', 'dp-error', `文件体积过大（${(Number(size) / (1024 * 1024)).toFixed(1)} MB），请点击「下载」查看原文件。`));
        modal.classList.remove('hidden');
        return false;
      }

      stage.appendChild(el('div', 'dp-loading', '正在加载并解析预览内容…'));
      modal.classList.remove('hidden');

      const ctrl = new AbortController();
      activeAbort = ctrl;
      try {
        const res = await fetch(safeUrl, { credentials: 'same-origin', signal: ctrl.signal });
        if (!res.ok) throw new Error(`拉取文件失败（HTTP ${res.status}）。`);
        const buf = await res.arrayBuffer();
        if (activeAbort !== ctrl) return false;

        if (buf.byteLength > maxAllowed) {
          throw new Error(`文件体积过大（${(buf.byteLength / (1024 * 1024)).toFixed(1)} MB），请点击「下载」查看原文件。`);
        }

        stage.textContent = '';
        if (kind === 'html') {
          const htmlText = new TextDecoder('utf-8').decode(buf);
          mountHtmlSandbox(stage, htmlText);
        } else {
          const files = await unzipArchive(buf);
          if (activeAbort !== ctrl) return false;
          if (kind === 'docx') stage.appendChild(buildDocxPreviewNode(files, activeBlobUrls));
          else if (kind === 'xlsx') stage.appendChild(buildXlsxPreviewNode(files));
          else if (kind === 'pptx') stage.appendChild(buildPptxPreviewNode(files, activeBlobUrls));
        }
        return true;
      } catch (err) {
        if (activeAbort !== ctrl || err?.name === 'AbortError') return false;
        stage.textContent = '';
        stage.appendChild(el('div', 'dp-error', `预览失败：${err?.message || String(err)}`));
        return false;
      }
    }

    return { open, close };
  }

  const controller = createController();

  if (typeof window !== 'undefined') {
    window.HubDocumentPreview = {
      detectPreviewKind,
      unzipArchive,
      open: (opts) => controller.open(opts),
      close: () => controller.close(),
    };
  }
})();
