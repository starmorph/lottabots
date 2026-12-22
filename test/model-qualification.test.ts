import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {qualificationEvidence} from '../src/providers/qualification.ts';
import {QUALIFICATION_CASES,catalogueFromEvidence} from '../src/providers/catalog.ts';

test('evidence importer hashes actual artifacts and rejects fixtures, mismatched routes and missing cases',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'qualification-fixture-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const selection={provider:'openrouter',model:'openai/gpt-5.2'};
  const paths=QUALIFICATION_CASES.map(name=>name+'.json');
  const artifacts=QUALIFICATION_CASES.map(name=>({suite:'bot-parity-v1',adapterVersion:1,selection,upstream:'openai',name,kind:['recovery','isolation'].includes(name)?'integration':'live',passed:true,checkedAt:new Date().toISOString(),observations:{testOnly:true}}));
  for(let i=0;i<paths.length;i++)await writeFile(join(dir,paths[i]),JSON.stringify(artifacts[i]));
  const manifest=join(dir,'manifest.json');const candidate={selection,label:'Fixture only',upstream:'openai',evidence:paths};
  await writeFile(manifest,JSON.stringify({models:[candidate]}));
  const result=await qualificationEvidence(manifest);const catalog=catalogueFromEvidence(result);
  assert.equal(catalog.models[0].profile.upstream,'openai');
  assert.match(JSON.stringify(result),new RegExp(createHash('sha256').update(await readFile(join(dir,paths[0]))).digest('hex')));
  assert.doesNotMatch(JSON.stringify(result),/testOnly|observations/);
  for(const edit of [{kind:'fixture'},{passed:false},{upstream:'another-host'},{checkedAt:new Date(Date.now()-31*86400000).toISOString()},{observations:{}}]){
    await writeFile(join(dir,paths[0]),JSON.stringify({...artifacts[0],...edit}));await assert.rejects(qualificationEvidence(manifest));
  }
  await writeFile(join(dir,paths[0]),JSON.stringify(artifacts[0]));
  await writeFile(manifest,JSON.stringify({models:[{...candidate,evidence:paths.slice(1)}]}));await assert.rejects(qualificationEvidence(manifest),/complete parity/);
});
