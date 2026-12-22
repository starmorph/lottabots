import { qualifiedSelection } from '../providers/catalog.ts';
import type { Client } from 'pg';
import {
  normalizeModelSelection,
  type ModelSettings,
} from '../../shared/contracts/model-settings.ts';
import { isRecord } from '../../shared/contracts/validation.ts';
import type { Store } from '../store.ts';

export async function createModelSettingsTable(client: Client, { tenant = false } = {}) {
  await client.query(`CREATE TABLE IF NOT EXISTS workspace_model_settings (
    id TEXT NOT NULL CHECK(id='default'), json JSONB NOT NULL${tenant ? ", workspace_id TEXT NOT NULL DEFAULT nullif(current_setting('app.workspace_id',true),'') REFERENCES tenant_workspaces(id)" : ''},
    PRIMARY KEY(${tenant ? 'workspace_id,' : ''}id))`);
}
type Context = Pick<
  Store,
  'query' | 'transaction' | 'modelSettings' | 'defaultModel' | 'modelCatalog'
>;
export async function modelSettings(this: Context): Promise<ModelSettings> {
  const [row] = await this.query<{ json: unknown }>(
    "SELECT json FROM workspace_model_settings WHERE id='default'",
  );
  if (!row) return { selection: null, effective: this.defaultModel, revision: 0 };
  const input = row.json;
  if (
    !isRecord(input) ||
    typeof input.revision !== 'number' ||
    !Number.isSafeInteger(input.revision) ||
    input.revision < 1
  )
    throw new Error('Invalid saved model settings');
  const selection = input.selection === null ? null : normalizeModelSelection(input.selection);
  return { selection, effective: selection ?? this.defaultModel, revision: input.revision };
}
export async function updateModelSettings(this: Context, input: unknown): Promise<ModelSettings> {
  if (
    !isRecord(input) ||
    Object.keys(input).some((key) => !['selection', 'expectedRevision'].includes(key))
  )
    throw new Error('Invalid model settings');
  const selection = input.selection === null ? null : normalizeModelSelection(input.selection);
  qualifiedSelection(selection ?? this.defaultModel, this.modelCatalog);
  return this.transaction(async () => {
    const current = await this.modelSettings();
    if (input.expectedRevision !== current.revision)
      throw Object.assign(new Error('Hub model settings changed. Refresh before saving.'), {
        code: 'model_settings_conflict',
      });
    const json = { selection, revision: current.revision + 1 };
    // Workspace transactions serialize revisions; RLS scopes both statements under tenancy.
    await this.query("DELETE FROM workspace_model_settings WHERE id='default'");
    await this.query("INSERT INTO workspace_model_settings(id,json) VALUES ('default',$1)", [json]);
    return { ...json, effective: selection ?? this.defaultModel };
  });
}
