import {useState} from 'react'
import {Globe,LockKeyhole,Search} from 'lucide-react'
import {GITHUB_REPOSITORY_LIMIT} from '../../../shared/contracts/github'
import type {GitHubRepository} from '../../../shared/contracts/github'
import {SelectField} from '../../components/select-field'
import {Notice} from './ConnectionControls'

export function GitHubRepositories({repositories,selected,onChange}:{repositories:GitHubRepository[];selected:number[];onChange:(ids:number[])=>void}) {
  const [query,setQuery]=useState(''),[owner,setOwner]=useState(''),[selectedOnly,setSelectedOnly]=useState(false)
  const owners=[...new Set(repositories.map(repo=>repo.fullName.split('/')[0]))].sort()
  const search=query.trim().replace(/^https?:\/\/github\.com\//i,'').replace(/\.git\/?$/,'').replace(/\/$/,'').toLowerCase()
  const visible=repositories.filter(repo=>(!owner||repo.fullName.split('/')[0]===owner)&&repo.fullName.toLowerCase().includes(search)&&(!selectedOnly||selected.includes(repo.id)))
  const unavailable=selected.filter(id=>!repositories.some(repo=>repo.id===id))
  const allSelected=visible.length>0&&visible.every(repo=>selected.includes(repo.id))
  const next=[...new Set([...selected,...visible.map(repo=>repo.id)])]
  return <div className="cn-stack">
    <label className="cn-search"><Search size={15} aria-hidden="true"/><input type="search" aria-label="Find repositories" placeholder="Search repositories or paste a GitHub URL…" value={query} onChange={e=>setQuery(e.target.value)}/></label>
    <div className="cn-section-heading"><SelectField label="Organization or account" value={owner} onChange={setOwner} options={[{value:'',label:'All organizations and accounts'},...owners.map(value=>({value,label:value}))]}/><label className="cn-checkbox"><input type="checkbox" checked={selectedOnly} onChange={e=>setSelectedOnly(e.target.checked)}/>Selected only</label></div>
    <div className="cn-section-heading"><span className="cn-help">{selected.length} selected</span><button className="cn-link" type="button" disabled={!visible.length||(!allSelected&&next.length>GITHUB_REPOSITORY_LIMIT)} onClick={()=>onChange(allSelected?selected.filter(id=>!visible.some(repo=>repo.id===id)):next)}>{allSelected?`Deselect matching (${visible.length})`:`Select all matching (${visible.length})`}</button></div>
    <fieldset className="cn-repo-list"><legend className="cn-sr-only">Repositories</legend>
      {visible.map(repo=><label className="cn-repo-row" key={repo.id}><input type="checkbox" checked={selected.includes(repo.id)} disabled={!selected.includes(repo.id)&&selected.length>=GITHUB_REPOSITORY_LIMIT} onChange={e=>onChange(e.target.checked?[...selected,repo.id]:selected.filter(id=>id!==repo.id))}/><span>{repo.fullName}</span><small className="cn-repo-meta"><span title={repo.private?'Private repository':'Public repository'}>{repo.private?<LockKeyhole size={15} aria-hidden="true"/>:<Globe size={15} aria-hidden="true"/>}<span className="cn-sr-only">{repo.private?'Private':'Public'}</span></span>{!repo.canPush&&<span>Read only</span>}</small></label>)}
      {!visible.length&&<p className="cn-empty">No matching repositories.</p>}
      {unavailable.map(id=><label className="cn-repo-row" key={id}><input type="checkbox" checked onChange={()=>onChange(selected.filter(value=>value!==id))}/><span>Repository {id}</span><small>Access removed</small></label>)}
    </fieldset>
    {selected.length>GITHUB_REPOSITORY_LIMIT&&<Notice error>Select up to {GITHUB_REPOSITORY_LIMIT} repositories.</Notice>}
    {unavailable.length>0&&<Notice>Remove unavailable repositories before saving.</Notice>}
  </div>
}
