import { locale, t } from './i18n.js';
import { button, citationPages, el, iconButton } from './ui.js';

let runtimePromise;
function pdfRuntime() {
  if (!runtimePromise) {
    runtimePromise = (async () => {
      const css = el('link', { rel: 'stylesheet', href: '/pdfjs/web/pdf_viewer.css' });
      const stylesheet = new Promise((resolve, reject) => {
        css.onload = resolve;
        css.onerror = reject;
        document.head.append(css);
      });
      const pdf = await import('/pdfjs/build/pdf.mjs');
      pdf.GlobalWorkerOptions.workerSrc = '/pdfjs/build/pdf.worker.mjs';
      const viewer = await import('/pdfjs/web/pdf_viewer.mjs');
      await stylesheet;
      return { pdf, ...viewer };
    })();
  }
  return runtimePromise;
}

function selectedRects(layer, range, bounds) {
  const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
  const part = document.createRange();
  const boxes = [];
  const round = value => Math.round(value * 100_000) / 100_000;
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.length || !range.intersectsNode(node)) continue;
    part.setStart(node, node === range.startContainer ? range.startOffset : 0);
    part.setEnd(node, node === range.endContainer ? range.endOffset : node.length);
    for (const rect of part.getClientRects()) {
      const left = round(Math.max(rect.left - bounds.left, 0) / bounds.width);
      const top = round(Math.max(rect.top - bounds.top, 0) / bounds.height);
      const right = round(Math.min(rect.right - bounds.left, bounds.width) / bounds.width);
      const bottom = round(Math.min(rect.bottom - bounds.top, bounds.height) / bounds.height);
      if (right <= left || bottom <= top) continue;
      const last = boxes.at(-1);
      if (last && Math.abs(top - last[1]) < .003 && Math.abs(bottom - top - last[3]) < .005 &&
        left >= last[0] && Math.abs(left - last[0] - last[2]) < .008) {
        last[2] = round(right - last[0]);
      } else boxes.push([left, top, round(right - left), round(bottom - top)]);
    }
  }
  return boxes;
}

function readSelection(root) {
  const selection = getSelection();
  if (!selection?.rangeCount || selection.isCollapsed || !root.contains(selection.anchorNode) || !root.contains(selection.focusNode)) return null;
  const range = selection.getRangeAt(0);
  const quote = selection.toString().trim();
  if (!quote || quote.length > 12_000) return null;
  const anchors = [...root.querySelectorAll('.textLayer')].flatMap(layer => {
    if (!range.intersectsNode(layer)) return [];
    const page = layer.closest('.page');
    if (!page) return [];
    const bounds = page.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return [];
    const rects = selectedRects(layer, range, bounds);
    return rects.length ? [{ page: Number(page.dataset.pageNumber), rects }] : [];
  });
  if (!anchors.length || anchors.length > 20 || anchors.reduce((total, item) => total + item.rects.length, 0) > 1500) return null;
  return { citation: { quote, note: '', anchors }, rect: range.getBoundingClientRect() };
}

function markedRegion(box, focused) {
  const [left, top, width, height] = box;
  const line = el('span', { class: focused ? 'pdf-mark pdf-mark-focused' : 'pdf-mark' });
  line.style.left = (left * 100) + '%';
  line.style.top = (top * 100) + '%';
  line.style.width = (width * 100) + '%';
  line.style.height = (height * 100) + '%';
  return line;
}

export async function mountPdfReader(host, options) {
  const runtime = await pdfRuntime();
  if (!host.isConnected) return null;
  const reader = new PaperPdfReader(host, options, runtime);
  try {
    await reader.load();
    if (!host.isConnected) {
      reader.dispose();
      return null;
    }
    return reader;
  } catch (error) {
    reader.dispose();
    throw error;
  }
}

