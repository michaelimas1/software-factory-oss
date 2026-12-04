import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import reportMerge from '../api/merge.js';
import {isRunner} from './runner-auth.mjs';

test('merge reporting and runner state use distinct credentials', async t => {
  const previous={ingest:process.env.INGEST_TOKEN, reporter:process.env.FACTORY_MERGE_REPORT_TOKEN};
  t.after(()=>{
    for(const [name,value] of [
      ['INGEST_TOKEN',previous.ingest],['FACTORY_MERGE_REPORT_TOKEN',previous.reporter]
    ]){
      if(value===undefined)delete process.env[name];
      else process.env[name]=value;
    }
  });
  process.env.INGEST_TOKEN=randomUUID();
  process.env.FACTORY_MERGE_REPORT_TOKEN=randomUUID();
  const request=token=>({method:'POST',headers:{authorization:'Bearer '+token}});
  async function status(req){
    const res={status(code){this.statusCode=code;return this;},end(){}};
    await reportMerge(req,res);
    return res.statusCode;
  }
  const runner=request(process.env.INGEST_TOKEN);
  const reporter=request(process.env.FACTORY_MERGE_REPORT_TOKEN);
  assert.equal(await status(runner),401);
  assert.equal(isRunner(reporter),false);
  assert.equal(await status(reporter),400);
  process.env.FACTORY_MERGE_REPORT_TOKEN=process.env.INGEST_TOKEN;
  assert.equal(await status(runner),401);
});
