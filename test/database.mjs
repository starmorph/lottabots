import pg from 'pg';
import { randomUUID,createHash } from 'node:crypto';
import { after } from 'node:test';
import { Store } from '../src/store.ts';
import {initializeLegacyStarterFixture} from './helpers/legacy-starters.ts';
const schemas=new Set(),stores=[];
export async function testStore(key=randomUUID(),{legacyStarters=true}={}) {
  if(!process.env.TEST_DATABASE_URL)throw new Error('Use npm test to start isolated Postgres tests');
  const schema='test_'+createHash('sha256').update(key).digest('hex').slice(0,20);
  const admin=new pg.Client({connectionString:process.env.TEST_DATABASE_URL});await admin.connect();
  try{await admin.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);}finally{await admin.end();}
  schemas.add(schema);const store=await Store.open(process.env.TEST_DATABASE_URL,{schema});stores.push(store);if(legacyStarters)await initializeLegacyStarterFixture(store);return store;
}
after(async()=>{
  for(const store of stores)await store.close();
  const admin=new pg.Client({connectionString:process.env.TEST_DATABASE_URL});await admin.connect();
  try{for(const schema of schemas)await admin.query(`DROP SCHEMA ${schema} CASCADE`);}finally{await admin.end();}
});
