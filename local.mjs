import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const emptySnapshot={usage:[],prs:[],attention:[],synced:null};
const routes={
  '/':['index.html','text/html; charset=utf-8'],
  '/app.mjs':['app.mjs','text/javascript'],
  '/board.mjs':['board.mjs','text/javascript'],
  '/figures.mjs':['figures.mjs','text/javascript'],
  '/report.mjs':['report.mjs','text/javascript'],
  '/codex.svg':['codex.svg','image/svg+xml'],
  '/claude.svg':['claude.svg','image/svg+xml'],
  '/dashboard.css':['dashboard.css','text/css'],
  '/manifest.webmanifest':['manifest.webmanifest','application/manifest+json'],
  ...Object.fromEntries([180,192,512].map(size=>['/factory-'+size+'.png',['factory-'+size+'.png','image/png']]))
};
export async function createDashboard({directory, port, local = false, configPath = join(directory, 'config.json')}) {
  let api, store;
  if(local){
    const [{localApi},{localStore}]=await Promise.all([import('./lib/local-api.mjs'),import('./lib/local-store.mjs')]);
    store=localStore(directory);
    api=localApi({directory,configPath,port,store,emptySnapshot});
  }
  const server=http.createServer(async(req,res)=>{
    try{
      const host=req.headers.host;
      if(host!=='127.0.0.1:'+port && (local || host!=='localhost:'+port))return res.writeHead(403).end();
      res.setHeader('Content-Security-Policy',"frame-ancestors 'none'; base-uri 'none'; object-src 'none'");
      res.setHeader('X-Content-Type-Options','nosniff');
      res.setHeader('Referrer-Policy','no-referrer');
      const url=new URL(req.url,'http://127.0.0.1');
      const route=routes[url.pathname];
      if(route && req.method==='GET'){
        const [file,type]=route;
        const contents=await fs.readFile(new URL('./public/'+file,import.meta.url));
        res.setHeader('Content-Type',type);
        return res.end(contents);
      }
      if(api){
        res.status=code=>{res.statusCode=code;return res;};
        res.json=data=>{res.setHeader('Content-Type','application/json');return res.end(JSON.stringify(data));};
        return await api(req,res,url);
      }
      if(url.pathname!=='/api/snapshot'||req.method!=='GET')return res.writeHead(404).end();
      res.setHeader('Content-Type','application/json');
      const snapshot=await fs.readFile(join(directory,'snapshot.json'),'utf8').catch(error=>{
        if(error.code==='ENOENT')return JSON.stringify(emptySnapshot);
        throw error;
      });
      res.end(snapshot);
    }catch(error){
      console.error('Factory dashboard request failed',error.name);
      if(!res.headersSent)res.writeHead(500);
      res.end();
    }
  });
  if(store)server.once('close',store.close);
  return server;
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const home=process.env.FACTORY_HOME || join(os.homedir(),'.software-factory');
  const local=process.env.FACTORY_LOCAL==='1';
  const directory=local?join(home,'local'):home;
  const port=local?Number(process.env.FACTORY_LOCAL_PORT||4180):4179;
  const server=await createDashboard({directory,port,local,configPath:process.env.FACTORY_CONFIG_PATH});
  server.listen(port,'127.0.0.1');
}
