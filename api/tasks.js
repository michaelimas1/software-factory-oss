import {isRunner} from '../lib/runner-auth.mjs';
import {postgresTasks,taskState} from '../lib/task-state.mjs';
import {acknowledgeCommand,enqueueCommand,receiveCommands} from '../lib/command-queue.mjs';
import {configuredProjects} from '../lib/projects.mjs';
import {acceptTask,uuid} from '../lib/task-intake.mjs';
import {dashboardOrigin,verify} from '../lib/auth.mjs';
import {markCommandsPending,readLiveSnapshot} from '../lib/live-cache.mjs';

const owner=()=>process.env.FACTORY_OWNER_EMAIL?.toLowerCase();

export default async function handler(req,res){
  res.setHeader('Cache-Control','private, no-store');
  if(req.method==='GET'||req.method==='PATCH'){
    if(!isRunner(req))return res.status(401).end();
    if(postgresTasks() && req.headers['x-factory-task-backend']!=='postgres')return res.status(409).end();
    if(req.method==='PATCH'){
      const id=req.body?.id;
      if(typeof id!=='string'||!uuid.test(id))return res.status(400).end();
      const receipt=req.body?.receiptHandle;
      if(typeof receipt!=='string'||!receipt||receipt.length>4096)return res.status(400).end();
      await acknowledgeCommand(receipt);
      return res.status(204).end();
    }
    return res.json(await receiveCommands());
  }

  if(req.method!=='POST')return res.status(405).end();
  const origin=dashboardOrigin(req);
  if(!origin||req.headers.origin!==origin)return res.status(403).end();
  if(!owner()||(await verify(req,'session'))?.email!==owner())return res.status(401).end();
  if(!req.headers['content-type']?.startsWith('application/json'))return res.status(415).end();
  if(process.env.FACTORY_TASK_INTAKE_PAUSED==='1'){
    return res.status(503).json({error:'Task actions are paused for maintenance. Please retry shortly.'});
  }
  const usePostgres=postgresTasks();
  const configured=usePostgres?configuredProjects():null;
  const snapshot=configured?null:await readLiveSnapshot();
  if(!snapshot && !usePostgres)return res.status(503).json({error:'Waiting for the runner to sync.'});
  return acceptTask(req,res,{
    actor:usePostgres?owner():null,
    projects:configured ?? snapshot?.projects ?? [],
    readTask:async id=>usePostgres?(await taskState().read(id))?.record.task:snapshot?.tasks?.find(task=>task.id===id),
    allowReplies:usePostgres,
    enqueue:enqueueCommand,
    signal:markCommandsPending
  });
}
