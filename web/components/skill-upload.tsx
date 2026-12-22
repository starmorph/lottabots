import { useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { FileUp } from 'lucide-react';
import { ApiError, type Skill } from '../lib/api';
import {
  prepareSkillUpload,
  type PickedSkillFile,
  type PreparedSkillUpload,
} from '../../shared/contracts/skill-upload';
import { readSkillZip } from '../../shared/contracts/skill-zip';
import { usePrivateSession } from './private-session';
import { LoadingIndicator } from './loading';

type Pending = { upload: PreparedSkillUpload; requestId: string; expectedSha256: string | null };
const size = (bytes: number) =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1048576
      ? `${Math.round(bytes / 1024)} KB`
      : `${(bytes / 1048576).toFixed(1)} MB`;
const fileCount = (upload: PreparedSkillUpload) => {
  const count = Object.keys(upload.files).length;
  return `${count} file${count === 1 ? '' : 's'}`;
};
/** A Markdown file is the SKILL.md itself; a .zip or .skill archive holds the whole skill folder. */
async function readPicked(file: File): Promise<PickedSkillFile[]> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (/\.(zip|skill)$/i.test(file.name)) return readSkillZip(bytes);
  if (/\.(md|markdown)$/i.test(file.name)) return [{ path: file.name, bytes }];
  throw new Error('Choose a SKILL.md, .zip or .skill file.');
}

export function SkillUpload({ botId, skills }: { botId: string; skills: Skill[] }) {
  const { scope } = usePrivateSession(),
    client = useQueryClient();
  const fileInput = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<Pending | null>(null),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [reading, setReading] = useState(false);
  const mutation = useMutation({
    retry: false,
    mutationFn: async (next: Pending) => {
      const result = await scope.json<{ replaced: boolean }>(
        `/api/bots/${encodeURIComponent(botId)}/skills/upload`,
        {
          requestId: next.requestId,
          files: next.upload.files,
          expectedSha256: next.expectedSha256,
        },
      );
      scope.assertActive();
      return result;
    },
    onSuccess: async (result, next) => {
      setPending(null);
      setNotice(
        `${result.replaced ? 'Replaced' : 'Added'} ${next.upload.name}. The bot uses it from its next task.`,
      );
      await client.invalidateQueries({ queryKey: ['workspace'] });
    },
    onError: async (failure) => {
      setPending(null);
      if (failure instanceof ApiError && failure.status === 409) {
        setError(
          'That skill changed or was installed while you were choosing. Choose the file again to review the replacement.',
        );
        await client.invalidateQueries({ queryKey: ['workspace'] });
        return;
      }
      setError(failure instanceof Error ? failure.message : 'The skill could not be uploaded.');
    },
  });
  const busy = reading || mutation.isPending;
  async function pick(input: HTMLInputElement) {
    const file = input.files?.[0];
    input.value = '';
    if (!file || busy) return;
    setError('');
    setNotice('');
    setReading(true);
    try {
      const upload = prepareSkillUpload(await readPicked(file));
      const existing = skills.find((skill) => skill.name === upload.name);
      if (existing?.bundled)
        throw new Error(
          `“${upload.name}” is a skill included with Render and can’t be replaced. Give your skill a different name in its frontmatter.`,
        );
      const next = {
        upload,
        requestId: crypto.randomUUID(),
        expectedSha256: existing?.sha256 ?? null,
      };
      if (existing) setPending(next);
      else mutation.mutate(next);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The skill could not be read.');
    } finally {
      setReading(false);
    }
  }
  return (
    <div className="skill-upload">
      <div className="skill-upload-actions">
        <button
          type="button"
          disabled={busy || !!pending}
          onClick={() => fileInput.current?.click()}
        >
          <FileUp size={13} aria-hidden="true" />
          Upload skill
        </button>
        <span className="skill-upload-formats">SKILL.md, .zip or .skill</span>
        {busy && <LoadingIndicator />}
      </div>
      <input
        ref={fileInput}
        type="file"
        aria-label="Skill file"
        accept=".md,.markdown,.zip,.skill,text/markdown,application/zip"
        hidden
        onChange={(e) => void pick(e.target)}
      />
      {pending && (
        <div
          className="skill-upload-confirm"
          role="alertdialog"
          aria-label={`Replace ${pending.upload.name}`}
        >
          <p>
            <strong>Replace {pending.upload.name}?</strong> The installed version is replaced by the{' '}
            {fileCount(pending.upload)} you chose ({size(pending.upload.bytes)}). Files not in your
            upload are removed.
          </p>
          <div className="skill-upload-actions">
            <button
              type="button"
              className="primary"
              disabled={mutation.isPending}
              onClick={() => mutation.mutate(pending)}
            >
              Replace
            </button>
            <button type="button" disabled={mutation.isPending} onClick={() => setPending(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {error && (
        <p className="skill-upload-error" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="skill-upload-notice" role="status">
          {notice}
        </p>
      )}
    </div>
  );
}
