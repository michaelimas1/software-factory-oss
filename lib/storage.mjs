import {get,put} from '@vercel/blob';
import {createHash} from 'node:crypto';
export const mergePath=url=>'merges/'+createHash('sha256').update(url).digest('hex')+'.json';
export async function read(path){
  const blob=await get(path,{access:'private',useCache:false});
  return blob?await new Response(blob.stream).json():null;
}
export function write(path,data){
  return put(path,JSON.stringify(data),{access:'private',allowOverwrite:true,addRandomSuffix:false,contentType:'application/json'});
}
