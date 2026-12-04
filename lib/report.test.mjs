import test from 'node:test';
import assert from 'node:assert/strict';
import {report} from '../public/report.mjs';
test('uses the local reporting day and keeps missing readings visible',()=>{
  const at=new Date(2026,11,2,0,30).toISOString();
  const data={usage:[{at,type:'Product',provider:'codex',tokens:9},{at,type:'Product',provider:'claude',tokens:null}],prs:[]};
  assert.deepEqual(report(data,'Product',at).usage['2026-12-02'],{codex:9,claude:0,unknown:1});
  assert.equal(report(data,'Tool',at).usage['2026-12-02'].codex,0);
});
