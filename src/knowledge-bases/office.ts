import { posix } from 'node:path';
import JSZip from 'jszip';
import WordExtractor from 'word-extractor';
import * as XLSX from 'xlsx';

// Text out of the Office formats extract.ts routes here: spreadsheets (.xlsx,
// .xls), PowerPoint (.pptx) and legacy Word (.doc). Each returns raw text;
// extract.ts normalizes it and turns a failure into an ExtractionError. The Go
// server's internal/knowledgebases/office.go writes the same shapes.

// The most a zip-based upload may unpack to. A 10 MB upload of repeated
// bytes can inflate to gigabytes, and this process also holds every WhatsApp
// session. Real documents are far below it: a 10 MB workbook unpacks to
// around 100 MB of XML.
const MAX_UNZIPPED_BYTES = 200 << 20;

// A file the format's reader refused. extract.ts reports it as unreadable.
export class UnreadableFileError extends Error {}

// Refuses a zip whose entries would unpack past MAX_UNZIPPED_BYTES. Only the
// central directory is read here: nothing is inflated.
export async function openZip(data: Buffer, what: string): Promise<JSZip> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(data);
  } catch {
    throw new UnreadableFileError(`the file is not a readable ${what}`);
  }
  let total = 0;
  for (const entry of Object.values(zip.files)) {
    // jszip keeps each entry's declared size here; it has no public getter.
    const size = (entry as unknown as { _data?: { uncompressedSize?: number } })
      ._data?.uncompressedSize;
    total += size ?? 0;
  }
  if (total > MAX_UNZIPPED_BYTES) {
    throw new UnreadableFileError(
      `the ${what} unpacks to more than ${MAX_UNZIPPED_BYTES >> 20} MB`,
    );
  }
  return zip;
}

// Every sheet as a "Sheet: <name>" block of one line per row, sheets apart
// by a blank line. Values are what Excel shows (dates and numbers as
// formatted), not the raw cell values.
export async function spreadsheet(
  data: Buffer,
  extension: string,
): Promise<string> {
  if (extension === '.xlsx') await openZip(data, '.xlsx workbook');
  let book: XLSX.WorkBook;
  try {
    book = XLSX.read(data, {
      type: 'buffer',
      dense: true,
      cellFormula: false,
      cellHTML: false,
      cellStyles: false,
      bookVBA: false,
      // Excel's default date format, which otherwise reads as m/d/yy.
      dateNF: 'yyyy-mm-dd',
    });
  } catch {
    throw new UnreadableFileError(
      `the file is not a readable ${extension} workbook`,
    );
  }
  return book.SheetNames.map((name) =>
    sheetText(
      name,
      XLSX.utils.sheet_to_json<unknown[]>(book.Sheets[name], {
        header: 1,
        raw: false,
        defval: '',
        blankrows: false,
        dateNF: 'yyyy-mm-dd',
      }),
    ),
  )
    .filter(Boolean)
    .join('\n\n');
}

// One sheet as text. Every row names its columns ("Price: 80; Stock: 4"), so
// a chunk cut from the middle of a long sheet still says what its numbers
// are. The header is the first row with two or more values: a title row
// above it ("Price list 2026") is kept as a plain line. A sheet with no such
// row is a plain list, one row per line.
export function sheetText(name: string, rows: unknown[][]): string {
  const cleaned = rows
    .map((row) => row.map((cell) => String(cell).replace(/\s+/g, ' ').trim()))
    .filter((row) => row.some(Boolean));
  if (!cleaned.length) return '';

  const plain = (row: string[]) => row.filter(Boolean).join('; ');
  const headerAt = cleaned.findIndex((row) => row.filter(Boolean).length >= 2);
  const lines = [`Sheet: ${name}`];
  if (headerAt < 0) {
    lines.push(...cleaned.map(plain));
    return lines.join('\n');
  }

  const header = cleaned[headerAt];
  lines.push(...cleaned.slice(0, headerAt).map(plain));
  const body = cleaned.slice(headerAt + 1);
  if (!body.length) lines.push(plain(header));
  for (const row of body) {
    lines.push(
      row
        .map((value, i) =>
          value && header[i] ? `${header[i]}: ${value}` : value,
        )
        .filter(Boolean)
        .join('; '),
    );
  }
  return lines.join('\n');
}

