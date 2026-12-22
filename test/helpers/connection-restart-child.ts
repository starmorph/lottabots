import { Store } from '../../src/store.ts';
import { persistentService } from './connection-persistence.ts';
const schema=process.argv[2], mode=process.argv[3];
if(!process.env.TEST_DATABASE_URL || !schema)throw new Error('Missing test database');
const store=await Store.open(process.env.TEST_DATABASE_URL,{schema});
const f=await persistentService(store);
try {
  if(mode==='connect'){
    const id=await f.connect();
    await f.service.grant(id,{botId:'scout',tools:['read'],allowWrites:false});
    process.stdout.write(JSON.stringify({id}));
  } else {
    const state=await f.service.state();
    const c=state.connections[0];
    const tools=await f.service.toolsForBot('scout');
    const result=await f.execute(c.id);
    process.stdout.write(JSON.stringify({status:c.status,tools,result,observed:f.observed}));
  }
} finally {f.service.close();await store.close();}