class PaperPdfReader {
  constructor(host, options, runtime) {
    this.host = host;
    this.options = options;
    this.runtime = runtime;
    this.notes = [];
    this.markedPages = new Set();
    this.abort = new AbortController();
    this.endpoint = '/papers/' + options.paperId + '/annotations';

    this.content = el('div', { class: 'pdfViewer', 'aria-label': t('pdf.content') });
    this.scroll = el('div', { class: 'pdf-scroll', tabindex: '0' }, this.content);
    this.tray = el('section', { class: 'pdf-notes-tray', 'aria-label': t('pdf.annotations'), hidden: true });
    this.work = el('div', { class: 'pdf-work' }, this.scroll, this.tray);
    this.popup = el('div', { class: 'pdf-selection-menu', hidden: true, role: 'group', 'aria-label': t('pdf.selectionActions') },
      button(t('pdf.quote'), 'quote', () => this.useSelection(citation => options.onQuote(citation))),
      button(t('pdf.underline'), 'underline', () => this.useSelection(citation => this.save(citation))),
      button(t('pdf.note'), 'edit', () => this.useSelection(citation => this.edit(citation))));
    this.popup.addEventListener('pointerdown', event => event.preventDefault());
    this.work.append(this.popup);

    this.pageInput = el('input', { type: 'number', min: 1, value: 1, inputmode: 'numeric', 'aria-label': t('pdf.pageNumber'),
      onchange: () => this.goTo(Number(this.pageInput.value) || 1) });
    this.total = el('span', { class: 'pdf-total' }, ' / …');
    this.zoomText = button(t('pdf.fitWidth'), null, () => { this.viewer.currentScaleValue = 'page-width'; }, { kind: 'pdf-fit' });
    this.noteToggle = button(t('pdf.notes'), 'edit', () => this.showTray(this.tray.hidden), { kind: 'quiet pdf-notes-button' });
    this.noteToggle.setAttribute('aria-expanded', 'false');
    this.search = el('input', { class: 'pdf-search', type: 'search', 'aria-label': t('pdf.search'), placeholder: t('pdf.search'),
      oninput: () => this.find(), onkeydown: event => {
        if (event.key === 'Enter') { event.preventDefault(); this.find('again', event.shiftKey); }
        if (event.key === 'Escape') this.search.hidden = true;
      }, hidden: true });
    const toolbar = el('div', { class: 'pdf-toolbar', 'aria-label': t('pdf.toolbar') },
      iconButton(t('common.previousPage'), 'back', () => this.goTo(this.viewer.currentPageNumber - 1), { kind: 'small' }),
      this.pageInput, this.total,
      iconButton(t('common.nextPage'), 'arrow', () => this.goTo(this.viewer.currentPageNumber + 1), { kind: 'small' }),
      el('div', { class: 'pdf-toolbar-separator' }),
      iconButton(t('pdf.zoomOut'), 'remove', () => this.scale(-1), { kind: 'small' }),
      this.zoomText,
      iconButton(t('pdf.zoomIn'), 'plus', () => this.scale(1), { kind: 'small' }),
      el('span', { class: 'pdf-toolbar-spacer' }), this.search,
      iconButton(t('pdf.search'), 'search', () => {
        this.search.hidden = !this.search.hidden;
        if (!this.search.hidden) this.search.focus();
      }, { kind: 'small' }),
      this.noteToggle);
    host.replaceChildren(toolbar, this.work);
    host.classList.add('pdf-reader');
    const { EventBus, GenericL10n, PDFLinkService, PDFFindController, PDFViewer, LinkTarget } = runtime;
    this.bus = new EventBus();
    this.links = new PDFLinkService({ eventBus: this.bus, externalLinkTarget: LinkTarget.BLANK,
      externalLinkRel: 'noopener noreferrer nofollow' });
    const findController = new PDFFindController({ eventBus: this.bus, linkService: this.links });
    this.viewer = new PDFViewer({
      container: this.scroll, viewer: this.content, eventBus: this.bus, linkService: this.links,
      findController, l10n: new GenericL10n(locale), removePageBorders: true, annotationEditorMode: -1, enableScripting: false,
    });
    this.viewer.l10n.translate(this.scroll);
    this.links.setViewer(this.viewer);
    this.bus.on('pagesinit', () => {
      this.pagesReady = true;
      this.total.textContent = ' / ' + this.pdf.numPages;
      this.pageInput.max = this.pdf.numPages;
      this.viewer.currentScaleValue = 'page-width';
      if (this.pendingJump) this.goTo(...this.pendingJump);
    });
    this.bus.on('scalechanging', ({ scale, presetValue }) => {
      this.zoomText.textContent = presetValue === 'page-width' ? t('pdf.fitWidth') : Math.round(scale * 100) + '%';
    });
    this.bus.on('pagechanging', ({ pageNumber }) => {
      this.pageInput.value = pageNumber;
      options.onPage(pageNumber);
    });
    this.bus.on('pagerendered', ({ pageNumber }) => this.renderMarks(pageNumber));
    this.bus.on('textlayerrendered', ({ pageNumber }) => this.renderMarks(pageNumber));
    this.observer = new ResizeObserver(() => {
      if (this.pagesReady && this.scroll.clientWidth && this.viewer.currentScaleValue === 'page-width') {
        this.viewer.currentScaleValue = 'page-width';
      }
    });
    this.observer.observe(this.scroll);
    this.selectionFrame = 0;
    document.addEventListener('selectionchange', () => {
      cancelAnimationFrame(this.selectionFrame);
      this.selectionFrame = requestAnimationFrame(() => this.updateSelection());
    }, { signal: this.abort.signal });
    this.scroll.addEventListener('scroll', () => { this.popup.hidden = true; }, { passive: true, signal: this.abort.signal });
  }

