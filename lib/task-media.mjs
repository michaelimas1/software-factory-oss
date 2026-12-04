import {neon} from '@neondatabase/serverless';

const database = () => neon(process.env.FACTORY_DATABASE_URL);
import {totalMediaBytes} from './proof-http.mjs';
export {maxFileBytes,mediaPath,mediaRange,mediaType} from './proof-http.mjs';

export async function initializeTaskMedia(sql = database()) {
  await sql`CREATE TABLE IF NOT EXISTS factory_media (
    path text PRIMARY KEY,
    content_type text NOT NULL,
    bytes bytea NOT NULL
  )`;
  // Serialize new files so concurrent uploads cannot both admit bytes beyond the quota.
  await sql`CREATE OR REPLACE FUNCTION factory_save_media(asset text, mime text, payload bytea, quota integer)
    RETURNS boolean LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM pg_advisory_xact_lock(40371, 1);
      IF EXISTS (SELECT 1 FROM factory_media WHERE path=asset) THEN RETURN true; END IF;
      IF (SELECT COALESCE(sum(octet_length(bytes)),0) FROM factory_media) + octet_length(payload) > quota
        THEN RETURN false;
      END IF;
      INSERT INTO factory_media(path,content_type,bytes) VALUES (asset,mime,payload);
      RETURN true;
    END;
    $$`;
}

export async function saveMedia(path, type, data, sql = database()) {
  const [row] = await sql`SELECT factory_save_media(${path}, ${type}, decode(${data}, 'base64'), ${totalMediaBytes}) AS saved`;
  return row.saved;
}

export async function readMedia(path, sql = database()) {
  const [row] = await sql`SELECT content_type, encode(bytes, 'base64') AS data FROM factory_media WHERE path=${path}`;
  return row && {type: row.content_type, data: Buffer.from(row.data, 'base64')};
}
