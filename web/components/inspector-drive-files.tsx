import { openDrive } from '../lib/ready-drive';
import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  ChevronRight,
  FileText,
  Folder,
  HardDrive,
  Plus,
  Paperclip,
  Search,
  X,
} from 'lucide-react';
import type { DrivePage, DrivePreview, InspectorDrive } from '../../shared/contracts/project-drive';
import { usePrivateSession } from './private-session';
import { LoadingIndicator } from './loading';
import { RefreshButton } from './refresh-button';
import './inspector-drive-files.css';

type DriveBot = { id: string; name: string };
type DriveLocation = { folder: string; file: string; search: string; pages: number[] };
const rootLocation: DriveLocation = { folder: '', file: '', search: '', pages: [0] };

function DriveLoading() {
  return (
    <div className="drive-loading" role="status">
      <LoadingIndicator size={12} />
      Loading…
    </div>
  );
}
function displayPath(path: string, bots: DriveBot[]) {
  const parts = path.split('/');
  if (parts[0] === 'bots' && parts.length > 1)
    parts[1] = bots.find((bot) => bot.id === parts[1])?.name ?? parts[1];
  return parts;
}
type UploadFiles = (files: File[], driveId: string, folder: string) => void;
export function InspectorDriveFiles({
  botId,
  onUpload,
  uploading,
  bots,
  onAttach,
}: {
  botId: string;
  onUpload: UploadFiles;
  uploading: boolean;
  bots: DriveBot[];
  onAttach: (id: string) => void;
}) {
  const { scope } = usePrivateSession();
  const url = `/api/bots/${encodeURIComponent(botId)}/drive-files`;
  const drive = useQuery({
    queryKey: ['project-drives', 'inspector', botId],
    queryFn: ({ signal }) => scope.json<InspectorDrive>(url, undefined, signal),
    refetchInterval: (query) =>
      query.state.data?.ready === false && !query.state.error ? 10000 : false,
    retry: false,
  });
  const opening = useMutation({
    mutationFn: async (current: NonNullable<InspectorDrive>) => {
      await openDrive(scope, url, current);
      await drive.refetch();
    },
    retry: false,
  });
  if (drive.error)
    return (
      <p role="alert">
        Couldn’t load the assigned drive.{' '}
        <button onClick={() => void drive.refetch()}>Retry</button>
      </p>
    );
  if (drive.isPending) return <DriveLoading />;
  if (!drive.data)
    return (
      <p className="empty-detail">
        Assign this bot a drive in Settings → Project drives to browse and upload files.
      </p>
    );
  return (
    <DriveBrowser
      key={drive.data.id}
      botId={botId}
      drive={drive.data}
      url={url}
      bots={bots}
      onUpload={onUpload}
      uploading={uploading}
      onAttach={onAttach}
      opening={opening.isPending}
      openError={opening.error}
      onOpen={() => {
        if (drive.data) opening.mutate(drive.data);
      }}
      onRefresh={() => drive.refetch()}
    />
  );
}

