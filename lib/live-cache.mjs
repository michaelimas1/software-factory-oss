import {createCipheriv,createDecipheriv,createHash,randomBytes} from 'node:crypto';
import {getCache} from '@vercel/functions';

const cache=()=>getCache({namespace:'stardust-software-factory-v1'});
const key=()=>createHash('sha256').update(process.env.FACTORY_SESSION_SECRET || process.env.INGEST_TOKEN).digest();

export async function markDashboardOpen(){
  await cache().set('presence',true,{ttl:150});
}

export async function markCommandsPending(){
  await cache().set('commands',true,{ttl:600});
}

export async function liveStatus(){
  const store=cache();
  const [viewing,commands]=await Promise.all([store.get('presence'),store.get('commands')]);
  return {viewing:viewing===true,commands:commands===true};
}

export async function readLiveSnapshot(){
  const sealed=await cache().get('snapshot');
  if(typeof sealed!=='string')return null;
  const data=Buffer.from(sealed,'base64');
  const decoder=createDecipheriv('aes-256-gcm',key(),data.subarray(0,12));
  decoder.setAuthTag(data.subarray(12,28));
  return JSON.parse(Buffer.concat([decoder.update(data.subarray(28)),decoder.final()]).toString('utf8'));
}

export async function writeLiveSnapshot(snapshot){
  const nonce=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',key(),nonce);
  const payload=Buffer.concat([cipher.update(JSON.stringify(snapshot)),cipher.final()]);
  const sealed=Buffer.concat([nonce,cipher.getAuthTag(),payload]).toString('base64');
  await cache().set('snapshot',sealed,{ttl:3600});
}
