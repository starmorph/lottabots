export type AppearanceMode = 'system' | 'light' | 'dark';
export type LightPalette = 'white' | 'paper' | 'mist';
export type DarkPalette = 'graphite' | 'slate' | 'black';
export type AppearancePreferences = {
  mode: AppearanceMode;
  light: LightPalette;
  dark: DarkPalette;
};

/** Treat saved browser settings as untrusted input. Keep this function self-contained for head bootstrap. */
export function parseAppearance(value: unknown, legacy: unknown = null): AppearancePreferences {
  let candidate: unknown = value;
  if (typeof value === 'string') {
    try {
      candidate = JSON.parse(value);
    } catch {
      candidate = null;
    }
  }
  const record = typeof candidate === 'object' && candidate !== null ? candidate : {};
  const mode = 'mode' in record ? record.mode : legacy;
  const light = 'light' in record ? record.light : undefined;
  const dark = 'dark' in record ? record.dark : undefined;
  return {
    mode: mode === 'light' || mode === 'dark' ? mode : 'system',
    light: light === 'paper' || light === 'mist' ? light : 'white',
    dark: dark === 'slate' || dark === 'black' ? dark : 'graphite',
  };
}

/** Runs synchronously in the head, before stylesheet loading or React hydration.
 * The parser is passed explicitly so the serialized bootstrap has no module dependencies.
 */
export function installAppearance(parse: typeof parseAppearance): void {
  const key = 'render-bots-appearance';
  const legacyKey = 'render-bots-theme';
  const root = document.documentElement;
  const system = window.matchMedia('(prefers-color-scheme: dark)');
  const read = () => {
    try {
      return parse(window.localStorage.getItem(key), window.localStorage.getItem(legacyKey));
    } catch {
      return parse(null);
    }
  };
  let preferences = read();
  const apply = () => {
    const dark = preferences.mode === 'dark' || (preferences.mode === 'system' && system.matches);
    root.classList.toggle('dark', dark);
    root.dataset.appearance = preferences.mode;
    root.dataset.lightPalette = preferences.light;
    root.dataset.darkPalette = preferences.dark;
    root.style.colorScheme = dark ? 'dark' : 'light';
    window.dispatchEvent(new Event('render-bots-appearance-applied'));
  };
  window.addEventListener('render-bots-appearance-change', (event) => {
    if (!(event instanceof CustomEvent)) return;
    preferences = parse(event.detail);
    try {
      window.localStorage.setItem(key, JSON.stringify(preferences));
      root.dataset.appearanceStorage = 'saved';
    } catch {
      root.dataset.appearanceStorage = 'unavailable';
    }
    apply();
  });
  window.addEventListener('storage', (event) => {
    if (event.key === key || event.key === legacyKey || event.key === null) {
      preferences = read();
      apply();
    }
  });
  system.addEventListener('change', apply);
  apply();
}

// Only static application source is serialized. Saved values are parsed at runtime, never interpolated into HTML.
export const appearanceBootstrap = `(${installAppearance.toString()})(${parseAppearance.toString()});`;
