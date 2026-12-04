import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import test from 'node:test';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import handler from '../api/mcp.js';
import {sign} from './auth.mjs';
import {liveStatus,writeLiveSnapshot} from './live-cache.mjs';

test('serves Factory tools over MCP and tracks tickets through the existing queue',async t=>{
  Object.assign(process.env,{
    FACTORY_PROJECTS_JSON:JSON.stringify({jeff:{name:'Jeff'}}),INGEST_TOKEN:randomUUID(),FACTORY_SESSION_SECRET:randomUUID(),RUNTIME_CACHE_DISABLE_BUILD_CACHE:'true'
  });
  delete process.env.FACTORY_MCP_TOKEN;
  delete process.env.VERCEL_OIDC_TOKEN_FILE;
  delete process.env.FACTORY_TASK_BACKEND;
  delete process.env.FACTORY_TASK_INTAKE_PAUSED;
  process.env.VERCEL_OIDC_TOKEN=await sign({},'queue-test','1h','https://factory.example');

  const server=createServer(async(req,res)=>{
    // Match the parsed JSON body passed by the hosted function runtime.
    try {
      if(req.method==='POST'){
        let body='';
        for await(const chunk of req)body+=chunk;
        req.body=JSON.parse(body);
      }
      await handler(req,res);
    } catch(error) {
      t.diagnostic(error.stack);
      if(!res.headersSent)res.writeHead(500);
      res.end();
    }
  });
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const url=new URL(`http://127.0.0.1:${server.address().port}/api/mcp`);
  const token=randomUUID();
  const headers={Authorization:'Bearer '+token};
  assert.equal((await fetch(url,{headers})).status,401);
  process.env.FACTORY_MCP_TOKEN=token;
  assert.equal((await fetch(url,{headers:{Authorization:'Bearer '+process.env.INGEST_TOKEN}})).status,401);
  assert.equal((await fetch(url,{headers:{...headers,Origin:'https://other.example'}})).status,403);
  assert.equal((await fetch(url,{headers})).status,405);

  const actualFetch=globalThis.fetch;
  const queued=new Map();
  let rejectEnqueue=false;
  let postgresTicket;
  t.mock.method(globalThis,'fetch',async (target,options)=>{
    const host=new URL(target instanceof Request?target.url:target).hostname;
    if(host===url.hostname)return actualFetch(target,options);
    if(host==='api.factory-test.example'){
      assert.match(JSON.parse(options.body).query,/FROM factory_tasks/);
      return Response.json({fields:[{name:'task',dataTypeID:3802}],rows:[[JSON.stringify(postgresTicket)]]});
    }
    assert.equal(host,'iad1.vercel-queue.com');
    assert.equal(options.method,'POST');
    const command=JSON.parse(options.body);
    assert.equal(options.headers['Vqs-Idempotency-Key'],command.id);
    if(rejectEnqueue)return new Response(null,{status:503});
    if(!queued.has(command.id))queued.set(command.id,command);
    return new Response(null,{status:201});
  });

  const client=new Client({name:'factory-test',version:'1.0.0'});
  await client.connect(new StreamableHTTPClientTransport(url,{requestInit:{headers}}));
  const call=(name,args={})=>client.callTool({name,arguments:args});
  const {tools}=await client.listTools();
  assert.deepEqual(tools.map(tool=>tool.name),['list_projects','create_ticket','list_tickets','get_ticket']);
  assert.ok((await call('list_projects')).structuredContent.projects.some(project=>project.name==='Jeff'));
  assert.equal((await call('list_tickets')).isError,true);
  assert.equal((await liveStatus()).viewing,true);

  const request={project:'Jeff',title:'Improve search',description:'Preserve filters on return.',requestId:randomUUID()};
  assert.equal((await call('create_ticket',{...request,project:'Missing'})).isError,true);
  assert.equal((await call('create_ticket',{...request,title:'   '})).isError,true);
  process.env.FACTORY_TASK_INTAKE_PAUSED='1';
  assert.equal((await call('create_ticket',request)).isError,true);
  delete process.env.FACTORY_TASK_INTAKE_PAUSED;
  assert.equal(queued.size,0);
  rejectEnqueue=true;
  const failed=await call('create_ticket',request);
  assert.equal(failed.isError,true);
  assert.ok(failed.content[0].text.includes(request.requestId));
  rejectEnqueue=false;
  for(let attempt=0;attempt<2;attempt++){
    assert.deepEqual((await call('create_ticket',request)).structuredContent,
      {requestId:request.requestId,queued:true,project:'Jeff'});
  }
  assert.equal(queued.size,1);
  assert.equal(queued.get(request.requestId).description,request.description);
  assert.equal((await liveStatus()).commands,true);

  const first={id:request.requestId,identifier:'JEFF-123',project:'Jeff',title:request.title,
    status:'Needs Input',updatedAt:'2026-12-01T00:00:00Z',pr:'https://github.example/pr/2',
    conversation:[{id:request.requestId,body:request.description},{id:'question',body:'Which filters?',author:'Runner'}]};
  const second={id:'second',identifier:'JEFF-124',project:'Jeff',status:'Needs Input',updatedAt:'2026-12-02T00:00:00Z'};
  const synced='2026-12-02T01:00:00Z';
  await writeLiveSnapshot({synced,tasks:[first,second,{...second,id:'third',status:'Done'}]});
  const list=(await call('list_tickets',{project:'jeff',status:'needs input',limit:1})).structuredContent;
  assert.equal(list.tickets[0].id,'second');
  assert.equal(list.total,2);
  assert.equal(list.nextOffset,1);
  assert.equal(list.syncedAt,synced);
  assert.equal((await call('list_tickets')).structuredContent.total,3);
  assert.equal((await call('get_ticket',{id:request.requestId})).structuredContent.ticket.latestUpdate.body,'Which filters?');
  assert.equal((await call('get_ticket',{id:'jeff-123'})).structuredContent.ticket.pr,first.pr);
  assert.equal((await call('get_ticket',{id:'unknown'})).structuredContent.found,false);

  process.env.FACTORY_TASK_BACKEND='postgres';
  process.env.FACTORY_DATABASE_URL='postgresql://user:password@ep-test.factory-test.example/factory';
  postgresTicket={...first,identifier:'FACTORY-12345678',status:'Awaiting Approval',review:{sha:'abc',summary:'Verified'}};
  const native=(await call('get_ticket',{id:postgresTicket.identifier})).structuredContent;
  assert.deepEqual(native.ticket.review,{sha:'abc',summary:'Verified'});
  assert.equal(native.syncedAt,undefined);
  const nativeCreate=(await call('create_ticket',{project:'Jeff',title:'More search',description:'Add tests.'})).structuredContent;
  assert.equal(queued.get(nativeCreate.requestId).actor,'Factory MCP');
  await client.close();
});