// Slides in the order they are shown, each as "Slide <n>" then its text, then
// its speaker notes. Slide numbers, dates and footers are left out: they
// repeat on every slide and say nothing.
export async function presentation(data: Buffer): Promise<string> {
  const zip = await openZip(data, '.pptx presentation');
  const read = (path: string) => zip.file(path)?.async('string');

  const slides = await slideOrder(zip);
  if (!slides.length) {
    throw new UnreadableFileError(
      'the file is not a readable .pptx presentation',
    );
  }
  const out: string[] = [];
  for (const [i, path] of slides.entries()) {
    const text = drawingText((await read(path)) ?? '');
    const notesPath = await related(zip, path, '/notesSlide');
    const notes = notesPath ? drawingText((await read(notesPath)) ?? '') : '';
    if (!text && !notes) continue;
    out.push(
      [`Slide ${i + 1}`, text, notes ? `Notes: ${notes}` : '']
        .filter(Boolean)
        .join('\n'),
    );
  }
  return out.join('\n\n');
}

// The slide parts as presentation.xml lists them; by file number if that list
// can't be read.
async function slideOrder(zip: JSZip): Promise<string[]> {
  const listed =
    (await zip.file('ppt/presentation.xml')?.async('string')) ?? '';
  const targets = await relationships(zip, 'ppt/presentation.xml');
  const ordered = [...listed.matchAll(/<p:sldId\b[^>]*>/g)]
    .map((m) => attribute(m[0], 'r:id'))
    .map((id) => targets.get(id)?.target)
    .filter((path): path is string => !!path && !!zip.file(path));
  if (ordered.length) return ordered;

  const number = (path: string) => Number(/(\d+)\.xml$/.exec(path)?.[1] ?? 0);
  return Object.keys(zip.files)
    .filter((path) => /^ppt\/slides\/slide\d+\.xml$/.test(path))
    .sort((a, b) => number(a) - number(b));
}

// The part a relationship of the given type points to from part, if any.
async function related(zip: JSZip, part: string, typeSuffix: string) {
  for (const rel of (await relationships(zip, part)).values()) {
    if (rel.type.endsWith(typeSuffix) && zip.file(rel.target))
      return rel.target;
  }
  return undefined;
}

// A part's relationships by id, targets resolved to paths in the zip.
async function relationships(zip: JSZip, part: string) {
  const dir = posix.dirname(part);
  const relsPath = posix.join(dir, '_rels', `${posix.basename(part)}.rels`);
  const xml = (await zip.file(relsPath)?.async('string')) ?? '';
  const out = new Map<string, { type: string; target: string }>();
  for (const [tag] of xml.matchAll(/<Relationship\b[^>]*>/g)) {
    const target = attribute(tag, 'Target');
    if (!target || attribute(tag, 'TargetMode') === 'External') continue;
    out.set(attribute(tag, 'Id'), {
      type: attribute(tag, 'Type'),
      target: target.startsWith('/')
        ? target.slice(1)
        : posix.normalize(posix.join(dir, target)),
    });
  }
  return out;
}

function attribute(tag: string, name: string): string {
  const match = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return match ? decodeXml(match[1]) : '';
}

// Placeholders that repeat on every slide rather than carry content.
const BOILERPLATE = /<p:ph\b[^>]*\btype="(?:sldNum|dt|ftr|hdr|sldImg)"/;

// The text of a slide or notes part: one line per paragraph, in document
// order, table cells included.
function drawingText(xml: string): string {
  const content = xml
    .replace(/<p:sp\b[\s\S]*?<\/p:sp>/g, (shape) =>
      BOILERPLATE.test(shape) ? '' : shape,
    )
    .replace(/<a:p\s*\/>/g, '');
  const lines: string[] = [];
  for (const [, paragraph] of content.matchAll(
    /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g,
  )) {
    let line = '';
    for (const run of paragraph.matchAll(
      /<a:br\b[^>]*\/?>|<a:t(?:\s[^>]*)?>([^<]*)<\/a:t>/g,
    )) {
      line += run[0].startsWith('<a:br') ? '\n' : decodeXml(run[1]);
    }
    if (line.trim()) lines.push(line.trim());
  }
  return lines.join('\n');
}

function decodeXml(text: string): string {
  return text.replace(
    /&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi,
    (_, e: string) => {
      if (e[0] === '#') {
        const code =
          e[1].toLowerCase() === 'x'
            ? parseInt(e.slice(2), 16)
            : parseInt(e.slice(1), 10);
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
      }
      return (
        { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[e.toLowerCase()] ??
        ''
      );
    },
  );
}

// The words of a Word 97-2003 document: its body, then footnotes, endnotes
// and text boxes. Headers and footers are left out, like slide footers.
export async function legacyWord(data: Buffer): Promise<string> {
  let doc: WordExtractor.Document;
  try {
    doc = await new WordExtractor().extract(data);
  } catch {
    throw new UnreadableFileError(
      'the file is not a readable .doc document (if it is password protected, remove the password first)',
    );
  }
  return [
    doc.getBody(),
    doc.getTextboxes({ includeHeadersAndFooters: false, includeBody: true }),
    doc.getFootnotes(),
    doc.getEndnotes(),
  ]
    .map((part) => part.trim())
    .filter(Boolean)
    .join('\n\n');
}
