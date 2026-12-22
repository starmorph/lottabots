import { SelectField } from './select-field';
import { BookOpen, LayoutTemplate, Bot as BotIcon, Plus, Upload } from 'lucide-react';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { usePrivateSession } from './private-session';
import { useWorkspaceMutation } from './workspace-tools-api';
import { Modal } from './ui';
import { ChoiceGroup, ListGroup, ListRow } from './settings-list';
import type { Bot } from '../lib/api';
import type {
  CatalogSummary,
  CatalogRevision,
  BotTemplatePackage,
} from '../../shared/contracts/workspace-catalog';
import type { Routine } from '../../shared/contracts/routine';
import './workspace-tools.css';

function download(value: unknown, name: string) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }),
  );
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
type LibraryKind = 'template' | 'skill';
const FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'template', label: 'Templates' },
  { value: 'skill', label: 'Skills' },
] as const;
const KINDS = [
  { value: 'template', label: 'Bot template' },
  { value: 'skill', label: 'Skill' },
] as const;

/** Hub-wide Library: every published template and skill, with publish, preview and import. */
export function HubLibrary({ bots }: { bots: Bot[] }) {
  const { scope } = usePrivateSession();
  const items = useQuery({
    queryKey: ['workspace-library'],
    queryFn: () => scope.json<{ items: CatalogSummary[] }>('/api/workspace-library'),
  });
  const [filter, setFilter] = useState<'all' | LibraryKind>('all');
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [publishing, setPublishing] = useState<{ editing?: CatalogSummary } | null>(null);
  const [imported, setImported] = useState<unknown>(null);
  const [fileError, setFileError] = useState('');
  const visible = (items.data?.items ?? []).filter(
    (item) => filter === 'all' || item.kind === filter,
  );
  const preview = items.data?.items.find((item) => item.id === previewId);
  return (
    <div className="workspace-tools">
      <p className="settings-intro">
        Templates start new bots. Skills add abilities to bots you already have. Bots keep their
        installed version until you apply an update.
      </p>
      <div className="list-toolbar">
        <ChoiceGroup label="Show" value={filter} options={FILTERS} onChange={setFilter} />
        <div className="list-toolbar-end">
          <label className="button small">
            <Upload size={14} aria-hidden="true" />
            Import file
            <input
              type="file"
              className="settings-visually-hidden"
              accept="application/json,.json"
              onChange={async (event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (!file) return;
                setFileError('');
                setImported(null);
                try {
                  if (file.size > 2000000) throw new Error('Template exceeds 2 MB');
                  setImported(JSON.parse(await file.text()));
                } catch (error) {
                  setFileError(error instanceof Error ? error.message : 'Invalid file');
                }
              }}
            />
          </label>
          <button
            type="button"
            className="button small"
            disabled={!bots.length}
            onClick={() => setPublishing({})}
          >
            <Plus size={14} aria-hidden="true" />
            Publish from a bot
          </button>
        </div>
      </div>
      {fileError && (
        <p role="alert" className="error">
          {fileError}
        </p>
      )}
      {items.isError && (
        <p role="alert" className="error">
          {items.error.message}
        </p>
      )}
      <ListGroup
        title={
          items.data ? `${visible.length} ${visible.length === 1 ? 'item' : 'items'}` : 'Loading…'
        }
      >
        {visible.map((item) => (
          <ListRow
            key={item.id}
            icon={item.kind === 'template' ? LayoutTemplate : BookOpen}
            title={item.label}
            status={{ label: item.published ? 'Published' : 'Draft', active: item.published }}
            meta={`${item.kind === 'template' ? 'Template' : 'Skill'} · revision ${item.revision}${item.description ? ` · ${item.description}` : ''}`}
          >
            <button type="button" className="button small" onClick={() => setPreviewId(item.id)}>
              Open
            </button>
          </ListRow>
        ))}
        {items.data && !visible.length && (
          <p className="list-empty">
            Nothing here yet. Publish a bot as a template, or one of its custom skills.
          </p>
        )}
      </ListGroup>
      {preview && (
        <PreviewDialog
          item={preview}
          bots={bots}
          onClose={() => setPreviewId(null)}
          onNewRevision={() => {
            setPreviewId(null);
            setPublishing({ editing: preview });
          }}
        />
      )}
      {publishing && (
        <PublishDialog
          bots={bots}
          editing={publishing.editing}
          onClose={() => setPublishing(null)}
        />
      )}
      {imported !== null && (
        <Modal
          title="Import a template"
          subtitle="Imported instructions and skills can change bot behavior. Review them before creating a bot."
          onClose={() => setImported(null)}
        >
          <ImportedTemplatePreview value={imported} />
        </Modal>
      )}
    </div>
  );
}

