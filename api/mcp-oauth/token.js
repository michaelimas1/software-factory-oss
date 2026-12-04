import {dashboardOrigin} from '../../lib/auth.mjs';
import {exchangeGrant,oauthEnabled} from '../../lib/mcp-oauth.mjs';

export default async function handler(req,res){
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Pragma','no-cache');
  const issuer=dashboardOrigin(req);
  if(!issuer||!oauthEnabled())return res.status(404).end();
  if(req.method!=='POST')return res.status(405).end();
  if(!/^application\/x-www-form-urlencoded(?:[;\s]|$)/i.test(req.headers['content-type']||'')){
    return res.status(400).json({error:'invalid_request'});
  }
  try {
    const body=Buffer.isBuffer(req.body)?req.body.toString('utf8'):req.body;
    const form=typeof body==='string'?Object.fromEntries(new URLSearchParams(body)):body;
    if(!form||typeof form!=='object')return res.status(400).json({error:'invalid_request'});
    const result=await exchangeGrant(form,issuer);
    return res.status(result.error?400:200).json(result);
  } catch(error) {
    console.error('Factory MCP OAuth exchange failed',error.name);
    return res.status(503).json({error:'temporarily_unavailable'});
  }
}
