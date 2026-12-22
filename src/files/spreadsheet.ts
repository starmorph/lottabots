import { strToU8, zipSync } from 'fflate';
import { record } from '../../shared/contracts/validation.ts';

const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const spreadsheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const packageBase = 'http://schemas.openxmlformats.org/package/2006';
const contentType = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
const xml = (body: string) =>
  strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' + body);

function escapeText(value: string) {
  if (!value.isWellFormed()) throw new Error('Unsupported spreadsheet text');
  for (const char of value) {
    const code = char.charCodeAt(0);
    if ((code < 32 && ![9, 10, 13].includes(code)) || code === 0xfffe || code === 0xffff)
      throw new Error('Unsupported spreadsheet text');
  }
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\r', '&#13;');
}

function parseCell(value: unknown) {
  if (
    value === null ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    (typeof value === 'string' && value.length <= 4000)
  )
    return value;
  throw new Error('Invalid spreadsheet cell');
}

function cell(value: ReturnType<typeof parseCell>, column: number, row: number) {
  if (value === null) return '';
  // Input is capped at 50 columns, A through AX.
  const label = (column >= 26 ? 'A' : '') + String.fromCharCode(65 + (column % 26));
  const start = '<c r="' + label + (row + 1) + '"';
  if (typeof value === 'string')
    return (
      start + ' t="inlineStr"><is><t xml:space="preserve">' + escapeText(value) + '</t></is></c>'
    );
  if (typeof value === 'boolean') return start + ' t="b"><v>' + Number(value) + '</v></c>';
  return start + '><v>' + value + '</v></c>';
}

/** Fixed XLSX parts only. Cell values never become formulas, links, paths or relationships. */
export function spreadsheetFile(input: unknown) {
  if (!Array.isArray(input) || !input.length || input.length > 10)
    throw new Error('Provide 1–10 sheets');
  const files: Record<string, Uint8Array> = {};
  const names = new Set<string>();
  const sheets: string[] = [],
    relationships: string[] = [],
    overrides: string[] = [];
  let cells = 0,
    preview = '';
  for (const [index, sheet] of input.entries()) {
    const { name, rows } = record(sheet);
    if (
      typeof name !== 'string' ||
      !name.trim() ||
      name.length > 31 ||
      /[[\]:*?/\\\r\n\t]|^'|'$/.test(name) ||
      names.has(name.toLowerCase())
    )
      throw new Error('Invalid or duplicate sheet name');
    names.add(name.toLowerCase());
    if (!Array.isArray(rows) || rows.length > 1000) throw new Error('Sheet row limit exceeded');
    const id = index + 1,
      path = `worksheets/sheet${id}.xml`;
    sheets.push(`<sheet name="${escapeText(name)}" sheetId="${id}" r:id="rId${id}"/>`);
    relationships.push(`<Relationship Id="rId${id}" Type="${office}/worksheet" Target="${path}"/>`);
    overrides.push(`<Override PartName="/xl/${path}" ContentType="${contentType}.worksheet+xml"/>`);
    preview += `## ${name}\n\n`;
    const data: string[] = [];
    let width = 0;
    for (const [r, row] of rows.entries()) {
      if (!Array.isArray(row) || row.length > 50 || (cells += row.length) > 20000)
        throw new Error('Sheet cell limit exceeded');
      width = Math.max(width, row.length);
      const values = row.map(parseCell);
      data.push(`<row r="${r + 1}">${values.map((value, c) => cell(value, c, r)).join('')}</row>`);
      preview += values.map((v) => String(v ?? '').replace(/[|\n]/g, ' ')).join(' | ') + '\n';
      if (preview.length > 300000) throw new Error('Spreadsheet exceeds preview limit');
    }
    const columns = width
      ? `<cols><col min="1" max="${width}" width="24" customWidth="1"/></cols>`
      : '';
    files['xl/' + path] = xml(
      `<worksheet xmlns="${spreadsheet}">${columns}<sheetData>${data.join('')}</sheetData></worksheet>`,
    );
  }
  files['[Content_Types].xml'] = xml(`<Types xmlns="${packageBase}/content-types">
    <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
    <Default Extension="xml" ContentType="application/xml"/>
    <Override PartName="/xl/workbook.xml" ContentType="${contentType}.sheet.main+xml"/>
    ${overrides.join('')}</Types>`);
  files['_rels/.rels'] = xml(`<Relationships xmlns="${packageBase}/relationships">
    <Relationship Id="rId1" Type="${office}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  files['xl/workbook.xml'] = xml(
    `<workbook xmlns="${spreadsheet}" xmlns:r="${office}"><sheets>${sheets.join('')}</sheets></workbook>`,
  );
  files['xl/_rels/workbook.xml.rels'] = xml(
    `<Relationships xmlns="${packageBase}/relationships">${relationships.join('')}</Relationships>`,
  );
  return { bytes: Buffer.from(zipSync(files)), preview };
}