function PreviewDialog({
  item,
  bots,
  onClose,
  onNewRevision,
}: {
  item: CatalogSummary;
  bots: Bot[];
  onClose: () => void;
  onNewRevision: () => void;
}) {
  const { scope } = usePrivateSession();
  const toggle = useWorkspaceMutation();
  const [botId, setBotId] = useState('');
  const bot = bots.find((candidate) => candidate.id === botId) ?? bots[0];
  const detail = useQuery({
    queryKey: ['library-revision', item.id, item.revision],
    queryFn: () =>
      scope.json<CatalogRevision>(`/api/workspace-library/${item.id}/${item.revision}`),
  });
  return (
    <Modal
      title={item.label}
      subtitle={`${item.kind === 'template' ? 'Template' : 'Skill'} · revision ${item.revision}`}
      onClose={onClose}
    >
      <div className="library-item-bar">
        <p>
          {item.published
            ? 'Published. Everyone in the hub can use this revision.'
            : 'Draft. Only you can see it until you publish.'}
        </p>
        <button
          type="button"
          className="button small"
          disabled={!bots.length}
          onClick={onNewRevision}
        >
          New revision
        </button>
        <button
          type="button"
          className="button small"
          disabled={toggle.isPending}
          onClick={() =>
            toggle.mutate({
              path: '/api/workspace-library/publish',
              body: { id: item.id, expectedRevision: item.revision, published: !item.published },
            })
          }
        >
          {item.published ? 'Unpublish' : 'Publish'}
        </button>
      </div>
      {toggle.error && (
        <p role="alert" className="error">
          {toggle.error.message}
        </p>
      )}
      {detail.isPending && <p role="status">Loading preview…</p>}
      {detail.isError && (
        <p role="alert" className="error">
          {detail.error.message}
        </p>
      )}
      {detail.data &&
        (detail.data.kind === 'template' ? (
          <TemplateImport
            template={detail.data.template}
            source={{ id: item.id, revision: item.revision }}
            published={item.published}
          />
        ) : bot ? (
          <div className="workspace-tools">
            <SelectField
              label="Apply to bot"
              value={bot.id}
              onChange={setBotId}
              options={bots.map((candidate) => ({
                value: candidate.id,
                label: candidate.name,
                icon: <BotIcon size={16} aria-hidden="true" />,
              }))}
            />
            <SharedSkillUpdate
              key={`${item.id}:${item.revision}:${bot.id}`}
              item={detail.data}
              bot={bot}
            />
          </div>
        ) : (
          <p>Create a bot to install this skill.</p>
        ))}
    </Modal>
  );
}

