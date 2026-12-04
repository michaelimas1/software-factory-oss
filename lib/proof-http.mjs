import {createHash} from 'node:crypto';

export const maxFileBytes = 3 * 1024 * 1024;
export const totalMediaBytes = 64 * 1024 * 1024;
export const mediaPath = /^factory-proof\/[a-f0-9]{64}\.[a-z0-9]{1,8}$/;
export const mediaType = /^(image\/(png|jpeg|webp|gif|avif)|video\/(mp4|webm|quicktime)|audio\/(mpeg|mp4|wav|webm|ogg)|application\/octet-stream)$/;

export function mediaRange(header, length) {
  if (!header) return {start: 0, end: length - 1, partial: false};
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, length - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(length - 1, Number(match[2])) : length - 1;
  return start < length && start <= end ? {start, end, partial: true} : null;
}

export async function serveProof(req,res,{saveMedia,readMedia}){
  res.setHeader('Cache-Control','private, no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  const uploading=req.method==='POST';
  const pathname=uploading?req.body?.path:req.query?.path;
  if(typeof pathname!=='string'||!mediaPath.test(pathname))return res.status(400).end();
  try {
    if(uploading){
      const {type,data}=req.body;
      if(typeof type!=='string'||!mediaType.test(type)||typeof data!=='string'||data.length>Math.ceil(maxFileBytes/3)*4||
         !/^[A-Za-z0-9+/]+={0,2}$/.test(data)){
        return res.status(400).end();
      }
      const bytes=Buffer.from(data,'base64');
      if(!bytes.length||bytes.length>maxFileBytes||bytes.toString('base64')!==data)return res.status(400).end();
      const digest=createHash('sha256').update(type).update(Buffer.from([0])).update(bytes).digest('hex');
      if(pathname.slice(14,78)!==digest)return res.status(400).end();
      if(!await saveMedia(pathname,type,data))return res.status(507).end();
      return res.status(204).end();
    }
    const media=await readMedia(pathname);
    if(!media)return res.status(404).end();
    const length=media.data.length;
    const range=mediaRange(req.headers.range,length);
    res.setHeader('Accept-Ranges','bytes');
    if(!range){
      res.setHeader('Content-Range',`bytes */${length}`);
      return res.status(416).end();
    }
    res.setHeader('Content-Type',media.type);
    if(media.type==='application/octet-stream')res.setHeader('Content-Disposition','attachment');
    res.setHeader('Content-Length',range.end-range.start+1);
    if(range.partial)res.setHeader('Content-Range',`bytes ${range.start}-${range.end}/${length}`);
    res.status(range.partial?206:200);
    return req.method==='HEAD'?res.end():res.end(media.data.subarray(range.start,range.end+1));
  }catch(error){
    console.error('Factory proof storage unavailable',error.name);
    return res.status(503).end();
  }
}
