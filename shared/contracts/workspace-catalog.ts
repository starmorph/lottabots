import type { BotProfile } from './bot-profile.ts';
import type { RoutineFields } from './routine.ts';

export type CatalogKind = 'template' | 'skill';
export type PackagedSkill = { name: string; files: Record<string, string>; sha256: string };
export type BotTemplatePackage = {
  format: 'render-bots-template';
  version: 1;
  profile: Pick<BotProfile, 'name' | 'instructions' | 'avatar' | 'enabledTools'>;
  skills: PackagedSkill[];
  routines: RoutineFields[];
};
export type CatalogPayload =
  | { kind: 'template'; template: BotTemplatePackage }
  | { kind: 'skill'; skill: PackagedSkill };
export type CatalogRevision = CatalogPayload & {
  id: string;
  revision: number;
  label: string;
  description: string;
  published: boolean;
  createdAt: number;
};
export type CatalogSummary = Pick<
  CatalogRevision,
  'id' | 'kind' | 'revision' | 'label' | 'description' | 'published' | 'createdAt'
>;
