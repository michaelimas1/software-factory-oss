import {verify} from '../lib/auth.mjs';
import {isRunner} from '../lib/runner-auth.mjs';
import {readMedia,saveMedia} from '../lib/task-media.mjs';
import {serveProof} from '../lib/proof-http.mjs';

export default async function handler(req,res){
  res.setHeader('Cache-Control','private, no-store');
  const uploading=req.method==='POST';
  if(uploading){
    if(!isRunner(req))return res.status(401).end();
  }else if(req.method==='GET'||req.method==='HEAD'){
    const owner=process.env.FACTORY_OWNER_EMAIL?.toLowerCase();
    if(!isRunner(req)&&(!owner||(await verify(req,'session'))?.email!==owner))return res.status(401).end();
  }else return res.status(405).end();
  return serveProof(req,res,{saveMedia,readMedia});
}
