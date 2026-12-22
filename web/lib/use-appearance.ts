import { useEffect, useState } from 'react';
import { parseAppearance } from './appearance';
import type { AppearancePreferences } from './appearance';

export function useAppearance() {
  const [preferences, setPreferences] = useState(() => parseAppearance(null));
  const [storageUnavailable, setStorageUnavailable] = useState(false);
  const [resolvedDark, setResolvedDark] = useState(
    () => typeof document !== 'undefined' && document.documentElement.classList.contains('dark'),
  );
  useEffect(() => {
    const read = () => {
      const data = document.documentElement.dataset;
      setPreferences(
        parseAppearance({
          mode: data.appearance,
          light: data.lightPalette,
          dark: data.darkPalette,
        }),
      );
      setStorageUnavailable(data.appearanceStorage === 'unavailable');
      setResolvedDark(document.documentElement.classList.contains('dark'));
    };
    read();
    window.addEventListener('render-bots-appearance-applied', read);
    return () => window.removeEventListener('render-bots-appearance-applied', read);
  }, []);
  const change = (next: AppearancePreferences) => {
    window.dispatchEvent(new CustomEvent('render-bots-appearance-change', { detail: next }));
  };
  return { preferences, change, storageUnavailable, resolvedDark };
}
