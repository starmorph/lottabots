import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const run=promisify(execFile),helper=fileURLToPath(new URL('../desktop/startup.sh',import.meta.url));
async function fixture(t,script){
 const directory=await mkdtemp(join(tmpdir(),'desktop-startup-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 return run('bash',['-c',`set -euo pipefail\nsource "$STARTUP_HELPER"\nsleep(){ :; }\n${script}`],{env:{...process.env,STARTUP_HELPER:helper,PROBE_DIRECTORY:directory},timeout:5000});
}

test('desktop waits for actual X clients to connect instead of treating a socket path as readiness',async t=>{
 const {stdout}=await fixture(t,`
  touch "$PROBE_DIRECTORY/X99"
  probes=0
  xdotool(){ probes=$((probes+1)); [ "$probes" -ge 3 ]; }
  wait_for_display 5
  test "$probes" -eq 3
  echo 'Display accepts clients before window manager startup'
 `);
 assert.match(stdout,/Display accepts clients/);
});

test('desktop does not start the browser until the window manager advertises readiness',async t=>{
 const {stdout}=await fixture(t,`
  xprop(){
   echo probe >> "$PROBE_DIRECTORY/wm-probes"
   if [ "$(wc -l < "$PROBE_DIRECTORY/wm-probes")" -ge 3 ]; then
    echo '_NET_SUPPORTING_WM_CHECK(WINDOW): window id # 0x20020b'
   else echo '_NET_SUPPORTING_WM_CHECK: not found.'; fi
  }
  wait_for_window_manager $$ 5
  test "$(wc -l < "$PROBE_DIRECTORY/wm-probes")" -eq 3
  echo 'Window manager ready before browser launch'
 `);
 assert.match(stdout,/Window manager ready/);
});

test('failed display or window manager startup fails explicitly rather than exposing a clipped desktop',async t=>{
 await assert.rejects(fixture(t,'xdotool(){ return 1; }; wait_for_display 3'),error=>/Virtual display did not become ready/.test(error.stderr));
 await assert.rejects(fixture(t,'xprop(){ echo "_NET_SUPPORTING_WM_CHECK: not found."; }; wait_for_window_manager $$ 3'),error=>/Window manager did not become ready/.test(error.stderr));
 await assert.rejects(fixture(t,'wait_for_window_manager 99999999 3'),error=>/Window manager exited/.test(error.stderr));
});
