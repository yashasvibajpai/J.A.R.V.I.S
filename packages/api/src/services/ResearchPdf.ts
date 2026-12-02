import PDFDocument from 'pdfkit';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const colors = {
  ink: '#192832', teal: '#175B60', lightTeal: '#EFF6F5', subtle: '#4E616C', rule: '#D6E0E3',
  amber: '#775015', red: '#913C43', white: '#FFFFFF',
};
const margin = 68;
const lineGap = 4;
type Span = { text: string; bold?: boolean; href?: string; color?: string };
type Block = { kind: 'title' | 'section' | 'heading' | 'paragraph' | 'meta' | 'bullet' | 'quote' | 'code' | 'rule';
  spans: Span[]; lines: number[]; indent?: number };
type Table = { kind: 'table'; separator: number; rows: { cells: Span[][]; line: number }[] };
type Item = Block | Table;
type PageMapping = (page: number, lines: number[]) => void;

function plain(value: string): string {
  return value.replace(/\\([\\`*_[\]<>|])/g, '$1').replace(/`([^`]+)`/g, '$1');
}

function parseSpans(value: string): Span[] {
  const parts: Span[] = [];
  const pattern = /\[((?:\\.|[^\]\\])+)\]\(<?(https?:\/\/[^>\s]+?)>?\)|\*\*([^*]+)\*\*/gi;
  let cursor = 0;
  for (const match of value.matchAll(pattern)) {
    if (match.index > cursor) parts.push({ text: plain(value.slice(cursor, match.index)) });
    if (match[2]) parts.push({ text: plain(match[1]), href: match[2], color: colors.teal });
    else {
      const label = plain(match[3]);
      const color = /^disputed\b/i.test(label) ? colors.red
        : /^(?:single source|partially answered|source access needed)\b/i.test(label) ? colors.amber : undefined;
      parts.push({ text: label, bold: true, color });
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < value.length) parts.push({ text: plain(value.slice(cursor)) });
  return parts;
}

function parse(markdown: string): Item[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: Item[] = [];
  let cursor = 0;
  while (cursor < lines.length) {
    const index = cursor++;
    const raw = lines[index];
    const content = raw.trim();
    if (!content || /^<!-- jarvis:claims [^>]+ -->$/.test(content)) continue;
    if (/^\|.*\|$/.test(content) && /^\s*\|\s*:?-+/.test(lines[cursor] ?? '')) {
      const row = (text: string, line: number) => ({
        cells: text.trim().slice(1, -1).split(/(?<!\\)\|/).map(cell => parseSpans(cell.trim())), line,
      });
      const rows = [row(content, index)];
      cursor++;
      while (/^\s*\|.*\|\s*$/.test(lines[cursor] ?? '')) {
        rows.push(row(lines[cursor], cursor));
        cursor++;
      }
      blocks.push({ kind: 'table', rows, separator: index + 1 });
      continue;
    }
    if (content.startsWith('```')) {
      const code: string[] = [];
      while (cursor < lines.length && !lines[cursor].trim().startsWith('```')) code.push(lines[cursor++]);
      if (cursor < lines.length) cursor++;
      for (const [offset, line] of code.entries()) {
        const sourceLines = [index + offset + 1];
        if (offset === 0) sourceLines.unshift(index);
        if (offset === code.length - 1 && lines[cursor - 1]?.trim().startsWith('```')) sourceLines.push(cursor - 1);
        blocks.push({ kind: 'code', spans: [{ text: line }], lines: sourceLines });
      }
      continue;
    }

    const heading = /^(#{1,6})\s+(.+)$/.exec(content);
    const list = /^([-*+]|\d+\.)\s+(.+)$/.exec(content);
    let kind: Block['kind'] = 'paragraph';
    let value = content;
    let indent: number | undefined;
    if (heading) {
      kind = heading[1].length === 1 ? 'title' : heading[1].length === 2 ? 'section' : 'heading';
      value = heading[2];
    } else if (list) {
      kind = 'bullet';
      value = `${/^\d/.test(list[1]) ? list[1] : '•'}  ${list[2]}`;
      indent = raw.startsWith('  ') ? 24 : 9;
    } else if (content.startsWith('> ')) {
      kind = 'quote';
      value = content.slice(2);
    } else if (/^\*[^*].*[^*]\*$/.test(content)) {
      kind = 'meta';
      value = content.slice(1, -1);
    } else if (/^(?:---|___|\*\*\*)$/.test(content)) {
      kind = 'rule';
      value = '';
    }
    blocks.push({ kind, spans: parseSpans(value), lines: [index], indent });
  }
  return blocks;
}

function scriptOf(text: string): string {
  if (/[\u0900-\u097f]/u.test(text)) return 'devanagari';
  if (/[\u0400-\u052f]/u.test(text)) return /[\u0460-\u052f]/u.test(text) ? 'cyrillic-ext' : 'cyrillic';
  if (/[\u1f00-\u1fff]/u.test(text)) return 'greek-ext';
  if (/[\u0370-\u03ff]/u.test(text)) return 'greek';
  if (/[\u1ea0-\u1ef9]/u.test(text)) return 'vietnamese';
  if (/[\u0100-\u024f]/u.test(text)) return 'latin-ext';
  return 'latin';
}

const styles: Record<Block['kind'], { size: number; leading: number; before: number; after: number; bold?: boolean; color: string }> = {
  title: { size: 26, leading: 34, before: 1, after: 14, bold: true, color: colors.ink },
  section: { size: 16, leading: 23, before: 13, after: 6, bold: true, color: colors.teal },
  heading: { size: 12, leading: 17, before: 6, after: 5, bold: true, color: colors.ink },
  paragraph: { size: 10.5, leading: 15, before: 0, after: 9, color: colors.ink },
  meta: { size: 9, leading: 13, before: 0, after: 7, color: colors.subtle },
  bullet: { size: 10, leading: 15, before: 0, after: 6, color: colors.ink },
  quote: { size: 10.5, leading: 16, before: 1, after: 9, color: colors.subtle },
  code: { size: 9, leading: 13, before: 0, after: 2, color: colors.ink },
  rule: { size: 10, leading: 10, before: 3, after: 3, color: colors.rule },
};

type Run = Span & { font: string; width: number };

function layout(markdown: string, title?: string, onBlock?: PageMapping): PDFKit.PDFDocument {
  const doc = new PDFDocument({ size: 'A4', margin, bufferPages: true, info: { Title: title || 'Research briefing', Author: 'JARVIS' } });
  const width = doc.page.width - 2 * margin;
  const bottom = doc.page.height - margin;
  const registered = new Set<string>();
  const fallback = process.env.JARVIS_RESEARCH_PDF_FONT?.trim();
  const selectFont = (text: string, bold: boolean) => {
    const script = scriptOf(text);
    const custom = fallback && /[^\u0000-\u052f\u0900-\u097f\u1e00-\u1fff\u2000-\u22ff]/u.test(text);
    const key = custom ? 'custom' : `${script}-${bold ? 700 : 400}`;
    if (!registered.has(key)) {
      doc.registerFont(key, custom ? fallback! : require.resolve(`@fontsource/noto-sans/files/noto-sans-${key}-normal.woff`));
      registered.add(key);
    }
    return key;
  };

  function wrap(spans: Span[], size: number, available: number, bold = false): Run[][] {
    const lines: Run[][] = [[]];
    let used = 0;
    const addLine = () => { lines.push([]); used = 0; };
    const add = (span: Span, text: string) => {
      if (!text.trim() && used === 0) return;
      const font = selectFont(text, span.bold ?? bold);
      doc.font(font).fontSize(size);
      const measured = doc.widthOfString(text);
      if (used && used + measured > available) addLine();
      if (!text.trim() && used === 0) return;
      lines.at(-1)!.push({ ...span, text, font, width: measured });
      used += measured;
    };
    for (const span of spans) {
      for (const word of span.text.match(/\S+|[^\S\n]+|\n/gu) ?? []) {
        if (word === '\n') { addLine(); continue; }
        const font = selectFont(word, span.bold ?? bold);
        doc.font(font).fontSize(size);
        if (doc.widthOfString(word) > available) {
          for (const char of word) add(span, char);
        } else add(span, word);
      }
    }
    return lines;
  }

  function draw(runs: Run[], x: number, y: number, size: number, color: string) {
    for (const item of runs) {
      doc.font(item.font).fontSize(size).fillColor(item.color || color)
        .text(item.text, x, y, { lineBreak: false, underline: Boolean(item.href), link: item.href });
      x += item.width;
    }
  }

  let page = 1;
  let y = margin;
  const background = () => doc.rect(0, 0, doc.page.width, doc.page.height).fill(colors.white);
  background();
  const newPage = () => { doc.addPage(); background(); page++; y = margin; };
  const ensure = (required: number) => { if (y > margin && y + required > bottom) newPage(); };
  let bottomLine = false;
  let titleSeen = false;

  const items = parse(markdown);
  for (const [index, block] of items.entries()) {
    if (block.kind === 'table') {
      const header = block.rows[0];
      const columns = header.cells.length;
      const columnWidth = width / columns;
      const tableLayout = (row: typeof header, bold: boolean) => row.cells.slice(0, columns)
        .map(cell => wrap(cell, 9, columnWidth - 14, bold));
      const headerCells = tableLayout(header, true);
      const rowHeight = (cells: Run[][][]) => Math.max(1, ...cells.map(cell => cell.length)) * 13 + 12;
      const headerHeight = rowHeight(headerCells);
      const drawRow = (cells: Run[][][], sourceLines: number[], bold: boolean, height: number) => {
        if (bold) doc.rect(margin, y, width, height).fill(colors.lightTeal);
        if (sourceLines.length) onBlock?.(page, sourceLines);
        cells.forEach((cell, column) => cell.forEach((runs, i) => draw(runs, margin + column * columnWidth + 7, y + 5 + i * 13, 9, colors.ink)));
        doc.moveTo(margin, y + height).lineTo(margin + width, y + height).lineWidth(0.4).stroke(colors.rule);
        y += height;
      };
      ensure(headerHeight + (block.rows[1] ? Math.min(25, rowHeight(tableLayout(block.rows[1], false))) : 0));
      drawRow(headerCells, [header.line, block.separator], true, headerHeight);
      for (const row of block.rows.slice(1)) {
        const cells = tableLayout(row, false);
        let offset = 0;
        const totalLines = Math.max(1, ...cells.map(cell => cell.length));
        while (offset < totalLines) {
          if (y + 25 > bottom) {
            newPage();
            drawRow(headerCells, [], true, headerHeight);
          }
          const count = Math.max(1, Math.floor((bottom - y - 12) / 13));
          const end = Math.min(totalLines, offset + count);
          drawRow(cells.map(cell => cell.slice(offset, end)), [row.line], false, (end - offset) * 13 + 12);
          offset = end;
        }
      }
      y += 10;
      bottomLine = false;
      continue;
    }

    const style = styles[block.kind];
    if (block.kind === 'rule') {
      ensure(14);
      onBlock?.(page, block.lines);
      y += 6;
      doc.moveTo(margin, y).lineTo(margin + width, y).lineWidth(0.6).stroke(colors.rule);
      y += 8;
      continue;
    }
    const indent = block.indent ?? (block.kind === 'quote' ? 12 : 0);
    const highlight = bottomLine && block.kind === 'paragraph';
    const pad = highlight ? 11 : 0;
    const lines = wrap(block.spans, style.size, width - indent - 2 * pad, style.bold);
    const isHeading = ['title', 'section', 'heading'].includes(block.kind);
    const size = style.leading * lines.length;
    const next = items[index + 1];
    let following = 30;
    if (isHeading && next && next.kind !== 'table') {
      const nextStyle = styles[next.kind];
      const nextPad = block.kind === 'section' && /^bottom line$/i.test(block.spans.map(span => span.text).join('')) ? 22 : 0;
      const nextLines = wrap(next.spans, nextStyle.size, width - (next.indent ?? 0) - nextPad, nextStyle.bold).length;
      following = style.after + nextStyle.before + nextPad + (nextLines <= 6 ? nextLines : 2) * nextStyle.leading;
    }
    const keep = isHeading ? size + following : lines.length <= 6 ? size : 2 * style.leading;
    ensure(style.before + keep + 2 * pad);
    y += style.before;
    if (block.kind === 'section') {
      const label = block.spans.map(span => span.text).join('');
      doc.outline.addItem(label, { expanded: false });
      bottomLine = /^bottom line$/i.test(label);
    } else if (block.kind === 'title' && !titleSeen) {
      doc.info.Title = block.spans.map(span => span.text).join('') || doc.info.Title;
      titleSeen = true;
    }
    if (highlight && y + size + 2 * pad <= bottom) {
      doc.rect(margin, y, width, size + 2 * pad).fill(colors.lightTeal);
      doc.rect(margin, y, 2, size + 2 * pad).fill(colors.teal);
    }
    if (highlight) y += pad;
    for (const line of lines) {
      ensure(style.leading);
      onBlock?.(page, block.lines);
      draw(line, margin + indent + pad, y, style.size, style.color);
      y += style.leading;
    }
    if (highlight) { y += pad; bottomLine = false; }
    y += style.after + (highlight ? lineGap : 0);
  }

  const pages = doc.bufferedPageRange().count;
  for (let i = 0; i < pages; i++) {
    doc.switchToPage(i);
    const top = margin - 22;
    const footer = bottom + 21;
    doc.moveTo(margin, top + 11).lineTo(margin + width, top + 11).lineWidth(0.5).stroke(colors.rule);
    draw(wrap([{ text: 'JARVIS research' }], 8, width, true)[0], margin, top, 8, colors.teal);
    doc.moveTo(margin, footer - 6).lineTo(margin + width, footer - 6).lineWidth(0.5).stroke(colors.rule);
    const line = wrap([{ text: `${i + 1} / ${pages}` }], 8, width)[0];
    draw(line, margin + width - line.reduce((sum, run) => sum + run.width, 0), footer, 8, colors.subtle);
  }
  return doc;
}

export function researchPdfBuffer(markdown: string, title?: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = layout(markdown, title);
    const chunks: Buffer[] = [];
    doc.on('data', chunk => chunks.push(chunk));
    doc.on('error', reject);
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.end();
  });
}

export function mapResearchPdfPages(markdown: string, onBlock: PageMapping): void {
  const doc = layout(markdown, undefined, onBlock);
  doc.resume();
  doc.end();
}
