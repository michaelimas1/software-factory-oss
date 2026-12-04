import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import tasks from '../api/tasks.js';
import {sign} from './auth.mjs';
import {writeLiveSnapshot} from './live-cache.mjs';

test('review comments are accepted only after a durable enqueue and acked by receipt', async t => {
  Object.assign(process.env, {
    FACTORY_OWNER_EMAIL:'owner@example.test', FACTORY_SESSION_SECRET:randomUUID(),
    AUTH_GOOGLE_ID:'test', AUTH_GOOGLE_SECRET:'test', INGEST_TOKEN:randomUUID(),
    RUNTIME_CACHE_DISABLE_BUILD_CACHE:'true', FACTORY_ORIGINS:'https://factory.example.test'
  });
  const origin='https://factory.example.test';
  const session=await sign({email:process.env.FACTORY_OWNER_EMAIL},'session','5m',origin);
  process.env.VERCEL_OIDC_TOKEN=await sign({},'queue-test','1h',origin);
  delete process.env.VERCEL_OIDC_TOKEN_FILE;
  const headers={host:new URL(origin).host,origin,'content-type':'application/json',
    cookie:'__Host-factory_session='+session};
  const runner={authorization:'Bearer '+process.env.INGEST_TOKEN};
  const command={action:'comment',id:randomUUID(),taskId:'task',reviewId:'revision',note:'Please revise.'};
  await writeLiveSnapshot({tasks:[{id:'task',status:'Awaiting Approval',review:{id:'revision'}}]});

  async function request(method,headers,body){
    const res={setHeader(){},status(code){this.code=code;return this;},json(data){this.data=data;},end(){}};
    await tasks({method,headers,body},res);
    return res;
  }

  let stored;
  let unavailable=true;
  let acknowledged=false;
  const receipt='lease+/=';
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    assert.equal(options.headers.Authorization,'Bearer '+process.env.VERCEL_OIDC_TOKEN);
    if(options.method==='DELETE'){
      assert.ok(url.endsWith('/lease/'+encodeURIComponent(receipt)));
      acknowledged=true;
      return new Response(null,{status:204});
    }
    if(options.headers.Accept){
      const envelope={body:Buffer.from(stored).toString('base64'),receiptHandle:receipt};
      return new Response(JSON.stringify(envelope)+'\n');
    }
    assert.equal(options.headers['Vqs-Idempotency-Key'],command.id);
    if(unavailable)return new Response(null,{status:503});
    stored=options.body;
    return new Response(null,{status:201});
  });
  assert.equal((await request('POST',headers,{...command,reviewId:'old'})).code,409);
  assert.equal((await request('POST',headers,command)).code,503);
  unavailable=false;
  assert.equal((await request('POST',headers,command)).code,202);
  const [pending]=(await request('GET',runner)).data;
  assert.equal(pending.note,command.note);
  assert.equal(pending.id,command.id);
  assert.equal(pending.receiptHandle,receipt);
  assert.equal((await request('PATCH',runner,{id:command.id})).code,400);
  assert.equal(acknowledged,false);
  assert.equal((await request('PATCH',runner,pending)).code,204);
  assert.equal(acknowledged,true);
});
