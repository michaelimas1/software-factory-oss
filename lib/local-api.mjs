import {createHmac, timingSafeEqual} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {configuredProjects} from './projects.mjs';
import {serveProof} from './proof-http.mjs';
import {acceptTask,uuid} from './task-intake.mjs';

const jsonType='application/json';
const matches=(actual,expected)=>typeof actual==='string' && actual.length===expected.length &&
  Buffer.byteLength(actual)===Buffer.byteLength(expected) && timingSafeEqual(Buffer.from(actual),Buffer.from(expected));

export function localApi({directory, configPath, port, store, emptySnapshot}) {
  const origin='http://127.0.0.1:'+port;
  const secret=readFileSync(join(directory,'local-token'),'utf8').trim();
  if(!/^[A-Za-z0-9_-]{40,}$/.test(secret))throw new Error('Invalid local token. Run the installer again.');
  const session=createHmac('sha256',secret).update('local-dashboard').digest('base64url');
  const projects=configuredProjects(JSON.stringify(JSON.parse(readFileSync(configPath,'utf8')).projects));
  return async function(req,res,url){
    res.setHeader('Cache-Control','private, no-store');
    const runner=matches(req.headers.authorization,'Bearer '+secret);
    const cookie=(req.headers.cookie||'').split(/;\s*/).find(token=>token.startsWith('factory_local='));
    const browser=matches(cookie?.slice('factory_local='.length),session);
    const write=req.method!=='GET' && req.method!=='HEAD';
    if(write && !runner && req.headers.origin!==origin)return res.status(403).end();
    if(write && req.headers['content-type']?.split(';')[0]!==jsonType)return res.status(415).end();
    if(write){
      const limit=['/api/task-media','/api/task-state'].includes(url.pathname)?4*1024*1024+1024:512*1024;
      const chunks=[];
      let length=0;
      for await(const chunk of req){
        length+=chunk.length;
        if(length<=limit)chunks.push(chunk);
      }
      if(length>limit)return res.status(413).end();
      try{req.body=JSON.parse(Buffer.concat(chunks));}
      catch{return res.status(400).end();}
    }
    req.query=Object.fromEntries(url.searchParams);

    if(url.pathname==='/api/local-session' && req.method==='POST'){
      const key=typeof req.body?.key==='string' && /^(\d{10})\.([A-Za-z0-9_-]{43})$/.exec(req.body.key);
      const now=Math.floor(Date.now()/1000);
      if(!key || Number(key[1])<=now || Number(key[1])>now+300)return res.status(401).end();
      const signature=createHmac('sha256',secret).update('open-dashboard:'+key[1]).digest('base64url');
      if(!matches(key[2],signature))return res.status(401).end();
      res.setHeader('Set-Cookie','factory_local='+session+'; Path=/api; HttpOnly; SameSite=Strict; Max-Age=2592000');
      return res.status(204).end();
    }

    if(url.pathname==='/api/snapshot' && req.method==='GET'){
      if(req.query.presence==='1'){
        return runner?res.json({taskBackend:'local',commands:true}):res.status(401).end();
      }
      if(!browser)return res.status(401).json({localLogin:true});
      let snapshot=emptySnapshot;
      try{snapshot=JSON.parse(readFileSync(join(directory,'snapshot.json'),'utf8'));}
      catch(error){if(error.code!=='ENOENT')throw error;}
      return res.json({...snapshot,projects,tasks:store.list().map(row=>row.record.task)});
    }

    if(url.pathname==='/api/tasks'){
      if(req.method==='GET' || req.method==='PATCH'){
        if(!runner)return res.status(401).end();
        if(req.method==='GET')return res.json(store.receive());
        if(!uuid.test(req.body?.id||'') || req.body.receiptHandle!==req.body.id)return res.status(400).end();
        store.acknowledge(req.body.id);
        return res.status(204).end();
      }
      if(req.method!=='POST')return res.status(405).end();
      if(!browser)return res.status(401).end();
      return acceptTask(req,res,{actor:'Local operator',projects,readTask:id=>store.read(id)?.record.task,
        allowReplies:true,enqueue:store.enqueue});
    }

    if(url.pathname==='/api/task-state'){
      if(!runner)return res.status(401).end();
      if(req.method==='GET'){
        if(!req.query.id)return res.json(store.list());
        const row=store.read(req.query.id);
        return row?res.json(row):res.status(404).end();
      }
      if(req.method!=='POST')return res.status(405).end();
      const {id,version,record}=req.body||{};
      if(!uuid.test(id||'') || !Number.isInteger(version) || version<0 ||
         record?.issue?.id!==id || record?.task?.id!==id)return res.status(400).end();
      const saved=store.save(id,version,record);
      return saved?res.json(saved):res.status(409).end();
    }

    if(url.pathname==='/api/task-media'){
      if(!['GET','HEAD','POST'].includes(req.method))return res.status(405).end();
      if(req.method==='POST'?!runner:!runner&&!browser)return res.status(401).end();
      return serveProof(req,res,store);
    }
    return res.status(404).end();
  };
}
