import test from 'node:test';import assert from 'node:assert/strict';import {Storage} from '../src/infrastructure/storage/storage';
function traceStorage(initial?:string){
  const files:Record<string,string>={};if(initial!==undefined)files['runtime-trace.json']=initial;
  const folder={getEntries:async()=>Object.keys(files).map(name=>({name})),getEntry:async(name:string)=>({read:async()=>files[name]}),createFile:async(name:string)=>({write:async(text:string)=>{files[name]=text;},moveTo:async(_folder:unknown,o:any)=>{files[o.newName]=files[name];delete files[name];}})};
  return {store:new Storage({storage:{localFileSystem:{getDataFolder:async()=>folder}}}),files};
}
test('并行阶段记录不互相覆盖，并只保留最近 80 条',async()=>{
  const {store,files}=traceStorage();await Promise.all(Array.from({length:100},(_,i)=>store.trace('stage-'+i,'own-task')));
  const log=JSON.parse(files['runtime-trace.json']);assert.equal(log.events.length,80);
  assert.deepEqual(log.events.map((e:any)=>e.stage),Array.from({length:80},(_,i)=>'stage-'+(i+20)));
  assert.equal(files['runtime-trace.json.tmp'],undefined);
});
test('损坏的诊断日志重新建立阶段记录，不影响任务历史',async()=>{
  for(const initial of ['{broken','null']){
    const {store,files}=traceStorage(initial);await store.trace('capture.start');
    assert.equal(JSON.parse(files['runtime-trace.json']).events[0].stage,'capture.start');
    assert.equal(files['history.json'],undefined);
  }
});

test('operation trace retains bounded numeric evidence and identifiers without arbitrary private payloads',async()=>{
  const {store,files}=traceStorage();
  await store.trace('capture.complete','task-1',{operationId:'operation-1',documentId:11,width:9000,height:5000,durationMs:123.4,estimatedBytes:300_000_000,prompt:'private description',apiKey:'secret',sourcePath:'C:\\Private\\photo.psd',rgba:new Uint8Array([1,2,3])} as any);
  const event=JSON.parse(files['runtime-trace.json']).events[0];
  assert.equal(event.metrics.operationId,'operation-1');assert.equal(event.metrics.width,9000);assert.equal(event.metrics.durationMs,123.4);
  assert.doesNotMatch(JSON.stringify(event),/private|secret|sourcePath|rgba/i);
});

test('invalid timing and unbounded identifier values are excluded from diagnostics',async()=>{
  const {store,files}=traceStorage();await store.trace('operation.complete',undefined,{durationMs:NaN,modalMs:-1,operationId:'C:\\Users\\Private\\file.psd',snapshotId:'x'.repeat(200),discardedPreviews:3} as any);
  const metrics=JSON.parse(files['runtime-trace.json']).events[0].metrics;
  assert.deepEqual(metrics,{discardedPreviews:3});
});

test('reading task binaries validates the name, size and any change before decoding',async()=>{
  let reads=0,lookups=0,size=150_000_000;
  const entry={getMetadata:async()=>({size}),read:async()=>{reads++;return new ArrayBuffer(3);}};
  const store=new Storage({storage:{formats:{binary:'binary'},localFileSystem:{getDataFolder:async()=>({getEntry:async()=>{lookups++;return entry;}})}}});
  for(const name of ['../a.png','settings.json','secret/path.png','prefix:tmp.png','legacy.PNG.'])await assert.rejects(store.readBinary(name));
  assert.equal(lookups,0);
  await assert.rejects(store.readBinary('legacy.png'),/大小|预算/);
  size=45_000_001;
  await assert.rejects(store.readBinary('aaaaaaaa-1111-4111-8111-111111111111-subject-mask.bin'),/大小|预算/);
  assert.equal(reads,0);
  size=4;await assert.rejects(store.readBinary('legacy.png'),/改变/);assert.equal(reads,1);
  size=3;assert.equal((await store.readBinary('legacy.png')).length,3);
});
test('trace rewrites and export remove private fields from older caches and drop arbitrary event text',async()=>{
  const at='2026-10-19T08:00:00.000Z';
  const legacy={events:[
    {at,stage:'capture.start',prompt:'private prompt',taskId:'token-exposed',metrics:{operationId:'sk-forged',documentId:7,secret:'private'}},
    {at,stage:'operation.error.private',taskId:'secret'},
    {at:'untrusted',stage:'capture.start'},null,{at,stage:'http://invalid.invalid/'}
  ],secret:'private'};
  const {store,files}=traceStorage(JSON.stringify(legacy));
  const expected={at,stage:'capture.start',metrics:{documentId:7}};
  const first=await store.traceReport();
  assert.deepEqual(first.events,[expected]);
  await store.trace('candidate.download', 'invalid key');await store.trace('unexpected secret');
  assert.deepEqual(JSON.parse(files['runtime-trace.json']).events[0],expected);
  assert.doesNotMatch(files['runtime-trace.json'],/private|secret|token|sk-forged|invalid key|invalid.invalid/);
  assert.equal((await store.traceReport()).events.length,2);
});
