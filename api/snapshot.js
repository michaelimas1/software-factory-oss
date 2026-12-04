import {configuredProjects} from '../lib/projects.mjs';
import {postgresTasks,taskState} from '../lib/task-state.mjs';
import {googleEnabled,verify} from '../lib/auth.mjs';
import {liveStatus,markDashboardOpen,readLiveSnapshot,writeLiveSnapshot} from '../lib/live-cache.mjs';
import {timingSafeEqual,createHash} from 'node:crypto';
const hash=s=>createHash('sha256').update(s).digest();
const same=(a,b)=>Boolean(b)&&timingSafeEqual(hash(a||''),hash(b));

export default async function handler(req,res){
  res.setHeader('Cache-Control','private, no-store');
  const writing=req.method==='POST';
  const presence=req.method==='GET' && req.query?.presence==='1';
  if(!writing && req.method!=='GET') return res.status(405).end();
  const auth=req.headers.authorization||'';
  const allowed=writing||presence?same(auth,'Bearer '+(process.env.INGEST_TOKEN||''))&&process.env.INGEST_TOKEN:
    googleEnabled()?(await verify(req,'session'))?.email===process.env.FACTORY_OWNER_EMAIL.toLowerCase():
    same(Buffer.from(auth.replace(/^Basic /,''),'base64').toString(), (process.env.DASHBOARD_USER||'admin')+':'+process.env.DASHBOARD_PASSWORD)&&process.env.DASHBOARD_PASSWORD;
  if(!allowed){
    if(!writing && !presence && googleEnabled())return res.status(401).json({login:'/api/auth/login'});
    if(!writing && !presence)res.setHeader('WWW-Authenticate','Basic realm="Factory"');
    return res.status(401).end();
  }
  try {
    if(presence)return res.json({...await liveStatus(),taskBackend:postgresTasks()?'postgres':'linear'});
    if(writing){
      const snapshot=req.body;
      if(!snapshot||!Array.isArray(snapshot.usage)||!Array.isArray(snapshot.prs)||
         !Array.isArray(snapshot.attention)||!Number.isFinite(Date.parse(snapshot.synced)))return res.status(400).end();
      await writeLiveSnapshot(snapshot);
      return res.status(204).end();
    }
    await markDashboardOpen();
    const snapshot=await readLiveSnapshot();
    if(postgresTasks()){
      const tasks=await taskState().dashboard();
      const projects=configuredProjects() ?? snapshot?.projects ?? [];
      return res.json({...{usage:[],prs:[],attention:[],synced:null},...snapshot,projects,tasks});
    }
    if(!snapshot)return res.status(202).json({waiting:true});
    return res.json(snapshot);
  } catch(error){
    console.error('Factory live snapshot unavailable',error.name);
    return res.status(503).json({error:'The dashboard cannot read live data right now.'});
  }
}
