import {isRunner} from '../lib/runner-auth.mjs';
import {initializeTaskMedia} from '../lib/task-media.mjs';
import {initializeTaskState,taskState} from '../lib/task-state.mjs';

export default async function handler(req,res){
  res.setHeader('Cache-Control','private, no-store');
  if(!isRunner(req))return res.status(401).end();
  if(!process.env.FACTORY_DATABASE_URL)return res.status(503).end();
  try {
    if(req.method==='PUT'){
      await initializeTaskState();
      await initializeTaskMedia();
      return res.status(204).end();
    }
    const store=taskState();
    if(req.method==='GET'){
      if(typeof req.query?.id==='string'){
        const row=await store.read(req.query.id);
        return row?res.json(row):res.status(404).end();
      }
      return res.json(await store.list());
    }
    if(req.method!=='POST')return res.status(405).end();
    const {id,version,record}=req.body || {};
    if(typeof id!=='string'||!/^[a-zA-Z0-9_-]{1,100}$/.test(id)||
       !Number.isInteger(version)||version<0||record?.issue?.id!==id||record?.task?.id!==id){
      return res.status(400).end();
    }
    const saved=await store.save(id,version,record);
    if(!saved)return res.status(409).end();
    return res.json(saved);
  }catch(error){
    console.error('Factory task state unavailable',error.name);
    return res.status(503).end();
  }
}