function DriveBrowser({
  botId,
  drive,
  url,
  bots,
  onUpload,
  uploading,
  onAttach,
  opening,
  openError,
  onOpen,
  onRefresh,
}: {
  botId: string;
  drive: NonNullable<InspectorDrive>;
  url: string;
  bots: DriveBot[];
  onUpload: UploadFiles;
  uploading: boolean;
  onAttach: (id: string) => void;
  opening: boolean;
  openError: Error | null;
  onOpen: () => void;
  onRefresh: () => Promise<unknown>;
}) {
  const client = useQueryClient();
  const picker = useRef<HTMLInputElement>(null);
  const driveId = drive.id;
  const { scope } = usePrivateSession();
  const locationKey = ['drive-location', botId, driveId];
  const { data: location } = useQuery({
    queryKey: locationKey,
    queryFn: () => rootLocation,
    initialData: rootLocation,
    enabled: false,
  });
  const { folder, file, search, pages } = location;
  const [term, setTerm] = useState(search);
  function navigate(changes: Partial<DriveLocation>) {
    client.setQueryData<DriveLocation>(locationKey, { ...location, pages: [0], ...changes });
  }
  const publish = useMutation({
    mutationFn: (path: string) =>
      scope.json<{ id: string }>(url, { driveId, mode: 'snapshot', path }),
    retry: false,
  });
  const offset = pages.at(-1) ?? 0;
  const mode = file ? (/\.(png|jpe?g)$/i.test(file) ? 'image' : 'read') : search ? 'find' : 'list';
  const query = useQuery({
    enabled: drive.ready,
    queryKey: ['drive-contents', driveId, mode, file || folder, file ? '' : search, offset],
    queryFn: ({ signal }) =>
      scope.json<DrivePage | DrivePreview | { base64: string; mime: string }>(
        url,
        { driveId, mode, path: file || folder, query: file ? '' : search, offset },
        signal,
      ),
    retry: false,
    staleTime: 30_000,
    gcTime: mode === 'image' ? 60_000 : 5 * 60_000,
    refetchOnWindowFocus: false,
  });
  const result = query.data;
  function back() {
    publish.reset();
    if (file) navigate({ file: '' });
    else if (search) {
      navigate({ search: '' });
      setTerm('');
    } else navigate({ folder: folder.split('/').slice(0, -1).join('/') });
  }
  const destination = file ? file.split('/').slice(0, -1).join('/') : folder;
  const uploadLabel =
    'Upload files to ' +
    [drive.label, ...displayPath(destination, bots)].filter(Boolean).join(' / ');
  const pagination = result &&
    'nextOffset' in result &&
    (pages.length > 1 || result.nextOffset !== null) && (
      <nav aria-label="Drive pages">
        {pages.length > 1 && (
          <button onClick={() => navigate({ pages: pages.slice(0, -1) })}>Previous</button>
        )}
        {result.nextOffset !== null && (
          <button
            onClick={() => {
              if (result.nextOffset !== null) navigate({ pages: [...pages, result.nextOffset] });
            }}
          >
            Next
          </button>
        )}
      </nav>
    );
  const status = query.isPending ? (
    <DriveLoading />
  ) : query.error ? (
    <p role="alert">{query.error.message}</p>
  ) : null;
  return (
    <section className="shelf drive-files" aria-label="Drive files">
      <header className="inspector-library-heading drive-heading">
        <h3>
          <HardDrive size={14} aria-hidden="true" />
          <span title={drive.label}>{drive.label}</span>
        </h3>
        <button
          type="button"
          className="icon-button drive-action"
          title={uploadLabel}
          aria-label={uploading ? 'Uploading files' : uploadLabel}
          aria-busy={uploading}
          disabled={uploading || opening}
          onClick={() => picker.current?.click()}
        >
          {uploading ? <LoadingIndicator size={16} /> : <Plus size={17} aria-hidden="true" />}
        </button>
        <RefreshButton
          label="Refresh drive files"
          className="icon-button drive-action"
          onRefresh={async () => {
            await onRefresh();
            await client.invalidateQueries({ queryKey: ['drive-contents', driveId] });
          }}
        />
      </header>
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        tabIndex={-1}
        onChange={(event) => {
          const chosen = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = '';
          if (chosen.length) onUpload(chosen, driveId, destination);
        }}
      />
      {!drive.ready ? (
        <p className="empty-detail">
          <button className="button" disabled={opening} onClick={onOpen}>
            {opening ? 'Opening drive…' : 'Open drive'}
          </button>
          {openError && <span role="alert">{openError.message}</span>}
        </p>
      ) : file ? (
        <>
          <div className="drive-location">
            <button className="icon-button" aria-label="Go back" type="button" onClick={back}>
              <ArrowLeft size={16} />
            </button>
            <span>{search ? 'Search results' : displayPath(folder, bots).at(-1) || 'Files'}</span>
          </div>
          <article className="drive-file-card" aria-label="File preview">
            <h4 title={file}>{file.split('/').at(-1)}</h4>
            <div className="drive-file-body">
              {status ||
                (result &&
                  ('base64' in result ? (
                    <img
                      className="drive-image-preview"
                      alt={file.split('/').at(-1)}
                      src={`data:${result.mime};base64,${result.base64}`}
                    />
                  ) : 'content' in result ? (
                    <pre className="drive-preview">{result.content || 'Empty file'}</pre>
                  ) : null))}
              {pagination}
            </div>
            <footer>
              <span>
                {file
                  .split('/')
                  .at(-1)
                  ?.match(/\.([a-z0-9]{1,10})$/i)?.[1]
                  ?.toUpperCase() || 'File'}
              </span>
              <button
                type="button"
                className="drive-attach"
                aria-label="Attach to message"
                title="Attach to message"
                disabled={publish.isPending}
                aria-busy={publish.isPending}
                onClick={() =>
                  publish.mutate(file, { onSuccess: (artifact) => onAttach(artifact.id) })
                }
              >
                {publish.isPending ? (
                  <LoadingIndicator size={14} />
                ) : (
                  <Paperclip size={14} aria-hidden="true" />
                )}
                {publish.isPending ? 'Attaching…' : 'Attach'}
              </button>
            </footer>
            {publish.error && <p role="alert">{publish.error.message}</p>}
          </article>
        </>
      ) : (
        <>
          {(folder || search) && (
            <div className="drive-location">
              <button className="icon-button" aria-label="Go back" type="button" onClick={back}>
                <ArrowLeft size={16} />
              </button>
              <span title={folder}>
                {search ? 'Search results' : displayPath(folder, bots).join(' / ')}
              </span>
            </div>
          )}
          <form
            className="drive-search"
            onSubmit={(event) => {
              event.preventDefault();
              navigate({ search: term.trim() });
            }}
          >
            <Search size={15} aria-hidden="true" />
            <input
              type="search"
              value={term}
              onChange={(event) => setTerm(event.target.value)}
              aria-label="Search drive filenames"
              placeholder="Find a file…"
            />
            {(term || search) && (
              <button
                className="drive-clear"
                aria-label="Clear search"
                type="button"
                onClick={() => {
                  setTerm('');
                  navigate({ search: '' });
                }}
              >
                <X size={14} />
              </button>
            )}
            <button className="drive-submit" type="submit" disabled={!term.trim()}>
              Search
            </button>
          </form>
          {status ||
            (result && 'entries' in result && (
              <>
                {!!result.entries.length && (
                  <ul className="drive-list">
                    {result.entries.map((entry) => (
                      <li key={entry.path}>
                        <button
                          type="button"
                          className="drive-entry"
                          title={entry.path}
                          onClick={() => {
                            if (entry.directory) {
                              navigate({ folder: entry.path, search: '' });
                              setTerm('');
                            } else navigate({ file: entry.path });
                          }}
                        >
                          {entry.directory ? <Folder size={16} /> : <FileText size={16} />}
                          <span className="drive-entry-label">
                            {displayPath(entry.path, bots).at(-1)}
                            {search && (
                              <small>
                                {displayPath(entry.path, bots).slice(0, -1).join(' / ')}
                              </small>
                            )}
                          </span>
                          <ChevronRight size={14} aria-hidden="true" />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {!result.entries.length && (
                  <p className="empty-detail">
                    {search ? 'No matching files in this search.' : 'This folder is empty.'}
                  </p>
                )}
                {result.incomplete && (
                  <p className="empty-detail">
                    Partial listing. Open a folder to narrow the search.
                  </p>
                )}
              </>
            ))}
          {pagination}
        </>
      )}
    </section>
  );
}