function PublishDialog({
  bots,
  editing,
  onClose,
}: {
  bots: Bot[];
  editing?: CatalogSummary;
  onClose: () => void;
}) {
  const { scope } = usePrivateSession();
  const action = useWorkspaceMutation();
  const [kind, setKind] = useState<LibraryKind>(editing?.kind ?? 'template');
  const [botId, setBotId] = useState('');
  const bot = bots.find((candidate) => candidate.id === botId) ?? bots[0];
  const [label, setLabel] = useState(editing?.label ?? '');
  const [description, setDescription] = useState(editing?.description ?? '');
  const [skills, setSkills] = useState<string[]>([]);
  const [routineIds, setRoutineIds] = useState<string[]>([]);
  const [skillName, setSkillName] = useState('');
  const routines = useQuery({
    queryKey: ['routines', bot?.id],
    queryFn: () => scope.json<{ routines: Routine[] }>(`/api/bots/${bot?.id ?? ''}/routines`),
    enabled: kind === 'template' && !!bot,
  });
  const toggle = (values: string[], id: string) =>
    values.includes(id) ? values.filter((value) => value !== id) : [...values, id];
  const customSkills = bot?.skills?.filter((skill) => !skill.bundled) ?? [];
  const ready =
    !!bot &&
    label.trim() !== '' &&
    description.trim() !== '' &&
    (kind === 'template' || skillName !== '');
  return (
    <Modal
      title={editing ? `New revision of ${editing.label}` : 'Publish to the Library'}
      onClose={onClose}
    >
      <form
        className="workspace-tools"
        onSubmit={(event) => {
          event.preventDefault();
          if (!ready || !bot) return;
          action.mutate(
            {
              path: `/api/workspace-library/publish-${kind}`,
              body: {
                botId: bot.id,
                label,
                description,
                expectedRevision: editing?.revision ?? 0,
                ...(editing ? { id: editing.id } : {}),
                ...(kind === 'template' ? { skillNames: skills, routineIds } : { skillName }),
              },
            },
            { onSuccess: onClose },
          );
        }}
      >
        {!editing && (
          <ChoiceGroup label="What to publish" value={kind} options={KINDS} onChange={setKind} />
        )}
        <SelectField
          label="From bot"
          value={bot?.id ?? ''}
          onChange={(value) => {
            setBotId(value);
            setSkills([]);
            setRoutineIds([]);
            setSkillName('');
          }}
          options={bots.map((candidate) => ({
            value: candidate.id,
            label: candidate.name,
            icon: <BotIcon size={16} aria-hidden="true" />,
          }))}
        />
        {kind === 'skill' ? (
          <SelectField
            label="Custom skill"
            value={skillName}
            onChange={setSkillName}
            options={[
              {
                value: '',
                label: customSkills.length ? 'Select a skill' : 'This bot has no custom skills',
                disabled: true,
              },
              ...customSkills.map((skill) => ({
                value: skill.name,
                label: skill.name,
                icon: <BookOpen size={16} aria-hidden="true" />,
              })),
            ]}
          />
        ) : (
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-2 text-sm font-medium">What goes in it</legend>
            <p className="text-xs text-muted">
              Instructions and{' '}
              {bot?.enabledTools?.length
                ? `${bot.enabledTools.length} optional tools`
                : 'tool choices'}{' '}
              are always included.
            </p>
            {customSkills.map((skill) => (
              <label key={skill.name} className="workspace-tool-check">
                <input
                  type="checkbox"
                  checked={skills.includes(skill.name)}
                  onChange={() => setSkills(toggle(skills, skill.name))}
                />
                Skill: {skill.name}
              </label>
            ))}
            {routines.data?.routines.map((routine) => (
              <label key={routine.id} className="workspace-tool-check">
                <input
                  type="checkbox"
                  checked={routineIds.includes(routine.id)}
                  onChange={() => setRoutineIds(toggle(routineIds, routine.id))}
                />
                Routine: {routine.name} (arrives paused, without private attachments)
              </label>
            ))}
          </fieldset>
        )}
        <label className="field">
          Name
          <input
            required
            maxLength={100}
            value={label}
            onChange={(event) => setLabel(event.target.value)}
          />
        </label>
        <label className="field">
          Description
          <input
            required
            maxLength={1000}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
          />
        </label>
        <p className="text-xs text-muted">
          Secrets, connections and chat history are never included.
        </p>
        {action.error && (
          <p role="alert" className="error">
            {action.error.message}
          </p>
        )}
        <div className="flex justify-end gap-3">
          <button type="button" className="button" onClick={onClose}>
            Cancel
          </button>
          <button className="button primary" disabled={!ready || action.isPending}>
            {action.isPending
              ? 'Publishing…'
              : kind === 'template'
                ? 'Publish template'
                : 'Publish skill'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function ImportedTemplatePreview({ value }: { value: unknown }) {
  const { scope } = usePrivateSession();
  const preview = useQuery({
    queryKey: ['template-import-preview', value],
    queryFn: () =>
      scope.json<BotTemplatePackage>('/api/workspace-library/preview-import', { package: value }),
  });
  return preview.data ? (
    <TemplateImport template={preview.data} source={{ package: preview.data }} published />
  ) : preview.error ? (
    <p className="error" role="alert">
      {preview.error.message}
    </p>
  ) : (
    <p role="status">Validating template…</p>
  );
}
function TemplateImport({
  template,
  source,
  published,
}: {
  template: BotTemplatePackage;
  source: Record<string, unknown>;
  published: boolean;
}) {
  const action = useWorkspaceMutation<{ name: string }>();
  const [name, setName] = useState(template.profile.name),
    [tools, setTools] = useState<string[]>([]);
  const skillCount = template.skills.length,
    routineCount = template.routines.length;
  return (
    <div className="library-import">
      <div className="settings-form">
        <label className="field">
          New bot name
          <input maxLength={40} value={name} onChange={(event) => setName(event.target.value)} />
        </label>
      </div>
      <ListGroup title="Instructions">
        <p className="library-instructions">{template.profile.instructions || 'No instructions'}</p>
      </ListGroup>
      <ListGroup title="Includes">
        {!skillCount && !routineCount && (
          <p className="list-empty">No custom skills or routines.</p>
        )}
        {template.skills.map((skill) => (
          <details key={skill.name} className="list-details library-include">
            <summary>
              {skill.name} · {Object.keys(skill.files).length} files
            </summary>
            {Object.entries(skill.files).map(([path, content]) => (
              <details key={path} className="list-details">
                <summary>{path}</summary>
                <pre>{decodeFile(content)}</pre>
              </details>
            ))}
          </details>
        ))}
        {template.routines.map((routine, index) => (
          <details key={index} className="list-details library-include">
            <summary>
              {routine.name} · {routine.trigger === 'webhook' ? 'Event only' : routine.expression} ·
              paused
            </summary>
            <p className="library-instructions">{routine.prompt}</p>
          </details>
        ))}
      </ListGroup>
      {!!template.profile.enabledTools?.length && (
        <ListGroup title="Optional tools for this copy">
          {template.profile.enabledTools.map((tool) => (
            <label key={tool} className="list-row list-check">
              <input
                type="checkbox"
                checked={tools.includes(tool)}
                onChange={() =>
                  setTools(
                    tools.includes(tool) ? tools.filter((item) => item !== tool) : [...tools, tool],
                  )
                }
              />
              <span className="list-row-main">
                <span className="list-row-title">
                  <span>{toolLabel(tool)}</span>
                </span>
              </span>
            </label>
          ))}
        </ListGroup>
      )}
      {action.error && (
        <p role="alert" className="error">
          {action.error.message}
        </p>
      )}
      {action.data && (
        <p role="status" className="list-empty">
          {action.data.name} is ready in the sidebar. No task was started.
        </p>
      )}
      <div className="settings-save-bar">
        <button
          type="button"
          className="button small"
          onClick={() => download(template, 'bot-template.json')}
        >
          Export
        </button>
        <button
          type="button"
          className="button small primary"
          disabled={action.isPending || !published || !name.trim()}
          onClick={() =>
            action.mutate({
              path: '/api/workspace-library/import',
              body: { ...source, name, enabledTools: tools },
            })
          }
        >
          Create bot
        </button>
      </div>
    </div>
  );
}
function toolLabel(tool: string) {
  const label = tool.replaceAll('_', ' ');
  return label.charAt(0).toUpperCase() + label.slice(1);
}
type SkillPreview = {
  expectedSha256: string | null;
  files: { path: string; before: string | null; after: string | null }[];
};
function decodeFile(value: string | null) {
  if (value === null) return '(absent)';
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(
      Uint8Array.from(atob(value), (char) => char.charCodeAt(0)),
    );
    return text.length > 12000
      ? text.slice(0, 12000) + '\n[Preview shortened; export the revision for the full file.]'
      : text;
  } catch {
    return '(binary file)';
  }
}
function SharedSkillUpdate({ item, bot }: { item: CatalogRevision & { kind: 'skill' }; bot: Bot }) {
  const { scope } = usePrivateSession();
  const preview = useQuery({
    queryKey: ['skill-sync-preview', item.id, item.revision, bot.id, bot.skills],
    queryFn: () =>
      scope.json<SkillPreview>('/api/workspace-library/preview-skill', {
        id: item.id,
        revision: item.revision,
        botId: bot.id,
        requestId: crypto.randomUUID(),
      }),
    enabled: item.published,
  });
  const action = useWorkspaceMutation();
  return (
    <div className="workspace-tools">
      <p>Target: {bot.name}. Applying replaces this skill’s files with this revision.</p>
      {preview.data?.files.map((file) => (
        <details key={file.path}>
          <summary>{file.path}</summary>
          <div className="workspace-tool-preview">
            <div>
              <strong>Installed</strong>
              <pre>{decodeFile(file.before)}</pre>
            </div>
            <div>
              <strong>Revision {item.revision}</strong>
              <pre>{decodeFile(file.after)}</pre>
            </div>
          </div>
        </details>
      ))}
      <div className="workspace-tool-actions">
        <button
          className="button primary"
          disabled={!preview.data || preview.isError || action.isPending || !item.published}
          onClick={() =>
            action.mutate({
              path: '/api/workspace-library/sync-skill',
              body: {
                id: item.id,
                revision: item.revision,
                botId: bot.id,
                expectedSha256: preview.data?.expectedSha256,
              },
            })
          }
        >
          Apply revision to {bot.name}
        </button>
        <button className="button" onClick={() => download(item, 'shared-skill-revision.json')}>
          Export revision
        </button>
      </div>
      {(preview.error || action.error) && (
        <p role="alert" className="error">
          {(preview.error || action.error)?.message}
        </p>
      )}
      {action.isSuccess && <p role="status">Skill revision applied.</p>}
    </div>
  );
}
