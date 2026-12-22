import test from 'node:test';
import {execFileSync} from 'node:child_process';
test('Python desktop transport and timeout regressions',()=>{
 execFileSync('python3',['-B','test/desktop-bridge.test.py'],{stdio:'pipe'});
});
