import { spreadsheetFile } from './spreadsheet.ts';
type XmlElement = {
  getElementsByTagName(name: string): Iterable<XmlElement>;
  getAttribute(name: string): string | null;
  textContent: string | null;
};
import { record } from '../../shared/contracts/validation.ts';
import type {
  ReadDocumentRequest,
  CreateDocumentRequest,
  ReadPageRequest,
} from './worker-contract.ts';
import { parseFileWorkerRequest } from './worker-contract.ts';
import { parentPort, workerData } from 'node:worker_threads';
import { unzipSync, strFromU8 } from 'fflate';
import { parseHTML, DOMParser } from 'linkedom';
import { Readability } from '@mozilla/readability';

const boundedText = (value: unknown, max = 10000) => {
  if (typeof value !== 'string' || value.length > max || value.includes('\0'))
    throw new Error('Invalid document text');
  return value;
};
function officeFiles(bytes: Uint8Array) {
  let total = 0,
    count = 0;
  return unzipSync(bytes, {
    filter: (entry) => {
      total += entry.originalSize;
      if (total > 24_000_000 || ++count > 2000 || entry.originalSize > 8_000_000)
        throw new Error('Document expansion limit exceeded');
      if (entry.name.includes('..') || entry.name.startsWith('/') || entry.name.includes('\\'))
        throw new Error('Invalid document archive path');
      return /^(\[Content_Types\]\.xml|word\/document\.xml|ppt\/slides\/slide\d+\.xml|xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/sheet\d+\.xml))$/.test(
        entry.name,
      );
    },
  });
}
function xml(bytes: Uint8Array<ArrayBufferLike>) {
  const text = strFromU8(bytes);
  if (/<!DOCTYPE|<!ENTITY/i.test(text))
    throw new Error('Document entity declarations are unsupported');
  return new DOMParser().parseFromString(text, 'text/xml');
}
const elements = (
  document: { getElementsByTagName(name: string): Iterable<XmlElement> },
  name: string,
) => [...document.getElementsByTagName(name)];
const textRuns = (node: XmlElement, tag: string) =>
  elements(node, tag)
    .map((n) => n.textContent)
    .join('');
