import {randomUUID} from 'node:crypto';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {markCommandsPending,markDashboardOpen,readLiveSnapshot} from './live-cache.mjs';
import {createTaskFields,descriptionLimit,enqueueErrorMessage,intakePausedMessage,submitTaskCommand,uuid,taskIntakePaused,titleLimit} from './task-intake.mjs';
import {enqueueCommand} from './command-queue.mjs';
import {configuredProjects} from './projects.mjs';
import {scope} from './mcp-oauth.mjs';
import {postgresTasks,taskState} from './task-state.mjs';
import {findTaskByReference} from '../public/board.mjs';

const result=data=>({structuredContent:data,content:[{type:'text',text:JSON.stringify(data)}]});
const failure=message=>({isError:true,content:[{type:'text',text:message}]});
const oauthMeta={securitySchemes:[{type:'oauth2',scopes:[scope]}]};
const readOnly={readOnlyHint:true,openWorldHint:false};
const term=value=>value?.trim().toLowerCase();
const unavailable='Factory ticket status is temporarily unavailable.';
const projectsUnavailable='The Factory project registry is unavailable.';
const projects=async()=>configuredProjects() ?? (await readLiveSnapshot())?.projects;

async function readTickets(){
  if(postgresTasks())return {tasks:await taskState().dashboard()};

  // A Linear-mode runner only publishes its snapshot when a client is reading it.
  try { await markDashboardOpen(); }
  catch(error) { console.error('Factory MCP could not request a fresh snapshot',error.name); }
  const snapshot=await readLiveSnapshot();
  if(!Array.isArray(snapshot?.tasks))return null;
  return {tasks:snapshot.tasks,syncedAt:snapshot.synced ?? null};
}

function ticketSummary(task){
  const {id,identifier,title,project,status,updatedAt,url,pr,waitingForCapacity}=task;
  return {id,identifier:task.shortIdentifier || identifier,title,project,status,updatedAt,url:url||undefined,pr,waitingForCapacity};
}

function ticketDetails(task){
  const {conversation,review,release}=task;
  const latestUpdate=conversation?.findLast(entry=>entry.id!==task.id);
  return {
    ...ticketSummary(task),
    latestUpdate:latestUpdate && {
      author:latestUpdate.author,createdAt:latestUpdate.createdAt,body:latestUpdate.body?.slice(0,4000)
    },
    review:review && {sha:review.sha,summary:review.summary?.slice(0,4000)},
    release
  };
}

async function withTickets(callback){
  try {
    const state=await readTickets();
    if(!state)return failure('Waiting for the runner to publish ticket status. Retry after the next runner sync.');
    const {tasks,...metadata}=state;
    return result({...callback(tasks),...metadata});
  } catch(error) {
    console.error('Factory MCP ticket lookup failed',error.name);
    return failure(unavailable);
  }
}

export function factoryMcp(){
  const server=new McpServer({name:'software-factory',version:'1.0.0'});
  server.registerTool('list_projects',{
    description:'List the configured projects that accept new Software Factory tickets.',
    inputSchema:{},annotations:readOnly,_meta:oauthMeta
  },async()=>{
    const configured=await projects();
    return configured ? result({projects:configured}) : failure(projectsUnavailable);
  });

  server.registerTool('create_ticket',{
    description:'Queue a new Factory ticket for the runner. Use the returned request ID to look up the ticket after pickup.',
    inputSchema:{
      project:z.string().trim().min(1).max(120).describe('Exact project name from list_projects'),
      title:z.string().trim().min(1).max(titleLimit),
      description:z.string().trim().min(1).max(descriptionLimit).describe('Requested outcome and requirements'),
      requestId:z.string().regex(uuid).optional().describe('Optional lowercase UUID v4. Use the same ID and inputs when retrying a submission.')
    },
    annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false},_meta:oauthMeta
  },async({requestId:givenId,...input})=>{
    if(taskIntakePaused())return failure(intakePausedMessage);
    const configured=await projects();
    if(!configured)return failure(projectsUnavailable);
    const fields=createTaskFields(input,configured);
    if(!fields)return failure('Use a project name returned by list_projects.');
    const requestId=givenId ?? randomUUID();
    const command={id:requestId,action:'create',createdAt:new Date().toISOString(),...fields};
    if(postgresTasks())command.actor='Factory MCP';
    try {
      await submitTaskCommand(command,enqueueCommand,markCommandsPending);
    } catch(error) {
      console.error('Factory MCP command enqueue failed',error.name);
      return failure(`${enqueueErrorMessage} Retry the same inputs with requestId ${requestId}.`);
    }
    return result({requestId,queued:true,project:fields.project});
  });

  server.registerTool('list_tickets',{
    description:'List Factory tickets by most recently updated, with optional project and status filters.',
    inputSchema:{
      project:z.string().trim().min(1).max(120).optional(),
      status:z.string().trim().min(1).max(120).optional().describe('Status label, such as In Progress, Needs Input, Awaiting Approval, or Blocked'),
      limit:z.number().int().min(1).max(50).default(20),
      offset:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0)
    },annotations:readOnly,_meta:oauthMeta
  },async({project,status,limit,offset})=>withTickets(tasks=>{
    const matches=tasks.filter(task=>(!project||term(task.project)===term(project))&&(!status||term(task.status)===term(status)))
      .sort((a,b)=>(Date.parse(b.updatedAt)||0)-(Date.parse(a.updatedAt)||0)||a.id.localeCompare(b.id));
    const end=offset+limit;
    return {tickets:matches.slice(offset,end).map(ticketSummary),total:matches.length,nextOffset:end<matches.length?end:null};
  }));

  server.registerTool('get_ticket',{
    description:'Get a ticket by its Factory or Linear identifier, internal ID, or create_ticket request ID.',
    inputSchema:{id:z.string().trim().min(1).max(120)},annotations:readOnly,_meta:oauthMeta
  },async({id})=>withTickets(tasks=>{
    const ticket=findTaskByReference(tasks,id.trim());
    if(ticket)return {found:true,ticket:ticketDetails(ticket)};
    return {found:false,id,message:'No matching ticket is visible. If it was just queued, retry after the runner picks it up.'};
  }));
  return server;
}
