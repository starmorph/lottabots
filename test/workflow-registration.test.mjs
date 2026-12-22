import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

test('hosted Workflow registration succeeds before model identity is configured', () => {
  const result=spawnSync(process.execPath,['--input-type=module','-e',`
    await import('./src/workflows.ts');
    const {validateModelAuthConfig}=await import('./src/providers/credentials.ts');
    try { validateModelAuthConfig(); process.exitCode=2; }
    catch { console.log('registered; execution authentication still required'); }
  `],{cwd:new URL('..',import.meta.url),env:{PATH:process.env.PATH,RENDER:'true',MODEL_AUTH_MODE:'workload-identity',RENDER_SDK_AUTO_START:'false'},encoding:'utf8',timeout:10000});
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/registered; execution authentication still required/);
});
