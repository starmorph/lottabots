import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import { assertModelMediaBudget } from '../src/media.ts';
import type { TranscriptMessage } from '../shared/contracts/model.ts';

test('effective replay media is counted and remote provider sources are rejected', async () => {
  const message: TranscriptMessage = { role: 'assistant', content: [], modelMessages: [{
    role: 'assistant', content: [{ type: 'image', source: { type: 'data', mimeType: 'image/png', value: 'a'.repeat(12_000_001) } }],
  }] };
  await assert.rejects(assertModelMediaBudget([message]), /12 MB/);
  for (const source of [{ type: 'file' as const, value: 'file-foreign' }, { type: 'url' as const, value: 'https://example.com/file.pdf' }])
    await assert.rejects(assertModelMediaBudget([{ role: 'assistant', content: [], modelMessages: [{ role: 'assistant', content: [{ type: 'document', source }] }] }]), /not URLs or provider files/);
  await assert.rejects(assertModelMediaBudget([{ role: 'assistant', content: [], modelMessages: [{ role: 'assistant', content: '', metadata: {
    geminiParts: [{ inlineData: { mimeType: 'image/png', data: 'a'.repeat(12_000_001) } }],
  } }] }]), /12 MB/);
  await assert.rejects(assertModelMediaBudget([{ role: 'assistant', content: [], modelMessages: [{ role: 'assistant', content: '', metadata: {
    geminiParts: [{ fileData: { fileUri: 'gs://foreign/file' } }],
  } }] }]), /Provider file replay/);
});

test('PDF replay cannot bypass the total page budget', async () => {
  const pdf = await PDFDocument.create();
  for (let page = 0; page < 60; page++) pdf.addPage([10, 10]);
  const value = Buffer.from(await pdf.save()).toString('base64');
  const message: TranscriptMessage = { role: 'assistant', content: [], modelMessages: [{ role: 'assistant', content: [
    { type: 'document', source: { type: 'data', mimeType: 'application/pdf', value } },
    { type: 'document', source: { type: 'data', mimeType: 'application/pdf', value } },
  ] }] };
  await assert.rejects(assertModelMediaBudget([message]), /100-page total/);
});
