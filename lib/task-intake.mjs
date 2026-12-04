export const titleLimit=120;
export const descriptionLimit=12000;
export const intakePausedMessage='Task actions are paused for maintenance. Please retry shortly.';
export const enqueueErrorMessage='Task storage is temporarily unavailable. Your action was not confirmed.';
export const taskIntakePaused=()=>process.env.FACTORY_TASK_INTAKE_PAUSED==='1';
export const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const text=(value,max)=>typeof value==='string' ? value.trim().slice(0,max) : '';

export function createTaskFields({project,title,description},projects){
  title=text(title,titleLimit);
  description=text(description,descriptionLimit);
  if(!title||!description||!projects.some(item=>item.name===project))return null;
  return {project,title,description};
}

export async function submitTaskCommand(command,enqueue,signal){
  await enqueue(command);
  // The runner also polls periodically, so a failed wake-up cannot undo acceptance.
  try { await signal?.(); }
  catch(error) { console.error('Factory command wake-up failed',error.name); }
}

export async function acceptTask(req,res,{actor,projects,readTask,allowReplies,enqueue,signal}){
  const {id,action,taskId,reviewId,capacityId}=req.body||{};
  if(typeof id!=='string'||!uuid.test(id))return res.status(400).end();
  const command={id,action,createdAt:new Date().toISOString()};
  if(actor)command.actor=actor;
  if(action==='create'){
    const fields=createTaskFields(req.body,projects);
    if(!fields){
      return res.status(400).json({error:'A project, title, and requirement are required.'});
    }
    const attachments=req.body.attachments ?? [];
    if(!Array.isArray(attachments)||attachments.length>3)return res.status(400).json({error:'Up to 3 media attachments allowed.'});
    let total=0;
    for(const file of attachments){
      if(!file || typeof file.name!=='string'||!file.name||file.name.length>255||
         typeof file.type!=='string'||! /^(image|video|audio)\/[a-zA-Z0-9.+-]+$/.test(file.type)||
         typeof file.data!=='string'||! /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(file.data))return res.status(400).json({error:'Invalid media attachment.'});
      total+=Buffer.from(file.data,'base64').length;
    }
    if(total>150000)return res.status(400).json({error:'Media attachments must total 150 KB or less.'});
    Object.assign(command,fields,{attachments});
  } else if(['approve','comment','cancel','run-now'].includes(action)){
    const runNow=action==='run-now';
    if(typeof taskId!=='string'||typeof (runNow?capacityId:reviewId)!=='string')return res.status(400).end();
    let task;
    try {
      task=await readTask(taskId);
    } catch(error) {
      console.error('Factory task lookup unavailable',error.name);
      return res.status(503).json({error:'Task storage is temporarily unavailable.'});
    }
    if(runNow){
      const wait=task?.capacityWait;
      if(!['Ready for AI','In Progress'].includes(task?.status) || wait?.id!==capacityId || !wait.canOverride){
        return res.status(409).json({error:'Available capacity changed. Refresh and try again.'});
      }
      Object.assign(command,{taskId,capacityId});
    } else {
      const review=task?.status==='Awaiting Approval' && task.review?.id===reviewId;
      const reply=allowReplies && action==='comment' && ['Needs Input','Blocked'].includes(task?.status) && task.replyId===reviewId;
      if(!review && !reply){
        return res.status(409).json({error:'The review changed. Refresh and try again.'});
      }
      const note=text(req.body.note,4000);
      if(action==='comment'&&!note)return res.status(400).json({error:'Write a comment first.'});
      Object.assign(command,{taskId,reviewId,note});
    }
  } else return res.status(400).end();
  try {
    await submitTaskCommand(command,enqueue,signal);
  } catch(error) {
    console.error('Factory command enqueue failed',error.message);
    return res.status(503).json({error:enqueueErrorMessage});
  }
  return res.status(202).json({id,queued:true});
}
