import {createHash,timingSafeEqual} from 'node:crypto';

const digest=value=>createHash('sha256').update(value).digest();

export function hasBearerToken(req,token){
  return Boolean(token) && timingSafeEqual(digest(req.headers.authorization || ''),digest('Bearer '+token));
}

export function isRunner(req){
  return hasBearerToken(req,process.env.INGEST_TOKEN);
}