  async load() {
    this.annotationLoad = this.options.api(this.endpoint).then(notes => {
      this.notes = notes;
      this.refreshNotes();
    }).catch(this.options.onError);
    this.loading = this.runtime.pdf.getDocument({
      url: this.options.url, cMapUrl: '/pdfjs/cmaps/', cMapPacked: true,
      standardFontDataUrl: '/pdfjs/standard_fonts/', wasmUrl: '/pdfjs/wasm/', iccUrl: '/pdfjs/iccs/',
      isEvalSupported: false, enableXfa: false,
    });
    this.pdf = await this.loading.promise;
    this.links.setDocument(this.pdf);
    this.viewer.setDocument(this.pdf);
  }

  find(type = '', previous = false) {
    this.bus.dispatch('find', { source: this.search, query: this.search.value, type,
      highlightAll: true, caseSensitive: false, entireWord: false, matchDiacritics: false, findPrevious: previous });
  }

  scale(direction) {
    if (!this.pagesReady) return;
    const scale = Math.min(4, Math.max(.3, this.viewer.currentScale * (direction > 0 ? 1.15 : 1 / 1.15)));
    this.viewer.currentScaleValue = String(scale);
  }

  goTo(page, citation) {
    this.pendingJump = [page, citation];
    if (!this.pagesReady) return;
    const target = Math.max(1, Math.min(this.pdf.numPages, page));
    this.viewer.currentPageNumber = target;
    this.pageInput.value = target;
    if (!citation) return;
    this.focused = citation;
    this.refreshMarks();
    requestAnimationFrame(() => {
      const view = this.viewer.getPageView(target - 1)?.div;
      const box = citation.anchors.find(anchor => anchor.page === target)?.rects[0];
      if (view && box) {
        const bounds = view.getBoundingClientRect();
        this.scroll.scrollTop += bounds.top - this.scroll.getBoundingClientRect().top + bounds.height * box[1] - this.scroll.clientHeight * .26;
      }
    });
    clearTimeout(this.focusTimer);
    this.focusTimer = setTimeout(() => { this.focused = null; this.refreshMarks(); }, 2500);
  }

  updateSelection() {
    const selection = readSelection(this.content);
    this.selection = selection?.citation;
    this.popup.hidden = !selection;
    if (!selection) return;
    const area = this.work.getBoundingClientRect();
    const width = this.popup.offsetWidth;
    const height = this.popup.offsetHeight;
    this.popup.style.left = Math.max(6, Math.min(area.width - width - 6, selection.rect.left - area.left)) + 'px';
    const above = selection.rect.top - area.top - height - 8;
    this.popup.style.top = Math.max(4, Math.min(area.height - height - 4,
      above > 4 ? above : selection.rect.bottom - area.top + 8)) + 'px';
  }

