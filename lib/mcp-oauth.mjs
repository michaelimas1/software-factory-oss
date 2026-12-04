import {createHash,randomUUID} from 'node:crypto';
import {jwtVerify} from 'jose';
import {neon} from '@neondatabase/serverless';
import {googleEnabled,sign} from './auth.mjs';

export const scope='factory:tickets';
export const chatgptClient='https://chatgpt.com/oauth/client.json';
const chatgptRedirect='https://chatgpt.com/connector_platform_oauth_redirect';
export const resource=issuer=>issuer+'/api/mcp';
export const resourceMetadata=issuer=>issuer+'/.well-known/oauth-protected-resource/api/mcp';
export const oauthEnabled=()=>Boolean(googleEnabled() && process.env.FACTORY_DATABASE_URL);
export const ownerEmail=()=>process.env.FACTORY_OWNER_EMAIL?.toLowerCase();
const verifierPattern=/^[A-Za-z0-9._~-]{43,128}$/;
const digest=value=>createHash('sha256').update(value).digest('base64url');

async function tokenPayload(token,issuer,audience){
  if(typeof token!=='string'||token.length>8192)return null;
  try {
    const key=new TextEncoder().encode(process.env.FACTORY_SESSION_SECRET);
    return (await jwtVerify(token,key,{issuer,audience,algorithms:['HS256']})).payload;
  } catch { return null; }
}

export async function validAccessToken(token,issuer){
  if(!issuer||!oauthEnabled())return false;
  const grant=await tokenPayload(token,issuer,resource(issuer));
  return grant?.scope===scope && grant.email===ownerEmail();
}

export async function readIntent(intent,issuer){
  return tokenPayload(intent,issuer,'mcp-intent');
}

async function validChatgptClient(){
  const response=await fetch(chatgptClient,{redirect:'error',signal:AbortSignal.timeout(5000)});
  if(!response.ok)return false;
  const metadata=await response.json();
  const methods=metadata.token_endpoint_auth_methods_supported ?? [metadata.token_endpoint_auth_method];
  return metadata.client_id===chatgptClient && metadata.redirect_uris?.includes(chatgptRedirect) &&
    methods?.includes('none') && metadata.grant_types?.includes('authorization_code') &&
    metadata.grant_types?.includes('refresh_token') && metadata.response_types?.includes('code');
}

export async function createIntent(query,issuer){
  const {client_id,redirect_uri,response_type,code_challenge_method,code_challenge,state}=query;
  if(client_id!==chatgptClient||redirect_uri!==chatgptRedirect||response_type!=='code'||
     code_challenge_method!=='S256'||typeof code_challenge!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(code_challenge)||
     typeof state!=='string'||!state||state.length>512||
     (query.scope!==undefined&&query.scope!==scope)||(query.resource!==undefined&&query.resource!==resource(issuer))){
    return null;
  }
  if(!await validChatgptClient())return null;
  return sign({challenge:code_challenge,state},'mcp-intent','10m',issuer);
}

export async function authorizeIntent(intent,issuer,approve){
  const callback=new URL(chatgptRedirect);
  callback.searchParams.set('iss',issuer);
  callback.searchParams.set('state',intent.state);
  if(!approve){
    callback.searchParams.set('error','access_denied');
  } else {
    const code=await sign({challenge:intent.challenge,email:ownerEmail(),jti:randomUUID()},'mcp-code','90s',issuer);
    callback.searchParams.set('code',code);
  }
  return callback.toString();
}

async function consumeGrant(grant){
  const sql=neon(process.env.FACTORY_DATABASE_URL);
  const insert=async()=>{
    const rows=await sql`WITH expired AS (
      DELETE FROM factory_mcp_used_grants WHERE expires_at <= now()
    )
    INSERT INTO factory_mcp_used_grants (id, expires_at) VALUES (${grant.jti},to_timestamp(${grant.exp}))
    ON CONFLICT (id) DO NOTHING RETURNING id`;
    return rows.length===1;
  };
  try { return await insert(); }
  catch(error) { if(error.code!=='42P01')throw error; }
  // Serialize the initial table creation across concurrent serverless invocations.
  await sql.transaction([
    sql`SELECT pg_advisory_xact_lock(693121571)`,
    sql`CREATE TABLE IF NOT EXISTS factory_mcp_used_grants (
      id uuid PRIMARY KEY, expires_at timestamptz NOT NULL
    )`
  ]);
  return insert();
}

export async function exchangeGrant(form,issuer){
  const {grant_type,client_id,redirect_uri,code,code_verifier,refresh_token}=form;
  if(client_id!==chatgptClient)return {error:'invalid_client'};
  if(form.resource!==undefined&&form.resource!==resource(issuer))return {error:'invalid_target'};
  if(form.scope!==undefined&&form.scope!==scope)return {error:'invalid_scope'};
  let grant;
  if(grant_type==='authorization_code'){
    if(redirect_uri!==chatgptRedirect||typeof code_verifier!=='string'||!verifierPattern.test(code_verifier)){
      return {error:'invalid_grant'};
    }
    grant=await tokenPayload(code,issuer,'mcp-code');
    if(grant?.challenge!==digest(code_verifier))return {error:'invalid_grant'};
  } else if(grant_type==='refresh_token'){
    grant=await tokenPayload(refresh_token,issuer,'mcp-refresh');
  } else {
    return {error:'unsupported_grant_type'};
  }
  if(!grant?.jti||grant.email!==ownerEmail())return {error:'invalid_grant'};
  const [access,refresh]=await Promise.all([
    sign({email:grant.email,scope},resource(issuer),'1h',issuer),
    sign({email:grant.email,jti:randomUUID()},'mcp-refresh','30d',issuer)
  ]);
  if(!await consumeGrant(grant))return {error:'invalid_grant'};
  return {access_token:access,refresh_token:refresh,expires_in:3600,token_type:'Bearer',scope};
}
