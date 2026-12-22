import { Check, Monitor, Moon, Sun } from 'lucide-react';
import { useAppearance } from '../lib/use-appearance';
import { ChoiceGroup, ListGroup, ListRow } from './settings-list';
import type { AppearanceMode, DarkPalette, LightPalette } from '../lib/appearance';

const lightChoices: { id: LightPalette; name: string; description: string; colors: string[] }[] = [
  {
    id: 'white',
    name: 'White',
    description: 'Pure white, neutral surfaces',
    colors: ['#ffffff', '#f5f5f5', '#f0f0f0'],
  },
  {
    id: 'paper',
    name: 'Paper',
    description: 'Warm, soft off-white',
    colors: ['#faf7f2', '#f1ebe2', '#eee7dc'],
  },
  {
    id: 'mist',
    name: 'Mist',
    description: 'A light, cool gray',
    colors: ['#f5f7fa', '#eaf0f5', '#e4eaf0'],
  },
];
const darkChoices: { id: DarkPalette; name: string; description: string; colors: string[] }[] = [
  {
    id: 'graphite',
    name: 'Graphite',
    description: 'Neutral charcoal',
    colors: ['#181818', '#212121', '#282828'],
  },
  {
    id: 'slate',
    name: 'Slate',
    description: 'A subtle cool gray',
    colors: ['#171b21', '#1f252d', '#29313a'],
  },
  {
    id: 'black',
    name: 'Black',
    description: 'Near-black with quiet contrast',
    colors: ['#090909', '#121212', '#1b1b1b'],
  },
];
const modes: { id: AppearanceMode; name: string; icon: typeof Sun }[] = [
  { id: 'system', name: 'System', icon: Monitor },
  { id: 'light', name: 'Light', icon: Sun },
  { id: 'dark', name: 'Dark', icon: Moon },
];

export function AppearanceSettings() {
  const { preferences, change, storageUnavailable, resolvedDark } = useAppearance();
  const ModeIcon = modes.find((mode) => mode.id === preferences.mode)?.icon ?? Monitor;
  const palettes = resolvedDark ? darkChoices : lightChoices;
  const selected = resolvedDark ? preferences.dark : preferences.light;
  const pick = (palette: string) => {
    const light = lightChoices.find((choice) => choice.id === palette);
    const dark = darkChoices.find((choice) => choice.id === palette);
    if (light) change({ ...preferences, light: light.id });
    else if (dark) change({ ...preferences, dark: dark.id });
  };
  const paletteLabel = resolvedDark ? 'Dark palette' : 'Light palette';
  return (
    <div className="appearance-settings">
      <div className="list-group">
        <ListRow icon={ModeIcon} title="Theme" meta="System follows your device.">
          <ChoiceGroup
            label="Theme"
            value={preferences.mode}
            options={modes.map((mode) => ({ value: mode.id, label: mode.name }))}
            onChange={(mode) => change({ ...preferences, mode })}
          />
        </ListRow>
      </div>
      <ListGroup title={paletteLabel}>
        <div role="radiogroup" aria-label={paletteLabel}>
          {palettes.map((choice) => (
            <button
              key={choice.id}
              type="button"
              role="radio"
              aria-checked={selected === choice.id}
              className="list-row appearance-palette"
              onClick={() => pick(choice.id)}
            >
              <PaletteSwatches colors={choice.colors} />
              <span className="list-row-main">
                <span className="list-row-title">
                  <span>{choice.name}</span>
                </span>
                <span className="list-row-meta">{choice.description}</span>
              </span>
              <Check className="appearance-check" size={16} aria-hidden="true" />
            </button>
          ))}
        </div>
      </ListGroup>
      <p className="settings-intro">
        Light and dark choices are kept separately. Bot colors stay the same.
      </p>
      {storageUnavailable && (
        <p role="status" className="settings-intro">
          Browser storage is unavailable. Your choices apply now, but may reset when you reopen the
          page.
        </p>
      )}
    </div>
  );
}
function PaletteSwatches({ colors }: { colors: string[] }) {
  return (
    <span className="appearance-swatches" aria-hidden="true">
      {colors.map((color) => (
        <span key={color} style={{ background: color }} />
      ))}
    </span>
  );
}
