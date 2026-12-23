import {test} from 'node:test';
import assert from 'node:assert/strict';
import {allowedFile,packet,parseReply} from '../../apps/web/src/components/chat/museGuard.ts';
test('only scoped source names',()=>{
  for(const p of ['../x.ts','/etc/x.ts','.env','auth.ts','a\\secret.txt','.git/config','foo.js\n']) assert.equal(allowedFile(p),false);
  assert.ok(allowedFile('src/a.ts'));
});
test('reject suspected secrets on every boundary',()=>{
  for(const s of ['password = abc','Bearer abc','hatch_sess=abc','https://a:b@example.com','sk-test123','-----BEGIN RSA PRIVATE KEY-----','a'.repeat(48),'API_KEY=x','person@example.com','clientSecret:123']){
    assert.throws(()=>packet(s,null));
    assert.throws(()=>packet('q',s));
    assert.throws(()=>parseReply(JSON.stringify({edit:s})));
  }
});
test('no injected operations or path',()=>{
  for(const data of [{exec:'id'},{edit:'x',path:'x.ts'},{edit:''},{edit:1}]) assert.throws(()=>parseReply(JSON.stringify(data)));
  assert.deepEqual(parseReply('{"edit":"let n=2;"}'),{edit:'let n=2;'});
  assert.ok(packet('review','let n=1;').includes('let n=1;'));
  assert.throws(()=>parseReply('{"edit":"pass\\u0077ord=hello"}'));
});