import assert from 'node:assert/strict';
import {createHash,createHmac,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {get} from 'node:http';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createDashboard} from '../local.mjs';

test('local tasks and private evidence survive a dashboard restart', async () => {
  const directory=mkdtempSync(join(tmpdir(),'factory-local-'));
  let server;
  async function close(){
    if(!server)return;
    const closed=once(server,'close');
    server.close();
    server.closeAllConnections();
    await closed;
    server=undefined;
  }
  try {
    const reserve=createServer().listen(0,'127.0.0.1');
    await once(reserve,'listening');
    const {port}=reserve.address();
    await new Promise(resolve=>reserve.close(resolve));
    const origin='http://127.0.0.1:'+port;
    const secret=randomUUID()+randomUUID();
    writeFileSync(join(directory,'local-token'),secret,{mode:0o600});
    writeFileSync(join(directory,'config.json'),JSON.stringify({projects:{demo:{name:'Demo',repo:'example/demo',type:'Project'}}}));
    const start=async ()=>{
      server=(await createDashboard({directory,port,local:true})).listen(port,'127.0.0.1');
      await once(server,'listening');
    };
    await start();
    const runner={authorization:'Bearer '+secret};
    const request=(path,{method='GET',headers={},body}={})=>fetch(origin+path,{
      method,headers:{connection:'close',...(body && {'content-type':'application/json'}),...headers},
      body:body && JSON.stringify(body)
    });
    const rebindingStatus=await new Promise((resolve,reject)=>{
      get(origin+'/',{headers:{Host:'outside.example'}},response=>{
        response.resume();
        resolve(response.statusCode);
      }).on('error',reject);
    });
    assert.equal(rebindingStatus,403);
    assert.match((await request('/')).headers.get('content-security-policy'),/frame-ancestors 'none'/);
    assert.equal((await request('/api/snapshot')).status,401);
    assert.equal((await request('/api/snapshot?presence=1',{headers:runner})).status,200);
    const now=Math.floor(Date.now()/1000);
    const launchKey=expires=>expires+'.'+createHmac('sha256',secret).update('open-dashboard:'+expires).digest('base64url');
    const signIn=key=>request('/api/local-session',{method:'POST',headers:{origin},body:{key}});
    assert.equal((await signIn(launchKey(now-1))).status,401);
    assert.equal((await signIn(launchKey(now+3600))).status,401);
    const login=await signIn(launchKey(now+60));
    assert.equal(login.status,204);
    const browser={origin,cookie:login.headers.get('set-cookie').split(';')[0]};
    const snapshot=await (await request('/api/snapshot',{headers:browser})).json();
    assert.equal(snapshot.projects[0].name,'Demo');
    const id=randomUUID();
    const create={id,action:'create',title:'Private task',description:'Private requirement',project:'Demo'};
    assert.equal((await request('/api/tasks',{method:'POST',headers:{...browser,origin:'https://example.org'},body:create})).status,403);
    assert.equal((await request('/api/tasks',{method:'POST',headers:browser,body:create})).status,202);
    await close();
    await start();
    const [receipt]=await (await request('/api/tasks',{headers:runner})).json();
    assert.equal(receipt.id,id);
    const reviewId='run/1/sha';
    const record={issue:{id},task:{id,status:'Awaiting Approval',review:{id:reviewId}}};
    const persist={method:'POST',headers:runner,body:{id,version:0,record}};
    assert.equal((await request('/api/task-state',persist)).status,200);
    assert.equal((await request('/api/task-state',persist)).status,409);
    assert.equal((await request('/api/tasks',{method:'PATCH',headers:runner,body:{id,receiptHandle:id}})).status,204);
    await request('/api/tasks',{method:'POST',headers:browser,body:create});
    assert.deepEqual(await (await request('/api/tasks',{headers:runner})).json(),[]);
    const decision={id:randomUUID(),action:'approve',taskId:id,reviewId};
    const submit=body=>request('/api/tasks',{method:'POST',headers:browser,body});
    assert.equal((await submit({...decision,reviewId:'superseded'})).status,409);
    assert.equal((await submit(decision)).status,202);

    const capacityId='run/2/build/assessment';
    const waiting={id,status:'Ready for AI',capacityWait:{id:capacityId,canOverride:true}};
    const saveWaiting=task=>request('/api/task-state',{method:'POST',headers:runner,
      body:{id,version:task.capacityWait.canOverride ? 1 : 2,record:{issue:{id},task}}});
    assert.equal((await saveWaiting(waiting)).status,200);
    const runNow={id:randomUUID(),action:'run-now',taskId:id,capacityId};
    assert.equal((await submit({...runNow,capacityId:'old-assessment'})).status,409);
    assert.equal((await submit(runNow)).status,202);
    assert.equal((await saveWaiting({...waiting,capacityWait:{id:capacityId,canOverride:false}})).status,200);
    assert.equal((await submit({...runNow,id:randomUUID()})).status,409);

    const bytes=Buffer.from('fixture image bytes');
    const type='image/png';
    const path='factory-proof/'+createHash('sha256').update(type).update(Buffer.from([0])).update(bytes).digest('hex')+'.png';
    const proof='/api/task-media?path='+encodeURIComponent(path);
    const upload={method:'POST',headers:runner,body:{path,type,data:bytes.toString('base64')}};
    assert.equal((await request('/api/task-media',upload)).status,204);
    await close();
    await start();
    const queued=await (await request('/api/tasks',{headers:runner})).json();
    const override=queued.find(command=>command.id===runNow.id);
    assert.equal(override.action,'run-now');
    assert.equal(override.capacityId,capacityId);
    assert.equal((await request(proof)).status,401);
    const file=await request(proof,{headers:{...browser,range:'bytes=0-6'}});
    assert.equal(file.status,206);
    assert.equal(await file.text(),'fixture');
  } finally {
    await close();
    rmSync(directory,{recursive:true,force:true});
  }
});