  useSelection(operation) {
    if (!this.selection) return;
    const citation = this.selection;
    this.selection = null;
    this.popup.hidden = true;
    getSelection()?.removeAllRanges();
    Promise.resolve().then(() => operation(citation)).catch(this.options.onError);
  }

  renderMarks(page) {
    const target = this.viewer.getPageView(page - 1)?.div;
    if (!target) return;
    const saved = this.notes.flatMap(note => note.anchors.filter(anchor => anchor.page === page).flatMap(anchor => anchor.rects));
    const focused = this.focused?.anchors.find(anchor => anchor.page === page)?.rects || [];
    let layer = target.querySelector('.pdf-user-marks');
    if (!saved.length && !focused.length) { layer?.remove(); return; }
    if (!layer) {
      layer = el('div', { class: 'pdf-user-marks', 'aria-hidden': 'true' });
      target.append(layer);
    }
    layer.replaceChildren(...saved.map(box => markedRegion(box, false)), ...focused.map(box => markedRegion(box, true)));
  }

  refreshMarks() {
    const pages = new Set([...this.notes, ...(this.focused ? [this.focused] : [])]
      .flatMap(note => note.anchors.map(anchor => anchor.page)));
    for (const page of new Set([...pages, ...this.markedPages])) this.renderMarks(page);
    this.markedPages = pages;
  }

  showTray(open) {
    this.tray.hidden = !open;
    this.noteToggle.setAttribute('aria-expanded', String(open));
    if (open) this.refreshNotes();
  }

  refreshNotes() {
    this.noteToggle.lastChild.textContent = this.notes.length ? t('pdf.noteCount', { count: this.notes.length }) : t('pdf.notes');
    if (!this.tray.hidden) {
      const entries = this.notes.toSorted((left, right) => left.anchors[0].page - right.anchors[0].page)
        .map(note => el('article', { class: 'pdf-note-entry' },
          button(t('common.page', { page: citationPages(note) }), 'external', () => this.goTo(note.anchors[0].page, note), { kind: 'quiet' }),
          el('blockquote', {}, note.quote),
          note.note ? el('p', {}, note.note) : null,
          el('footer', {},
            button(t('pdf.quote'), 'quote', () => this.options.onQuote(note), { kind: 'quiet' }),
            iconButton(t('pdf.editNote'), 'edit', () => this.edit(note), { kind: 'small' }),
            iconButton(t('pdf.deleteAnnotation'), 'remove', () => this.options.confirmDelete(() => this.remove(note.id)), { kind: 'small' }))));
      if (!entries.length) entries.push(el('p', { class: 'pdf-note-empty' }, t('pdf.noteHint')));
      this.tray.replaceChildren(
        el('header', {}, el('h3', {}, t('pdf.markup')), iconButton(t('pdf.closeNotes'), 'close', () => this.showTray(false), { kind: 'small' })),
        ...entries);
    }
    this.refreshMarks();
  }

  edit(citation) {
    this.options.editNote(citation, note => this.save({ ...citation, note }));
  }

  async save(citation) {
    await this.annotationLoad;
    const saved = citation.id ? await this.options.api(this.endpoint + '/' + citation.id, { method: 'PATCH', data: { note: citation.note } }) :
      await this.options.api(this.endpoint, { method: 'POST', data: citation });
    if (citation.id) this.notes = this.notes.map(item => item.id === saved.id ? saved : item);
    else this.notes.push(saved);
    this.refreshNotes();
    this.options.onSaved(saved.note ? t('pdf.savedNote') : t('pdf.savedUnderline'));
  }

  async remove(id) {
    await this.options.api(this.endpoint + '/' + id, { method: 'DELETE' });
    this.notes = this.notes.filter(note => note.id !== id);
    this.refreshNotes();
  }

  dispose() {
    this.abort.abort();
    this.observer.disconnect();
    cancelAnimationFrame(this.selectionFrame);
    clearTimeout(this.focusTimer);
    this.viewer.setDocument(null);
    this.viewer.l10n.destroy().catch(() => {});
    this.loading?.destroy().catch(() => {});
  }
}
