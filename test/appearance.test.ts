import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { appearanceBootstrap, parseAppearance } from '../web/lib/appearance.ts';

class MemoryStorage {
  values = new Map<string, string>();
  blocked = false;
  getItem(key: string) {
    if (this.blocked) throw new Error('Storage denied');
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    if (this.blocked) throw new Error('Storage denied');
    this.values.set(key, value);
  }
}
class SystemAppearance extends EventTarget {
  matches = false;
  change(dark: boolean) {
    this.matches = dark;
    this.dispatchEvent(new Event('change'));
  }
}
class Browser extends EventTarget {
  localStorage = new MemoryStorage();
  system = new SystemAppearance();
  matchMedia() {
    return this.system;
  }
}
class StorageChange extends Event {
  key: string | null;
  constructor(key: string | null) {
    super('storage');
    this.key = key;
  }
}
function fixture(
  saved: string | null = null,
  systemDark = false,
  legacy: string | null = null,
  blocked = false,
) {
  const browser = new Browser();
  browser.system.matches = systemDark;
  if (saved !== null) browser.localStorage.setItem('render-bots-appearance', saved);
  if (legacy !== null) browser.localStorage.setItem('render-bots-theme', legacy);
  browser.localStorage.blocked = blocked;
  const classes = new Set<string>();
  const dataset: Record<string, string> = {};
  const root = {
    dataset,
    style: { colorScheme: '' },
    classList: {
      toggle(name: string, enabled: boolean) {
        if (enabled) classes.add(name);
        else classes.delete(name);
      },
    },
  };
  const start = () =>
    runInNewContext(appearanceBootstrap, {
      window: browser,
      document: { documentElement: root },
      Event,
      CustomEvent,
    });
  const change = (detail: unknown) =>
    browser.dispatchEvent(new CustomEvent('render-bots-appearance-change', { detail }));
  return { browser, root, classes, start, change };
}

test('saved appearance validates every field and migrates legacy light/dark without accepting arbitrary CSS', () => {
  assert.deepEqual(parseAppearance(null), { mode: 'system', light: 'white', dark: 'graphite' });
  assert.equal(parseAppearance(null, 'dark').mode, 'dark');
  assert.equal(parseAppearance('{broken', 'light').mode, 'light');
  for (const value of [
    [],
    42,
    false,
    { mode: 'automatic', light: '<script>', dark: 'url(evil)' },
  ]) {
    assert.deepEqual(parseAppearance(value), { mode: 'system', light: 'white', dark: 'graphite' });
  }
  assert.deepEqual(parseAppearance({ mode: 'dark', light: 'paper', dark: 'bogus' }), {
    mode: 'dark',
    light: 'paper',
    dark: 'graphite',
  });
});

test('the exact head bootstrap applies persisted palettes synchronously before hydration', () => {
  const f = fixture(JSON.stringify({ mode: 'dark', light: 'mist', dark: 'slate' }));
  f.start();
  assert(f.classes.has('dark'));
  assert.equal(f.root.style.colorScheme, 'dark');
  assert.equal(f.root.dataset.darkPalette, 'slate');
  assert.equal(f.root.dataset.lightPalette, 'mist');
});

test('system appearance follows changes while retaining independent palette choices', () => {
  const f = fixture(JSON.stringify({ mode: 'system', light: 'paper', dark: 'black' }));
  f.start();
  assert(!f.classes.has('dark'));
  f.browser.system.change(true);
  assert(f.classes.has('dark'));
  assert.equal(f.root.dataset.darkPalette, 'black');
  f.browser.system.change(false);
  assert(!f.classes.has('dark'));
  assert.equal(f.root.dataset.lightPalette, 'paper');
  f.change({ mode: 'light', light: 'paper', dark: 'black' });
  f.browser.system.change(true);
  assert(!f.classes.has('dark'), 'an explicit appearance overrides system changes');
});

test('all six palette choices survive reload and switching appearance modes', () => {
  for (const light of ['white', 'paper', 'mist'])
    for (const dark of ['graphite', 'slate', 'black']) {
      const f = fixture();
      f.start();
      f.change({ mode: 'light', light, dark });
      f.change({ mode: 'dark', light, dark });
      const reload = fixture(f.browser.localStorage.getItem('render-bots-appearance'));
      reload.start();
      assert.equal(reload.root.dataset.lightPalette, light);
      assert.equal(reload.root.dataset.darkPalette, dark);
      assert(reload.classes.has('dark'));
    }
});

test('cross-tab preference changes and storage clearing update the mounted page', () => {
  const f = fixture();
  f.start();
  f.browser.localStorage.setItem(
    'render-bots-appearance',
    JSON.stringify({ mode: 'dark', light: 'mist', dark: 'black' }),
  );
  f.browser.dispatchEvent(new StorageChange('render-bots-appearance'));
  assert(f.classes.has('dark'));
  assert.equal(f.root.dataset.darkPalette, 'black');
  f.browser.localStorage.values.clear();
  f.browser.dispatchEvent(new StorageChange(null));
  assert(!f.classes.has('dark'));
  assert.equal(f.root.dataset.appearance, 'system');
});

