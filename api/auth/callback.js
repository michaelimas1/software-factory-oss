import {createRemoteJWKSet,jwtVerify} from 'jose';
import {callbackFor,dashboardOrigin,cookie,sign,verify} from '../../lib/auth.mjs';
const keys=createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
export default async function complete(req,res){
 res.setHeader('Cache-Control','no-store');
 const issuer=dashboardOrigin(req);
 if(!issuer)return res.status(400).send('Open the factory dashboard on its configured domain.');
 const callback=callbackFor(issuer);
 res.setHeader('Referrer-Policy','no-referrer');
 const flow=await verify(req,'flow');
 res.setHeader('Set-Cookie',cookie('flow','',0));
 if(!flow || flow.state!==req.query.state || typeof req.query.code!=='string')return res.status(400).send('Sign-in expired or canceled. Open the dashboard to try again.');
 try{
  const token=await fetch('https://oauth2.googleapis.com/token',{method:'POST',body:new URLSearchParams({code:req.query.code,client_id:process.env.AUTH_GOOGLE_ID,client_secret:process.env.AUTH_GOOGLE_SECRET,redirect_uri:callback,grant_type:'authorization_code',code_verifier:flow.verifier})});
  if(!token.ok)throw Error();
  const {id_token}=await token.json();
  const {payload}=await jwtVerify(id_token,keys,{issuer:['accounts.google.com','https://accounts.google.com'],audience:process.env.AUTH_GOOGLE_ID,algorithms:['RS256']});
  if(payload.nonce!==flow.nonce || payload.email_verified!==true || payload.email?.toLowerCase()!==process.env.FACTORY_OWNER_EMAIL.toLowerCase())return res.status(403).send('This Google account does not have dashboard access.');
  res.setHeader('Set-Cookie',[cookie('flow','',0),cookie('session',await sign({email:payload.email.toLowerCase()},'session','7d',issuer),604800)]);
  return res.redirect(303,flow.mcp?'/api/mcp-oauth/authorize?intent='+encodeURIComponent(flow.mcp):flow.task?'/?task='+encodeURIComponent(flow.task):'/');
 }catch{return res.status(401).send('Google sign-in failed. Open the dashboard to try again.');}
}