function readOffice(input: ReadDocumentRequest) {
  const files = officeFiles(new Uint8Array(input.bytes));
  let sections = [];
  if (files['word/document.xml']) {
    const doc = xml(files['word/document.xml']);
    sections = [
      {
        title: 'Document',
        text: elements(doc, 'w:p')
          .map((p) => textRuns(p, 'w:t'))
          .join('\n'),
      },
    ];
  } else if (files['xl/workbook.xml']) {
    const shared = files['xl/sharedStrings.xml']
      ? elements(xml(files['xl/sharedStrings.xml']), 'si').map((si) => textRuns(si, 't'))
      : [];
    const names = elements(xml(files['xl/workbook.xml']), 'sheet');
    const rels = files['xl/_rels/workbook.xml.rels']
      ? elements(xml(files['xl/_rels/workbook.xml.rels']), 'Relationship')
      : [];
    for (const name of names) {
      const target = rels
        .find((r) => r.getAttribute('Id') === name.getAttribute('r:id'))
        ?.getAttribute('Target');
      const path = target?.startsWith('/xl/')
        ? target.slice(1)
        : target?.startsWith('worksheets/')
          ? 'xl/' + target
          : null;
      if (!path || !files[path]) continue;
      const rows = elements(xml(files[path]), 'row');
      sections.push({
        title: name.getAttribute('name') || 'Sheet',
        text: rows
          .map((row) =>
            elements(row, 'c')
              .map((cell) => {
                const type = cell.getAttribute('t'),
                  value = elements(cell, 'v')[0]?.textContent ?? '',
                  formula = elements(cell, 'f')[0]?.textContent;
                const text =
                  type === 's'
                    ? (shared[Number(value)] ?? '')
                    : type === 'inlineStr'
                      ? textRuns(cell, 't')
                      : value;
                return `${cell.getAttribute('r')}: ${formula ? '=' + formula + ' [cached: ' + text + ']' : text}`;
              })
              .join(' | '),
          )
          .join('\n'),
      });
    }
  } else {
    for (const path of Object.keys(files)
      .filter((p) => /^ppt\/slides\/slide\d+\.xml$/.test(p))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))) {
      sections.push({
        title: path.split('/').at(-1)!.replace('.xml', ''),
        text: elements(xml(files[path]), 'a:p')
          .map((p) => textRuns(p, 'a:t'))
          .join('\n'),
      });
    }
  }
  if (!sections.length) throw new Error('Use a readable DOCX, XLSX or PPTX document');
  const full = sections.map((section) => `## ${section.title}\n${section.text}`).join('\n\n');
  return {
    text: full.slice(0, 60000),
    truncated: full.length > 60000,
    sectionCount: sections.length,
    notice:
      'Text and cell values only. Images, layout, charts and macros are not rendered or executed. Formula values may be stale cached values.',
  };
}
async function createOffice(input: CreateDocumentRequest) {
  const { format, title } = input;
  boundedText(title, 200);
  let bytes,
    preview = `# ${title}\n\n`;
  if (format === 'docx') {
    if (
      !Array.isArray(input.paragraphs) ||
      !input.paragraphs.length ||
      input.paragraphs.length > 200
    )
      throw new Error('Provide 1–200 paragraphs');
    const paragraphs = input.paragraphs.map((p: unknown) => boundedText(p));
    const { Document, Paragraph, Packer, HeadingLevel } = await import('docx');
    bytes = await Packer.toBuffer(
      new Document({
        sections: [
          {
            children: [
              new Paragraph({ text: title, heading: HeadingLevel.TITLE }),
              ...paragraphs.map((text: string) => new Paragraph(text)),
            ],
          },
        ],
      }),
    );
    preview += paragraphs.join('\n\n');
  } else if (format === 'xlsx') {
    const workbook = spreadsheetFile(input.sheets);
    bytes = workbook.bytes;
    preview += workbook.preview;
  } else if (format === 'pptx') {
    if (!Array.isArray(input.slides) || !input.slides.length || input.slides.length > 30)
      throw new Error('Provide 1–30 slides');
    const { default: PptxModule } = await import('pptxgenjs');
    // The package's CJS default constructor is exposed under Node's dynamic-import
    // default; its declaration describes the constructor rather than that wrapper.
    if (typeof PptxModule !== 'function') throw new Error('Presentation library unavailable');
    const PptxGenJS = PptxModule as unknown as typeof import('pptxgenjs').default;
    const deck = new PptxGenJS();
    deck.layout = 'LAYOUT_WIDE';
    deck.title = title;
    for (const value of input.slides) {
      const item = record(value);
      const heading = boundedText(item.title, 120);
      if (!Array.isArray(item.bullets) || item.bullets.length > 6)
        throw new Error('Use at most six short bullets per slide');
      const bullets = item.bullets.map((value: unknown) => boundedText(value, 240)),
        slide = deck.addSlide();
      slide.background = { color: 'F8F8FA' };
      slide.addText(heading, {
        x: 0.6,
        y: 0.4,
        w: 12.1,
        h: 0.9,
        fontSize: 28,
        bold: true,
        color: '191B20',
        breakLine: false,
        fit: 'shrink',
      });
      slide.addText(
        bullets.map((text: string) => ({ text, options: { bullet: true, breakLine: true } })),
        {
          x: 0.8,
          y: 1.6,
          w: 11.7,
          h: 5.2,
          fontSize: 20,
          color: '30343B',
          paraSpaceAfter: 16,
          fit: 'shrink',
        },
      );
      preview += `## ${heading}\n${bullets.map((text: string) => '- ' + text).join('\n')}\n\n`;
    }
    const output = await deck.write({ outputType: 'nodebuffer', compression: true });
    if (!(output instanceof Uint8Array))
      throw new Error('Document writer returned unsupported bytes');
    bytes = Buffer.from(output);
  } else throw new Error('Unsupported document format');
  if (bytes.length > 4_000_000 || preview.length > 300000)
    throw new Error('Generated document exceeds its size limit');
  return { base64: bytes.toString('base64'), preview, format };
}
function readPage(input: ReadPageRequest) {
  const { document } = parseHTML(input.html);
  // DOM parser is inert: scripts and remote resources never execute or load.
  for (const node of document.querySelectorAll('script,style,iframe,object,embed,form'))
    node.remove();
  const title = document.title || input.url;
  let article;
  try {
    article = new Readability(document.cloneNode(true) as Document, {
      maxElemsToParse: 20000,
      disableJSONLD: true,
    }).parse();
  } catch {}
  const text = (article?.textContent || document.body?.textContent || '')
    .replace(/\n[ \t]+/g, '\n')
    .trim();
  const links = [];
  for (const anchor of document.querySelectorAll('a[href]')) {
    let url;
    try {
      url = new URL(anchor.getAttribute('href')!, input.url);
    } catch {
      continue;
    }
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.href.length > 2000
    )
      continue;
    links.push({ text: anchor.textContent.trim().slice(0, 200), url: url.href });
    if (links.length >= 40) break;
  }
  return {
    title: String(article?.title || title).slice(0, 300),
    text: text.slice(0, 60000),
    truncated: text.length > 60000,
    links,
  };
}
try {
  const input = parseFileWorkerRequest(workerData as unknown);
  const result =
    input.kind === 'page'
      ? readPage(input)
      : input.kind === 'read'
        ? readOffice(input)
        : await createOffice(input);
  parentPort!.postMessage(result);
} catch {
  parentPort!.postMessage({
    error: 'Unable to process this document or page within supported format and size limits.',
  });
}