test('blocked browser storage still allows immediate theme changes with a persistence notice', () => {
  const f = fixture(null, true, null, true);
  assert.doesNotThrow(f.start);
  assert(f.classes.has('dark'));
  f.change({ mode: 'light', light: 'paper', dark: 'slate' });
  assert(!f.classes.has('dark'));
  assert.equal(f.root.dataset.lightPalette, 'paper');
  assert.equal(f.root.dataset.appearanceStorage, 'unavailable');
});

test('first load respects an existing legacy choice instead of resetting it to system', () => {
  const f = fixture(null, false, 'dark');
  f.start();
  assert(f.classes.has('dark'));
  f.browser.system.change(false);
  assert(f.classes.has('dark'));
  assert.equal(f.root.dataset.appearance, 'dark');
});

test('web theme tokens match all 42 approved web palette RGB values', async () => {
  const { readFile } = await import('node:fs/promises');
  const css = (await readFile(new URL('../web/appearance.css', import.meta.url), 'utf8')).replace(
    /\/\*[\s\S]*?\*\//g,
    '',
  );
  const blocks = new Map(
    Array.from(css.matchAll(/([^{}]+)\{([^{}]*)\}/g), (match) => [
      match[1].trim().replace(/["']/g, ''),
      match[2],
    ]),
  );
  const colors = (selector: string) =>
    Object.fromEntries(
      Array.from(
        (blocks.get(selector.replace(/["']/g, '')) ?? '').matchAll(/(--[\w-]+):\s*(#[0-9a-f]{6})/g),
        (match) => [match[1], match[2]],
      ),
    );
  const tokens = [
    '--bg',
    '--bg-secondary',
    '--reply-bg',
    '--selection',
    '--border',
    '--text',
    '--text-secondary',
  ];
  const expected = [
    {
      selector: ':root:not(.dark)',
      base: ':root:not(.dark)',
      values: ['#ffffff', '#f5f5f5', '#f0f0f0', '#e7e7e7', '#e0e0e0', '#242424', '#666666'],
    },
    {
      selector: ':root:not(.dark)[data-light-palette="paper"]',
      base: ':root:not(.dark)',
      values: ['#faf7f2', '#f1ebe2', '#eee7dc', '#e5dccf', '#ded5c8', '#292621', '#655c53'],
    },
    {
      selector: ':root:not(.dark)[data-light-palette="mist"]',
      base: ':root:not(.dark)',
      values: ['#f5f7fa', '#eaf0f5', '#e4eaf0', '#dce4ec', '#d4dde7', '#242a33', '#596574'],
    },
    {
      selector: ':root.dark',
      base: ':root.dark',
      values: ['#181818', '#212121', '#282828', '#343434', '#3a3a3a', '#f0f0f0', '#b5b5b5'],
    },
    {
      selector: ':root.dark[data-dark-palette="slate"]',
      base: ':root.dark',
      values: ['#171b21', '#1f252d', '#29313a', '#35404c', '#3d4753', '#f0f0f0', '#b3bbc6'],
    },
    {
      selector: ':root.dark[data-dark-palette="black"]',
      base: ':root.dark',
      values: ['#090909', '#121212', '#1b1b1b', '#2b2b2b', '#303030', '#f0f0f0', '#b5b5b5'],
    },
  ];
  for (const palette of expected) {
    const actual = { ...colors(palette.base), ...colors(palette.selector) };
    assert.deepEqual(
      tokens.map((token) => actual[token]),
      palette.values,
      palette.selector,
    );
  }
  assert(
    !css.includes('--conversation-accent:'),
    'theme choices must not replace bot identity colors',
  );
});

test('appearance subscribers observe resolved system changes without losing either saved palette', () => {
  const f = fixture(JSON.stringify({ mode: 'system', light: 'paper', dark: 'slate' }));
  const snapshots: { dark: boolean; lightPalette: string; darkPalette: string }[] = [];
  f.browser.addEventListener('render-bots-appearance-applied', () => {
    snapshots.push({
      dark: f.classes.has('dark'),
      lightPalette: f.root.dataset.lightPalette,
      darkPalette: f.root.dataset.darkPalette,
    });
  });
  f.start();
  f.browser.system.change(true);
  f.browser.system.change(false);
  assert.deepEqual(snapshots, [
    { dark: false, lightPalette: 'paper', darkPalette: 'slate' },
    { dark: true, lightPalette: 'paper', darkPalette: 'slate' },
    { dark: false, lightPalette: 'paper', darkPalette: 'slate' },
  ]);
});
