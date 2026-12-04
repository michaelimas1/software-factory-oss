import {dashboardOrigin,verify} from '../../lib/auth.mjs';
import {authorizeIntent,createIntent,oauthEnabled,ownerEmail,readIntent} from '../../lib/mcp-oauth.mjs';

export default async function handler(req,res){
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('Content-Security-Policy',"default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
  const issuer=dashboardOrigin(req);
  if(!issuer||!oauthEnabled())return res.status(404).end();
  if(req.method!=='GET'&&req.method!=='POST')return res.status(405).end();
  if(req.method==='POST'&&req.headers.origin!==issuer)return res.status(403).end();

  try {
    const body=Buffer.isBuffer(req.body)?req.body.toString('utf8'):req.body;
    const form=typeof body==='string'?Object.fromEntries(new URLSearchParams(body)):body;
    const request=req.method==='POST'?form?.intent:req.query.intent ?? await createIntent(req.query,issuer);
    const intent=await readIntent(request,issuer);
    if(!intent)return res.status(400).send('Invalid or expired ChatGPT authorization request.');
    if((await verify(req,'session',issuer))?.email!==ownerEmail()){
      if(req.method==='POST')return res.status(401).send('Sign in to Factory and try connecting again.');
      return res.redirect(302,'/api/auth/login?mcp='+encodeURIComponent(request));
    }
    if(req.method==='POST'){
      return res.redirect(303,await authorizeIntent(intent,issuer,form.choice==='allow'));
    }
    res.setHeader('Content-Type','text/html; charset=utf-8');
    return res.send(`<!doctype html><html lang="en"><meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <title>Connect ChatGPT to Software Factory</title>
      <main><h1>Connect ChatGPT to Software Factory</h1>
      <p>Allow ChatGPT to create tickets and read ticket details and statuses.</p>
      <form method="post" action="/api/mcp-oauth/authorize">
      <input type="hidden" name="intent" value="${request}">
      <button name="choice" value="allow">Allow</button>
      <button name="choice" value="deny">Deny</button></form></main></html>`);
  } catch(error) {
    console.error('Factory MCP OAuth authorize failed',error.name);
    return res.status(503).send('Factory authorization is temporarily unavailable.');
  }
}
