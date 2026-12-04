import {write,mergePath} from '../lib/storage.mjs';
import {hasBearerToken} from '../lib/runner-auth.mjs';

export default async function handler(req,res){
  if(req.method!=='POST')return res.status(405).end();
  const token=process.env.FACTORY_MERGE_REPORT_TOKEN;
  if(token===process.env.INGEST_TOKEN || !hasBearerToken(req,token))return res.status(401).end();
  const {url,merged}=req.body||{};
  if(typeof url!=='string'||!/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(url)||!Number.isFinite(Date.parse(merged)))return res.status(400).end();
  await write(mergePath(url),{merged});
  res.status(204).end();
}
