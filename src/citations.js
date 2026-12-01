import { requireValue } from './util.js';

export function readCitation(value) {
  const { quote, note = '', anchors } = value ?? {};
  requireValue(typeof quote === 'string' && quote.trim() && quote.length <= 12_000, '引用需要包含最多 12,000 字的原文。');
  requireValue(typeof note === 'string' && note.length <= 4000, '每条批注最多 4,000 字。');
  requireValue(Array.isArray(anchors) && anchors.length > 0 && anchors.length <= 20, '引用需要包含有效的 PDF 选区。');
  const seen = new Set();
  let boxes = 0;
  const locations = anchors.map(anchor => {
    const { page, rects } = anchor ?? {};
    requireValue(Number.isInteger(page) && page >= 1 && page <= 10_000 && !seen.has(page), 'PDF 页码无效。');
    seen.add(page);
    requireValue(Array.isArray(rects) && rects.length > 0, 'PDF 选区无效。');
    boxes += rects.length;
    requireValue(boxes <= 1500, 'PDF 选区太多，请缩短引用。');
    return { page, rects: rects.map(box => {
      requireValue(Array.isArray(box) && box.length === 4 && box.every(Number.isFinite), 'PDF 选区无效。');
      const [left, top, width, height] = box;
      requireValue(left >= 0 && top >= 0 && width > 0 && height > 0 &&
        left + width <= 1.00001 && top + height <= 1.00001, 'PDF 选区超出页面。');
      return [left, top, width, height];
    }) };
  });
  return { quote: quote.trim(), note: note.trim(), anchors: locations.sort((a, b) => a.page - b.page) };
}

export function readCitations(values = []) {
  requireValue(Array.isArray(values) && values.length <= 20, '一次最多提交 20 条引用。');
  const citations = values.map(readCitation);
  requireValue(citations.reduce((length, item) => length + item.quote.length + item.note.length, 0) <= 60_000,
    '引用和批注合计最多 60,000 字。');
  return citations;
}

export function checkCitationPages(citations, pageCount) {
  requireValue(!pageCount || citations.every(item => item.anchors.every(anchor => anchor.page <= pageCount)),
    '引用页码不在当前论文中。');
}
