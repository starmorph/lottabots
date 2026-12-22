import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCollapsedSections, toggleCollapsedSection } from '../web/lib/collapsed-sections.ts';

test('stored sidebar sections keep only string keys and tolerate bad storage', () => {
  assert.deepEqual(
    [...parseCollapsedSections('["pinned","section:",3,null,"section:Research"]')],
    ['pinned', 'section:', 'section:Research'],
  );
  assert.equal(parseCollapsedSections(null).size, 0);
  assert.equal(parseCollapsedSections('{"pinned":true}').size, 0);
  assert.equal(parseCollapsedSections('not json').size, 0);
});

test('toggling a section flips only that key and leaves the input untouched', () => {
  const initial = new Set(['pinned']);
  const opened = toggleCollapsedSection(initial, 'pinned');
  const closed = toggleCollapsedSection(opened, 'conversations');
  assert.deepEqual([...initial], ['pinned']);
  assert.deepEqual([...opened], []);
  assert.deepEqual([...closed], ['conversations']);
});
