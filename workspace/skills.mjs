// Trusted guest-side adapter. This file is NEVER executed on the app server.
import { readFile,writeFile,mkdir,readdir,lstat,rm } from 'node:fs/promises';
import { runCapturedProcess } from './output-capture.ts';
import { resolve,join } from 'node:path';
const root='/home/bot/workspace';
const [mode,configPath,resultPath]=process.argv.slice(2);
const config=JSON.parse(await readFile(configPath,'utf8'));
const safe=path=>typeof path==='string'&&path.length<=240&&path.split('/').every(p=>/^[a-zA-Z0-9_. -]+$/.test(p)&&p!=='.'&&p!=='..'&&!p.startsWith('.'));
const target=path=>{if(!safe(path))throw new Error('Unsafe workspace path');return join(root,path);};
async function restore(){
  // Only files/ is managed. Never follow guest-created links while restoring.
  if(config.files!==undefined){
    await rm(join(root,'files'),{recursive:true,force:true});
    await mkdir(join(root,'files'),{recursive:true});
    for(const file of config.files){
      if(!safe(file.path))throw new Error('Invalid durable file path');
      const full=target(`files/${file.path}`);await mkdir(resolve(full,'..'),{recursive:true});await writeFile(full,Buffer.from(file.base64,'base64'));
    }
  }
  // Rebuild skill files from the committed bot catalog before each operation.
  await rm(join(root,'.agents/skills'),{recursive:true,force:true});
  await rm(join(root,'.claude/skills'),{recursive:true,force:true});
  for(const skill of config.skills||[]){
    if(!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(skill.name))throw new Error('Invalid skill');
    for(const [path,base64] of Object.entries(skill.files)){
      if(!safe(path))throw new Error('Invalid skill path');
      const full=join(root,'.agents/skills',skill.name,path);await mkdir(resolve(full,'..'),{recursive:true});await writeFile(full,Buffer.from(base64,'base64'),{mode:0o644});
    }
  }
  await mkdir(join(root,'inputs'),{recursive:true});
  for(const a of config.attachments||[]){const full=target(`inputs/${a.id}-${a.name}`);await writeFile(full,Buffer.from(a.base64,'base64'));}
}
async function collectSkills(){
  const items=[];let total=0,count=0;
  for(const name of await readdir(join(root,'.agents/skills'))){
    if(!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(name))throw new Error('Invalid skill name');
    const dir=join(root,'.agents/skills',name),files={};
    if(!(await lstat(dir)).isDirectory())throw new Error('Skill directories must be real directories');
    async function walk(path=''){
      for(const entry of await readdir(join(dir,path))){
        const relative=path?`${path}/${entry}`:entry;
        if(!safe(relative))throw new Error('Unsafe skill filename');
        const full=join(dir,relative),stat=await lstat(full);
        if(stat.isSymbolicLink())throw new Error('Skill symlinks are not supported');
        if(stat.isDirectory())await walk(relative);
        else if(stat.isFile()){
          if(stat.nlink!==1||stat.size>2_000_000)throw new Error('Invalid skill file size or hardlink');
          total+=stat.size;count++;if(total>12_000_000||count>1000)throw new Error('Skill bundle exceeds limits');
          files[relative]=(await readFile(full)).toString('base64');
        }else throw new Error('Only regular skill files are supported');
      }
    }
    await walk();if(!files['SKILL.md'])throw new Error('SKILL.md missing');
    const previous=config.skills.find(s=>s.name===name);
    const changed=!previous||JSON.stringify(Object.entries(previous.files).sort())!==JSON.stringify(Object.entries(files).sort());
    if(previous?.bundled&&changed)throw new Error('Cannot replace a bundled Render skill');
    if(changed)items.push({name,files});
  }
  return items;
}
let result;
async function collectFiles(){
  const files=[];let total=0;
  const dir=join(root,'files');
  if(!(await lstat(dir)).isDirectory()||(await lstat(dir)).isSymbolicLink())throw new Error('Durable files must be a real directory');
  async function walk(path='',depth=0){
    if(depth>20)throw new Error('Durable file nesting limit exceeded');
    for(const entry of await readdir(join(dir,path))){
      const relative=path?`${path}/${entry}`:entry;
      if(!safe(relative))throw new Error('Unsafe durable file path');
      const full=join(dir,relative),stat=await lstat(full);
      if(stat.isSymbolicLink())throw new Error('Durable file symlinks are not supported');
      if(stat.isDirectory())await walk(relative,depth+1);
      else if(stat.isFile()&&stat.nlink===1){
        total+=stat.size;if(stat.size>4_000_000||total>12_000_000||files.length>=100)throw new Error('Durable file budget exceeded');
        files.push({path:relative,base64:(await readFile(full)).toString('base64')});
      }else throw new Error('Durable files must be regular files');
    }
  }
  await walk();return files;
}
try{
  await restore();
  if(mode==='restore')process.exit(0);
  const gitEnv=config.git?(await import('./bot-git.ts')).gitEnvironment(config.git):{};
  const env={...gitEnv,HOME:'/home/bot',PATH:'/opt/bot-node/bin:/usr/bin:/bin',CI:'1',DISABLE_TELEMETRY:'1',DO_NOT_TRACK:'1',npm_config_ignore_scripts:'true',GIT_TERMINAL_PROMPT:'0'};
  let child;
  if(config.operation.name==='install_skill'){
    const {source,skills}=config.operation.args;
    child=await runCapturedProcess('/opt/bot-node/bin/npx',['--yes','skills@1.7.6','add',source,'--agent','universal','--copy','--yes','--skill',...skills],{cwd:root,env,milliseconds:180_000,limitBytes:500_000});
  }else if(config.operation.name==='coding_agent'){
    await rm(join(root,'outputs'),{recursive:true,force:true});await mkdir(join(root,'outputs'));
    const {runCodingAgent}=await import('./bot-coding-agent.ts');
    child=await runCodingAgent(config.operation.args,gitEnv);
  }else{
    await rm(join(root,'outputs'),{recursive:true,force:true});await mkdir(join(root,'outputs'));
    child=await runCapturedProcess('/bin/bash',['-c',config.operation.args.command],{cwd:root,env,milliseconds:120_000});
  }
  result={stdout:child.stdout,stderr:child.stderr,outputCapture:child.outputCapture,...(Number.isInteger(child.status)?{exitCode:child.status}:{})};
  if(!child.outputCapture.complete){
    const descriptions={output_limit:'the combined output capture limit was exceeded',timeout:'the time limit was reached',spawn_error:'the process could not start'};
    result.error=`Command stopped because ${descriptions[child.outputCapture.reason]}. Captured output is incomplete; execution was not retried.`;
  }else if(child.error||child.status!==0)result.error=child.error||`Command exited ${child.status??'without confirmation'}. Inspect captured stdout and stderr.`;
  if(config.operation.name==='install_skill'){
    if(!result.error)result.skills=await collectSkills();
  }
  else{
    const outputs=[];let total=0;
    for(const name of await readdir(join(root,'outputs'))){
      if(!safe(name)||name.includes('/'))throw new Error('Unsafe output name');
      const path=join(root,'outputs',name),stat=await lstat(path);
      if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1)throw new Error('Outputs must be regular files');
      total+=stat.size;if(stat.size>4_000_000||total>8_000_000||outputs.length>=8)throw new Error('Output budget exceeded');
      const extension=name.split('.').at(-1).toLowerCase(),mime={md:'text/markdown',txt:'text/plain',csv:'text/csv',json:'application/json',png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',pdf:'application/pdf'}[extension]||'application/octet-stream';
      outputs.push({name,mime,base64:(await readFile(path)).toString('base64')});
    }
    result.outputs=outputs;
  }
  if(config.files!==undefined)result.files=await collectFiles();
}catch(error){result={...result,error:[result?.error,String(error.message).slice(0,1500)].filter(Boolean).join(' ')};}
await writeFile(resultPath,JSON.stringify(result),{mode:0o600});
