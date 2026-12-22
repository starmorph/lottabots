import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { ArtifactShareState } from '../../shared/contracts/artifact-share'
import type { Artifact } from '../lib/api'
import { usePrivateSession } from './private-session'
import { Icon, Modal } from './ui'
import { LoadingLabel } from './loading'

export function ArtifactSharing({ artifact, onClose }: { artifact: Artifact; onClose: () => void }) {
  const { scope } = usePrivateSession(), client = useQueryClient()
  const key = ['artifact-share', artifact.seriesId ?? artifact.id], path = `/api/artifacts/${artifact.id}/share`
  const { data, error, isPending } = useQuery({ queryKey: key, queryFn: ({ signal }) => scope.json<ArtifactShareState>(path, undefined, signal) })
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState(''), [failure, setFailure] = useState('')
  const [audience, setAudience] = useState<'private' | 'link'>('private')
  const share = data?.share, version = artifact.version ?? 1
  const hasUpdate = share && version > share.publishedVersion
  async function change(action: 'create' | 'revoke' | 'publish') {
    if (busy) return
    setBusy(true); setFailure(''); setNotice('')
    try {
      let next: ArtifactShareState
      if (action === 'revoke') {
        const response = await scope.fetch(path, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: '{}' })
        if (!response.ok) throw new Error('Could not revoke the link. Refresh sharing settings before trying again.')
        next = { share: null }; setAudience('private')
      } else next = await scope.json<ArtifactShareState>(action === 'publish' ? `${path}/publish` : path, action === 'publish' ? { expectedPublishedArtifactId: share?.publishedArtifactId } : {})
      scope.assertActive(); client.setQueryData(key, next)
      setNotice(action === 'revoke' ? 'Link revoked.' : action === 'publish' ? 'Update published. The share URL is unchanged.' : 'Share link created.')
    } catch (error) {
      setFailure(error instanceof Error ? error.message : 'Could not update sharing.')
      void client.invalidateQueries({ queryKey: key })
    } finally { setBusy(false) }
  }
  async function copy() {
    if (!share) return
    try { await navigator.clipboard.writeText(share.url); scope.assertActive(); setNotice('Link copied.'); setFailure('') }
    catch { setFailure('Select the link below and copy it to share.') }
  }
  return <Modal title="Share artifact" subtitle={`${artifact.name} · Version ${version}`} onClose={onClose}><section className="artifact-sharing" aria-label="Artifact sharing settings">
    {isPending ? <p role="status"><LoadingLabel>Loading sharing settings…</LoadingLabel></p> : error ? <p className="error" role="alert">Could not load sharing settings. <button className="button" onClick={() => void client.invalidateQueries({ queryKey: key })}>Try again</button></p> : <>
      <fieldset disabled={busy}><legend>Who can view</legend>
        <label><input type="radio" name="artifact-audience" checked={!share && audience==='private'} onChange={()=>setAudience('private')} disabled={!!share}/><span><strong>Bot Hub only</strong><small>{share ? 'Revoke the link to limit access to your Bot Hub.' : 'Keep this artifact inside your Bot Hub'}</small></span></label>
        <label><input type="radio" name="artifact-audience" checked={!!share || audience==='link'} onChange={()=>setAudience('link')}/><span><strong>Anyone with the link</strong><small>View and download. No sign-in needed.</small></span></label>
      </fieldset>
      <p className="artifact-sharing-note">Only this artifact is shared. Your conversation stays private. Edits stay private until you publish an update.</p>
      {share ? <>
        <input aria-label="Shareable link" readOnly value={share.url} onFocus={event => event.currentTarget.select()}/>
        <p className="artifact-sharing-note">Version {share.publishedVersion} is published.{hasUpdate && ` Version ${version} is a private draft.`}</p>
        {hasUpdate && <p>Publish version {version} to replace version {share.publishedVersion} for everyone with this link. The URL stays the same.</p>}
        <div className="artifact-sharing-actions"><button className="button" disabled={busy} onClick={() => void change('revoke')}>Revoke link</button><button className="button" onClick={() => void copy()} disabled={busy}><Icon name="copy"/>Copy link</button>{hasUpdate && <button className="button primary" disabled={busy} onClick={()=>void change('publish')}>Publish update</button>}</div>
        <a className="button" href={share.url} target="_blank" rel="noreferrer">Preview recipient view</a>
      </> : <button className="button primary" disabled={busy||audience!=='link'} onClick={() => void change('create')}>Create link</button>}
    </>}
    {busy && <p role="status"><LoadingLabel>Saving sharing settings…</LoadingLabel></p>}
    {failure && <p className="error" role="alert">{failure}</p>}{notice && <p role="status">{notice}</p>}
  </section></Modal>
}
