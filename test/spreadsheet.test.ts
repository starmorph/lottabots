import assert from 'node:assert/strict';
import test from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import { fileWorker } from '../src/files/worker-client.ts';
import { spreadsheetFile } from '../src/files/spreadsheet.ts';

test('spreadsheet exports keep literal strings, typed cells, whitespace and wide rows on separate sheets', async () => {
  const sheets = [
    {
      name: 'A & "B"',
      rows: [
        ['=1+2', 'constructor', null, 42, false],
        ['<f>1</f>', '  text  ', '🌱'],
      ],
    },
    { name: 'More', rows: [[], Array.from({ length: 50 }, (_, i) => i)] },
  ];
  const result = await fileWorker({ kind: 'create', format: 'xlsx', title: 'Example', sheets });
  const bytes = Buffer.from(result.base64, 'base64');
  const parts = unzipSync(bytes);
  const xml = strFromU8(parts['xl/worksheets/sheet1.xml']);
  assert.doesNotMatch(xml, /<f[ >]/);
  assert.match(xml, /  text  /);
  assert.match(xml, /<c r="E1" t="b"><v>0/);
  const read = await fileWorker({ kind: 'read', bytes });
  assert.equal(read.sectionCount, 2);
  assert.match(read.text, /A1: =1\+2.*B1: constructor.*D1: 42.*A2: <f>1<\/f>.*C2: 🌱/s);
  assert.match(read.text, /Z2: 25.*AA2: 26.*AX2: 49/);
});

test('spreadsheet export rejects unsupported inputs before compression', () => {
  const sheet = { name: 'Sheet', rows: [[1]] };
  for (const input of [
    [],
    [sheet, { ...sheet, name: 'SHEET' }],
    [{ ...sheet, name: 'A/B' }],
    ...[[{ formula: '1' }], [Number.NaN], ['\0'], ['x'.repeat(4001)], Array(51).fill(1)].map(
      (row) => [{ ...sheet, rows: [row] }],
    ),
    [{ ...sheet, rows: Array(401).fill(Array(50).fill(1)) }],
    [{ ...sheet, rows: Array(100).fill(['x'.repeat(4000)]) }],
  ])
    assert.throws(() => spreadsheetFile(input));
});
