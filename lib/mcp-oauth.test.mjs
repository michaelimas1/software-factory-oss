import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import test from 'node:test';
import authorize from '../api/mcp-oauth/authorize.js';
import metadata from '../api/mcp-oauth/metadata.js';
import token from '../api/mcp-oauth/token.js';
import login from '../api/auth/login.js';
import {sign,verify} from './auth.mjs';
import {chatgptClient,resource,scope,validAccessToken} from './mcp-oauth.mjs';

const issuer='https://factory.example';
const redirect='https://chatgpt.com/connector_platform_oauth_redirect';

function response(){
  return {
    headers:{},setHeader(key,value){this.headers[key]=value;},
    status(code){this.code=code;return this;},
    send(body){this.body=body;return this;},
    json(body){this.body=body;return this;},
    end(){return this;},
    redirect(code,location){this.code=code;this.location=location;return this;}
  };
}

test('ChatGPT OAuth restricts consent to the owner and exchanges grants once',async t=>{
  Object.assign(process.env,{
    FACTORY_ORIGINS:issuer,FACTORY_OWNER_EMAIL:'owner@example.test',
    FACTORY_SESSION_SECRET:randomBytes(32).toString('hex'),AUTH_GOOGLE_ID:'test',AUTH_GOOGLE_SECRET:'test',
    FACTORY_DATABASE_URL:'postgresql://test:test@ep-test.factory-test.example/factory'
  });
  const headers={host:new URL(issuer).host};
  const owner=await sign({email:process.env.FACTORY_OWNER_EMAIL},'session','5m',issuer);
  const cookie='__Host-factory_session='+owner;
  const verifier=randomBytes(32).toString('base64url');
  const query={
    client_id:chatgptClient,redirect_uri:redirect,response_type:'code',state:'client-state',
    code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url'),
    scope,resource:resource(issuer)
  };

  let grantTable=false;
  const consumed=new Set();
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    if(url===chatgptClient){
      return Response.json({client_id:chatgptClient,redirect_uris:[redirect],token_endpoint_auth_methods_supported:['none'],
        grant_types:['authorization_code','refresh_token'],response_types:['code']});
    }
    assert.equal(url,'https://api.factory-test.example/sql');
    const body=JSON.parse(options.body);
    const fields=[{name:'id',dataTypeID:2950}];
    if(body.queries){
      assert.match(body.queries[0].query,/pg_advisory_xact_lock/);
      assert.match(body.queries[1].query,/CREATE TABLE IF NOT EXISTS/);
      grantTable=true;
      return Response.json({results:body.queries.map(()=>({fields:[],rows:[]}))});
    }
    assert.match(body.query,/ON CONFLICT \(id\) DO NOTHING/);
    if(!grantTable)return Response.json({code:'42P01',message:'missing table'},{status:400});
    const [id]=body.params;
    if(consumed.has(id))return Response.json({fields,rows:[]});
    consumed.add(id);
    return Response.json({fields,rows:[[id]]});
  });

  const resourceDocument=metadata({method:'GET',headers,query:{document:'resource'}},response()).body;
  assert.deepEqual(resourceDocument,{resource:resource(issuer),authorization_servers:[issuer],scopes_supported:[scope]});
  const serverDocument=metadata({method:'GET',headers,query:{}},response()).body;
  assert.equal(serverDocument.issuer,issuer);
  assert.equal(serverDocument.authorization_response_iss_parameter_supported,true);
  assert.deepEqual(serverDocument.code_challenge_methods_supported,['S256']);

  const rejected=await authorize({method:'GET',headers,query:{...query,redirect_uri:'https://example.org'}},response());
  assert.equal(rejected.code,400);
  const start=await authorize({method:'GET',headers,query},response());
  const intent=new URL(start.location,issuer).searchParams.get('mcp');
  assert.ok(intent);
  const loginResult=await login({method:'GET',headers,query:{mcp:intent}},response());
  assert.equal(new URL(loginResult.location).host,'accounts.google.com');
  const flowCookie=loginResult.headers['Set-Cookie'].split(';')[0];
  const flow=await verify({headers:{...headers,cookie:flowCookie}},'flow',issuer);
  assert.equal(flow.mcp,intent);

  const consent=await authorize({method:'GET',headers:{...headers,cookie},query:{intent}},response());
  assert.match(consent.body,/Connect ChatGPT to Software Factory/);
  const posted={method:'POST',headers:{...headers,origin:issuer,cookie},body:{intent,choice:'allow'}};
  assert.equal((await authorize({...posted,headers:{...headers,origin:issuer}},response())).code,401);
  assert.equal((await authorize({...posted,headers:{...headers,cookie}},response())).code,403);
  const denied=await authorize({...posted,body:{intent,choice:'deny'}},response());
  assert.equal(new URL(denied.location).searchParams.get('error'),'access_denied');
  assert.equal(new URL(denied.location).searchParams.get('iss'),issuer);
  const accepted=await authorize(posted,response());
  const callback=new URL(accepted.location);
  assert.equal(callback.origin+callback.pathname,redirect);
  assert.equal(callback.searchParams.get('iss'),issuer);
  assert.equal(callback.searchParams.get('state'),query.state);
  const code=callback.searchParams.get('code');
  const exchange=body=>token({method:'POST',headers:{...headers,'content-type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams(body).toString()},response());
  const form={grant_type:'authorization_code',client_id:chatgptClient,redirect_uri:redirect,code,code_verifier:verifier,resource:resource(issuer)};
  assert.equal((await exchange({...form,code_verifier:randomBytes(32).toString('base64url')})).body.error,'invalid_grant');
  assert.equal((await exchange({...form,resource:'https://wrong.example'})).body.error,'invalid_target');
  const result=await exchange(form);
  assert.equal(result.code,200);
  assert.equal(await validAccessToken(result.body.access_token,issuer),true);
  assert.equal(await validAccessToken(result.body.access_token,'https://other.example'),false);
  assert.equal(await validAccessToken(result.body.refresh_token,issuer),false);
  assert.equal((await exchange(form)).body.error,'invalid_grant');

  const refresh={grant_type:'refresh_token',client_id:chatgptClient,refresh_token:result.body.refresh_token};
  const responses=await Promise.all([exchange(refresh),exchange(refresh)]);
  assert.deepEqual(responses.map(entry=>entry.code).sort(),[200,400]);
});
