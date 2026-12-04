import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {totalMediaBytes} from './proof-http.mjs';

export function localStore(directory) {
  const database = new DatabaseSync(join(directory, 'factory.sqlite'));
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY, version INTEGER NOT NULL, record TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS commands (
      sequence INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, body TEXT, acknowledged INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS media (
      path TEXT PRIMARY KEY, type TEXT NOT NULL, bytes BLOB NOT NULL
    );
  `);
  const list = database.prepare('SELECT version, record FROM tasks ORDER BY rowid');
  const read = database.prepare('SELECT version, record FROM tasks WHERE id=?');
  const create = database.prepare('INSERT INTO tasks VALUES (?, 1, ?) ON CONFLICT(id) DO NOTHING RETURNING version');
  const update = database.prepare('UPDATE tasks SET version=version+1, record=? WHERE id=? AND version=? RETURNING version');
  const pending = database.prepare('SELECT id, body FROM commands WHERE acknowledged=0 ORDER BY sequence LIMIT 10');
  const enqueue = database.prepare('INSERT INTO commands (id, body) VALUES (?, ?) ON CONFLICT(id) DO NOTHING');
  const acknowledge = database.prepare('UPDATE commands SET body=NULL, acknowledged=1 WHERE id=?');
  const media = database.prepare('SELECT type, bytes FROM media WHERE path=?');
  const saveMedia = database.prepare(`
    INSERT INTO media SELECT ?, ?, ?
    WHERE (SELECT COALESCE(sum(length(bytes)), 0) FROM media) + ? <= ?
    ON CONFLICT(path) DO NOTHING RETURNING path
  `);
  const decode = row => row && {version:row.version, record:JSON.parse(row.record)};
  return {
    close:()=>database.close(),
    list:()=>list.all().map(decode),
    read:id=>decode(read.get(id)),
    save(id,version,record) {
      const serialized=JSON.stringify(record);
      return version===0?create.get(id,serialized):update.get(serialized,id,version);
    },
    receive:()=>pending.all().map(({id,body})=>({...JSON.parse(body),receiptHandle:id})),
    enqueue:command=>enqueue.run(command.id,JSON.stringify(command)),
    acknowledge:id=>acknowledge.run(id),
    readMedia(path) {
      const row=media.get(path);
      return row && {type:row.type,data:Buffer.from(row.bytes)};
    },
    saveMedia(path,type,data) {
      if(media.get(path))return true;
      const bytes=Buffer.from(data,'base64');
      return Boolean(saveMedia.get(path,type,bytes,bytes.length,totalMediaBytes));
    }
  };
}
