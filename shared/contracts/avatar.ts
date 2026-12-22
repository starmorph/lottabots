import { isRecord, isInteger } from './validation.ts';
export type AvatarRecipe = {
  version: 1;
  shape: number;
  color: number;
  face: number;
  accessory: number;
  shaded: boolean;
};
export const SHAPE_NAMES = [
  'Round',
  'Cross',
  'Ears',
  'Diamond',
  'Capsule',
  'Cloud',
  'Shield',
  'Ghost',
] as const;
export const COLOR_NAMES = [
  'Apricot',
  'Sage',
  'Lilac',
  'Butter',
  'Sky',
  'Rose',
  'Coral',
  'Orange',
  'Mint',
  'Cobalt',
  'Violet',
  'Pink',
  'White',
  'Gray',
  'Black',
] as const;
export const FACE_NAMES = [
  'Open',
  'Wink',
  'Smile',
  'Curious',
  'Focused',
  'Wide-eyed',
  'Side-eye',
  'Sleepy',
  'Blink',
  'Delighted',
  'Concerned',
  'Spark',
] as const;
// IDs are persisted in version 1 recipes; retired ID 2 must never become glasses.
export const ACCESSORIES = [
  { id: 0, name: 'None' },
  { id: 1, name: 'Antenna' },
  { id: 3, name: 'Glasses' },
] as const;
export const ACCESSORY_NAMES = ACCESSORIES.map(({ name }) => name);
/** Versioned cosmetic recipe. Only trusted renderer parts are selectable. */
export const DEFAULT_AVATAR = Object.freeze({
  version: 1 as const,
  shape: 0,
  color: 0,
  face: 0,
  accessory: 0,
  shaded: true,
});
export const AVATAR_COUNTS = Object.freeze({
  shape: SHAPE_NAMES.length,
  color: COLOR_NAMES.length,
  face: FACE_NAMES.length,
});
export function normalizeAvatar(input: unknown): AvatarRecipe {
  if (!isRecord(input) || input.version !== 1) throw new Error('Unsupported avatar recipe');
  if (
    Object.keys(input).some(
      (key) => !['version', 'shape', 'color', 'face', 'accessory', 'shaded'].includes(key),
    )
  )
    throw new Error('Unknown avatar setting');
  const recipe: AvatarRecipe = { ...DEFAULT_AVATAR };
  for (const [key, count] of Object.entries(AVATAR_COUNTS) as [
    keyof typeof AVATAR_COUNTS,
    number,
  ][]) {
    if (!isInteger(input[key]) || input[key] < 0 || input[key] >= count)
      throw new Error(`Invalid avatar ${key}`);
    recipe[key] = input[key];
  }
  if (!isInteger(input.accessory) || ![0, 1, 2, 3].includes(input.accessory))
    throw new Error('Invalid avatar accessory');
  recipe.accessory = input.accessory === 2 ? 0 : input.accessory;
  if (typeof input.shaded !== 'boolean') throw new Error('Invalid avatar shading');
  return { ...recipe, shaded: input.shaded };
}
export function defaultAvatar(id: string): AvatarRecipe {
  let hash = 2166136261;
  for (const ch of String(id)) hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619) >>> 0;
  return {
    version: 1,
    shape: hash % 8,
    color: (hash >>> 4) % 6,
    face: 0,
    accessory: 0,
    shaded: true,
  };
}
