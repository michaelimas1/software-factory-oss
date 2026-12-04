import {dashboardOrigin} from '../../lib/auth.mjs';
import {oauthEnabled,resource,scope} from '../../lib/mcp-oauth.mjs';

export default function handler(req,res){
  const issuer=dashboardOrigin(req);
  if(!issuer||!oauthEnabled())return res.status(404).end();
  if(req.method!=='GET')return res.status(405).end();
  res.setHeader('Cache-Control','no-store');
  if(req.query.document==='resource'){
    return res.json({resource:resource(issuer),authorization_servers:[issuer],scopes_supported:[scope]});
  }
  return res.json({
    issuer,
    authorization_endpoint:issuer+'/api/mcp-oauth/authorize',
    token_endpoint:issuer+'/api/mcp-oauth/token',
    authorization_response_iss_parameter_supported:true,
    client_id_metadata_document_supported:true,
    token_endpoint_auth_methods_supported:['none'],
    code_challenge_methods_supported:['S256'],
    response_types_supported:['code'],
    grant_types_supported:['authorization_code','refresh_token'],
    scopes_supported:[scope]
  });
}
