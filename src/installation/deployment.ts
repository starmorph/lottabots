import {
  type ModelDirectories,
  type ModelDirectory,
  parseDirectories,
  parseDirectory,
} from '../../shared/contracts/model-directory.ts';
import { record } from '../../shared/contracts/validation.ts';
import { isModelProvider, type ModelProvider } from '../../shared/contracts/model-settings.ts';
import { ownerId } from '../credentials/validation.ts';

// Only nonsecret deployment settings belong in the installation record.
export function deploymentSettings(input: unknown): {
  workspaceId: string;
  provider: ModelProvider;
  model?: string;
  directory?: ModelDirectory;
  directories?: ModelDirectories;
} {
  const { workspaceId, provider, model, directory: raw, directories } = record(input);
  const extra = directories === undefined ? {} : { directories: parseDirectories(directories) };
  if (!isModelProvider(provider)) throw Error('Choose a supported provider');
  if (raw === undefined && model === undefined)
    return { workspaceId: ownerId(workspaceId), provider, ...extra };
  const directory = parseDirectory(raw);
  if (
    directory.provider !== provider ||
    typeof model !== 'string' ||
    !directory.ids.includes(model)
  )
    throw Error('Invalid team model');
  return { workspaceId: ownerId(workspaceId), provider, model, directory, ...extra };
}
