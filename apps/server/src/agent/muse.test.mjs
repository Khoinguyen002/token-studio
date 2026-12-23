import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Hono} from 'hono';
import {registerMuse,runMuse} from '../../dist/agent/muse.js';
const app=new Hono();
registerMuse(app);
const bridge=async body=>app.request('/api/muse/s/bridge',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
const source='let a=1;';
function fixture(content=source,writeOK=true){
  const events=[],calls=[];
  const input={sessionId:'s',turnId:'t',node:'n',base:'demo',prompt:'đây là source gì?',signal:AbortSignal.timeout(2500),writable:true,
    emit:e=>events.push(e),sf:{async fsRequest(node,r){
      calls.push(r);
      if(r.op==='tree')return {ok:true,entries:['src/app.ts','package.json','.env','../unsafe.ts','auth.ts'].map(path=>({path,type:'file'}))};
      if(r.op==='read')return {ok:true,content_b64:Buffer.from(content).toString('base64')};
      return {ok:writeOK};
    }}};
  return {events,calls,input};
}
async function answer(kind,value){
  await new Promise(r=>setImmediate(r));
  const {job}=await (await bridge({action:'next'})).json();
  assert.equal(job?.kind,kind);
  const reply=await bridge({action:'reply',id:job.id,value});
  assert.equal(reply.status,200);
  return job.text;
}
test('tree, explicit sharing, approved edit with snapshot hash',async()=>{
  const {input,calls,events}=fixture();
  const turn=runMuse(input);
  const text=await answer('ask','{"read":"src/app.ts"}');
  assert.match(text,/package.json/);
  assert.doesNotMatch(text,/unsafe|auth.ts|\.env|demo\//);
  assert.equal(await answer('read',true),source);
  assert.match(await answer('ask','{"edit":"src/app.ts","content":"let a=2;"}'),/let a=1/);
  await answer('edit',true);
  await turn;
  assert.deepEqual(calls.map(c=>c.op),['tree','read','edit']);
  assert.equal(calls[2].path,'demo/src/app.ts');
  assert.match(calls[2].expected_hash,/^[a-f0-9]{64}$/);
  assert.equal(events.at(-1).type,'text_delta');
});
test('block secrets before bridge and tool output',async()=>{
  const {input,events}=fixture('const API_KEY="value"');
  await assert.rejects(runMuse({...input,prompt:'Bearer xyz'}));
  const turn=runMuse(input);
  await answer('ask','{"read":"src/app.ts"}');
  const text=await answer('ask','Ứng dụng TypeScript');
  await turn;
  assert.match(text,/denied/);
  assert.doesNotMatch(text+JSON.stringify(events),/API_KEY|value/);
});
test('reject paths outside snapshot',async()=>{
  const {input,calls}=fixture();
  const rejected=assert.rejects(runMuse(input),/phạm vi/);
  await answer('ask','{"read":"../unsafe.ts"}');
  await rejected;
  assert.equal(calls.length,1);
});
test('conflict never retries or overwrites',async()=>{
  const {input,calls}=fixture(source,false);
  const rejected=assert.rejects(runMuse(input),/File đã thay đổi/);
  await answer('ask','{"read":"src/app.ts"}');await answer('read',true);
  await answer('ask','{"edit":"src/app.ts","content":"changed"}');await answer('edit',true);
  await rejected;
  assert.equal(calls.length,3);
});
test('stop revokes outstanding bridge',async()=>{
  const {input}=fixture(); const controller=new AbortController();
  const turn=assert.rejects(runMuse({...input,signal:controller.signal}));
  await new Promise(r=>setImmediate(r));controller.abort();await turn;
  assert.equal((await (await bridge({action:'next'})).json()).job,null);
});