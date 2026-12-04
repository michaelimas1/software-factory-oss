import {createHash,timingSafeEqual} from 'node:crypto';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {dashboardOrigin} from '../lib/auth.mjs';
import {oauthEnabled,resourceMetadata,scope,validAccessToken} from '../lib/mcp-oauth.mjs';
import {factoryMcp} from '../lib/factory-mcp.mjs';

const digest=value=>createHash('sha256').update(value).digest();

export default async function handler(req,res){
  res.setHeader('Cache-Control','private, no-store');
  const issuer=dashboardOrigin(req);
  if(req.headers.origin && req.headers.origin!==issuer && req.headers.origin!=='https://chatgpt.com'){
    res.writeHead(403).end();
    return;
  }

  const token=process.env.FACTORY_MCP_TOKEN;
  const authorization=req.headers.authorization || '';
  const staticAccess=token&&timingSafeEqual(digest(authorization),digest('Bearer '+token));
  const oauthAccess=!staticAccess && authorization.startsWith('Bearer ') && await validAccessToken(authorization.slice(7),issuer);
  if(!staticAccess&&!oauthAccess){
    const challenge=issuer&&oauthEnabled()
      ? `Bearer resource_metadata="${resourceMetadata(issuer)}", scope="${scope}"`
      : 'Bearer realm="Software Factory MCP"';
    res.writeHead(401,{'WWW-Authenticate':challenge}).end();
    return;
  }
  if(req.method!=='POST'){
    res.writeHead(405,{Allow:'POST'}).end();
    return;
  }

  const server=factoryMcp();
  const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
  try {
    await server.connect(transport);
    await transport.handleRequest(req,res,req.body);
  } finally {
    await server.close();
  }
}
