import test from 'node:test';
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';

test('browser forms use the shared styled picker instead of native select menus', () => {
  const root = new URL('../', import.meta.url);
  const native = [...globSync('web/**/*.tsx', { cwd: root })].filter(file =>
    /<select\b/.test(readFileSync(new URL(file, root), 'utf8')),
  );
  assert.deepEqual(native, [], 'Use SelectField so menus keep the app appearance and keyboard behavior.');
});
