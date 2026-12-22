import type { Lab } from '../lab.ts';
import type { TaskRecord } from '../../shared/contracts/entities.ts';
import { effectiveToolPolicy } from '../../shared/contracts/tool-capability.ts';
import {
  catalogList,
  catalogRead,
  publishCatalog,
  importTemplate,
  previewSkillSync,
  syncSharedSkill,
  setCatalogPublished,
} from '../catalog/service.ts';
import { fields, identifier, revision } from '../catalog/validation.ts';
import { connectorCatalog, requestConnection } from '../connections/setup-requests.ts';
import { createTrigger } from '../triggers/service.ts';

type Context = Pick<Lab, 'store' | 'routines' | 'desktop' | 'connections' | 'config'>;
export async function workspaceTool(
  context: Context,
  task: TaskRecord,
  name: string,
  args: Record<string, unknown>,
  callId: string,
) {
  const requestId = `tool:${task.id}:${callId}`;
  if (name === 'list_workspace_library') {
    fields(args, []);
    return { items: await catalogList(context.store) };
  }
  if (name === 'read_library_item') {
    fields(args, ['id', 'revision']);
    return catalogRead(context.store, identifier(args.id), revision(args.revision));
  }
  if (name === 'preview_shared_skill_update') return previewSkillSync(context, args);
  if (name === 'list_connection_catalog') {
    fields(args, []);
    if (!context.connections) throw new Error('Connections unavailable');
    return connectorCatalog(context.connections, context.config.tenantScope);
  }
  const root =
    task.rootId && task.rootId !== task.id ? await context.store.task(task.rootId) : task;
  if (root.routine?.kind === 'scheduled')
    throw new Error('Unattended work and its handoffs cannot change hub setup');
  if (name === 'publish_bot_template') return publishCatalog(context, 'template', args, requestId);
  if (name === 'publish_shared_skill') return publishCatalog(context, 'skill', args, requestId);
  if (name === 'import_bot_template')
    return importTemplate(
      context,
      args,
      requestId,
      effectiveToolPolicy(task, await context.store.bot(task.botId)),
    );
  if (name === 'sync_shared_skill') return syncSharedSkill(context, args, requestId);
  if (name === 'set_library_published') return setCatalogPublished(context.store, args, requestId);
  if (name === 'request_connection') {
    if (!context.connections) throw new Error('Connections unavailable');
    return requestConnection(
      context.store,
      context.connections,
      task.botId,
      args,
      requestId,
      context.config.tenantScope,
    );
  }
  if (name === 'create_webhook_trigger') {
    fields(args, ['routineId', 'eventType', 'maxPerHour']);
    return createTrigger(context, { ...args, botId: task.botId }, requestId);
  }
  throw new Error('Unknown workspace tool');
}
