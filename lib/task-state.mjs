import {neon} from '@neondatabase/serverless';

export const postgresTasks=()=>process.env.FACTORY_TASK_BACKEND==='postgres';
const database=()=>neon(process.env.FACTORY_DATABASE_URL);

export async function initializeTaskState(sql=database()){
  await sql`CREATE TABLE IF NOT EXISTS factory_tasks (
    id text PRIMARY KEY,
    version integer NOT NULL DEFAULT 1,
    record jsonb NOT NULL
  )`;
}

export function taskState(sql=database()){
  return {
    list:()=>sql`SELECT version, record FROM factory_tasks ORDER BY id`,
    async read(id){
      const [row]=await sql`SELECT version, record FROM factory_tasks WHERE id=${id}`;
      return row;
    },
    async save(id,version,record){
      if(version===0){
        const [row]=await sql`INSERT INTO factory_tasks (id, record)
          VALUES (${id}, ${JSON.stringify(record)}::jsonb)
          ON CONFLICT (id) DO NOTHING RETURNING version`;
        return row;
      }
      // Task state and its command receipts are committed in the same row.
      const [row]=await sql`UPDATE factory_tasks SET version=version+1,
        record=${JSON.stringify(record)}::jsonb
        WHERE id=${id} AND version=${version} RETURNING version`;
      return row;
    },
    async dashboard(){
      const rows=await sql`SELECT record->'task' AS task FROM factory_tasks ORDER BY id`;
      return rows.map(row=>row.task);
    }
  };
}
