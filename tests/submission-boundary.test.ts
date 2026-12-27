import test from 'node:test';
import assert from 'node:assert/strict';
import {panelHarness} from './uxp-harness';
import {ComfyClient,HttpError,uuid} from '../src/infrastructure/backends/client';
import {GatewayClient} from '../src/infrastructure/backends/gateway-client';
import {JobCoordinator,blocksGeneration,type JobRecord} from '../src/generation/jobs';
import {defaultSettings} from '../src/infrastructure/config/profile';
import {diagnostic} from '../src/diagnostics/diagnostics';

function record():JobRecord {
  return {id:uuid(),clientId:uuid(),baseUrl:'http://localhost:8188',graph:{},state:'created',createdAt:new Date().toISOString()};
}

for(const backend of ['comfyui','gateway'] as const){
  test(backend+' stops an ordinary removal between uploads if the source changes',async()=>{
    const h=await panelHarness({settings:{...defaultSettings(),backend,...(backend==='gateway'?{gatewayModel:'qwen-image-2.1-pro'}:{})},afterUpload:index=>{
      if(index===1)h.ps.app.activeDocument.activeHistoryState={id:99};
    }});
    try{
      await h.wait();h.el('mode').value='remove';h.change('mode');
      h.el('resolution').value=backend==='gateway'?'512':'32';
      h.click('generate');await h.wait();
      assert.equal(h.posts.length+h.gatewayPosts.length,0);
      assert.equal(h.uploads.length,1);
      assert.equal(h.records().some(blocksGeneration),false);
      assert.equal(JSON.parse(h.el('diagnostic-details').value).code,'source-changed');
      assert.equal(h.appliedLayers.length,0);
    }finally{await h.close();}
  });

  test(backend+' stops later candidates with one cancellation and polls the same ID to completion',async()=>{
    const h=await panelHarness({settings:{...defaultSettings(),backend,...(backend==='gateway'?{gatewayModel:'qwen-image-2.1-pro'}:{})},pollDelayMs:10});
    try{
      await h.wait();h.click('tab-t2i');h.el('count').value='2';h.el('resolution').value=backend==='gateway'?'512':'32';
      h.setJobStatus('running');h.click('generate');
      for(let attempt=0;attempt<100&&!h.records().length;attempt++)await new Promise(r=>setTimeout(r,5));
      const id=h.records()[0].id;
      h.setJobStatusSequence(id,['running','running','running','ready']);
      h.click('cancel');await h.wait();
      assert.equal(h.posts.length+h.gatewayPosts.length,1);
      assert.equal(h.records()[0].state,'ready');
      assert.equal(h.requests.filter(r=>r.url.endsWith('/'+id+'/cancel')).length,1);
      assert.equal(h.records()[0].detail,undefined);
      assert.ok(h.files[id+'-output.png']);
    }finally{h.setJobStatus('ready');await h.close();}
  });
}

test('no prompt, error body, connection text or exception message enters status or diagnostics',async()=>{
  const secret='private-subject-4729',id=uuid();
  for(const reply of [
    async()=>new Response(secret,{status:502}),
    async()=>new Response('bad '+secret),
    async()=>{throw new TypeError(secret);}
  ]){
    for(const client of [new ComfyClient(undefined,reply),new GatewayClient('http://localhost:8190','model',reply)]){
      await assert.rejects(client.connect(),error=>!JSON.stringify(diagnostic(error,'connection')).includes(secret));
    }
  }
  const c=new ComfyClient(undefined,async()=>Response.json({[id]:{status:{status_str:'error',messages:[
    ['execution_error',{exception_type:'torch.OutOfMemoryError',exception_message:secret,current_inputs:{text:secret}}]
  ]}}}));
  const status=await c.status(id);
  assert.equal(status.code,'resource-exhausted');
  assert.doesNotMatch(JSON.stringify(status),new RegExp(secret));
  const gateway=new GatewayClient('http://localhost:8190','model',async()=>Response.json({state:'failed',code:'unauthorized',detail:secret}));
  assert.doesNotMatch(JSON.stringify(await gateway.status(id)),new RegExp(secret));
});

test('transport rejects redirects and oversized PNGs before consuming a declared body',async()=>{
  for(const kind of ['gateway','comfyui']){
    let bytesRead=false,redirect:RequestRedirect|undefined;
    const fetcher:typeof fetch=async(_url,init)=>{
      redirect=init?.redirect;
      return {ok:true,status:200,headers:new Headers({'content-length':'128000001'}),arrayBuffer:async()=>{
        bytesRead=true;return new ArrayBuffer(1);
      }} as Response;
    };
    const client=kind==='comfyui'?new ComfyClient(undefined,fetcher):new GatewayClient('http://localhost:8190','model',fetcher);
    await assert.rejects(client.output({type:'output',filename:uuid()+'.png',subfolder:''}),error=>diagnostic(error,'output').code==='image-budget');
    assert.equal(redirect,'error');assert.equal(bytesRead,false);
  }
});

test('an upload must return the requested task-owned name and isolated directory',async()=>{
  const name=uuid()+'-source.png';
  for(const response of [{name:'another.png',subfolder:'ps-ai'},{name,subfolder:'other'},{name,subfolder:'ps-ai',type:'output'}]){
    await assert.rejects(new ComfyClient(undefined,async()=>Response.json(response)).upload(new Uint8Array([1]),name));
  }
});

test('an ambiguous POST keeps the UUID blocked and cannot be repeated via submit',async()=>{
  for(const code of [408,409,500]){
    let posts=0;const states:string[]=[],job=record();
    const coordinator=new JobCoordinator({
      async submitJob(){posts++;throw new HttpError(code,'private backend text');},
      async status(){return {state:'unknown'};},async cancel(){return false;}
    },{async save(value){states.push(value.state);}});
    await coordinator.submit(job);
    assert.deepEqual(states,['submitting','unknown']);assert.ok(blocksGeneration(job));
    assert.doesNotMatch(job.detail??'',/private/);
    await assert.rejects(coordinator.submit(job));assert.equal(posts,1);
  }
});

test('a change to the active selection during backend checks stops before any document pixel read',async()=>{
  const h=await panelHarness({settings:defaultSettings()});
  try{
    await h.wait();h.el('resolution').value='32';h.holdCheck();h.click('generate');
    for(let n=0;n<100&&!h.requests.length;n++)await new Promise(r=>setTimeout(r,5));
    assert.ok(h.requests.length);
    h.setSelection({bounds:{left:0,top:0,right:1,bottom:1},mask:new Uint8Array([255,0,0,0])});
    h.releaseCheck();await h.wait();
    assert.equal(h.pixelRequests.length,0);assert.equal(h.uploads.length+h.posts.length,0);
    assert.equal(JSON.parse(h.el('diagnostic-details').value).code,'source-changed');
  }finally{h.releaseCheck();await h.close();}
});
test('submission uses a single draft even when a delayed host input completes during local checks',async()=>{
  const h=await panelHarness({settings:defaultSettings()});
  try{
    await h.wait();h.el('resolution').value='32';h.el('prompt').value='first requested change';h.el('count').value='1';
    h.holdHistory();h.click('generate');await new Promise(r=>setTimeout(r,30));
    h.el('resolution').value='64';h.el('prompt').value='late edit';h.el('count').value='2';h.el('guide').checked=false;
    h.releaseHistory();await h.wait();
    assert.equal(h.posts.length,1);
    const job=h.records()[0];
    assert.equal(job.userPrompt,'first requested change');assert.equal((job.params as any).resolution,32);
    assert.equal(h.uploads.length,2);assert.equal(h.uploads[0].image.width,32);
  }finally{h.releaseHistory();await h.close();}
});
test('stopping during durable local reservation retains a clearable non-remote record',async()=>{
  const h=await panelHarness({settings:defaultSettings()});
  try{
    await h.wait();h.el('resolution').value='32';h.holdFileWrite('history.json.tmp');h.click('generate');
    for(let n=0;n<100&&!h.fileWrites.includes('history.json.tmp');n++)await new Promise(r=>setTimeout(r,5));
    assert.ok(h.fileWrites.includes('history.json.tmp'));h.click('cancel');h.releaseFileWrite('history.json.tmp');await h.wait();
    assert.equal(h.posts.length,0);assert.equal(h.records().length,1);
    assert.equal(h.records()[0].state,'not-submitted');assert.equal(blocksGeneration(h.records()[0]),false);
    h.click('nav-history');h.selectHistory(h.records()[0].id);await h.wait();
    assert.equal(h.el('recover').disabled,true);assert.equal(h.el('history-cancel').disabled,true);
    assert.equal(h.requests.some(r=>r.url.includes('/history/')),false);
  }finally{h.releaseFileWrite('history.json.tmp');await h.close();}
});
test('a last-moment guard after the durable UUID still prevents a POST',async()=>{
  const job=record(),states:string[]=[];let calls=0;
  const coordinator=new JobCoordinator({
    base:job.baseUrl as string,
    async submitJob(){calls++;return job.id;},async status(){return {state:'unknown'};},async cancel(){return true;}
  },{async save(r){states.push(r.state);}});
  await assert.rejects(coordinator.submit(job,()=>{throw Error('stop');}),/stop/);
  assert.deepEqual(states,['submitting','not-submitted']);assert.equal(calls,0);assert.equal(blocksGeneration(job),false);
});
test('a mismatched backend cannot receive even the saved UUID for follow or cancel',async()=>{
  const job=record();job.state='queued';
  let requests=0;
  const coordinator=new JobCoordinator({
    base:'http://localhost:8199',
    async submitJob(){requests++;return job.id;},async status(){requests++;return {state:'failed'};},async cancel(){requests++;return true;}
  },{async save(){requests++;}});
  await assert.rejects(coordinator.follow(job,{progress(){},stopped:()=>false}),{code:'pending-backend'});
  await assert.rejects(coordinator.cancel(job),{code:'pending-backend'});
  assert.equal(requests,0);assert.equal(job.state,'queued');
});

test('same address with a different backend or missing gateway origin is never a recovery target',async()=>{
  let requests=0;
  const unexpected=async()=>{requests++;return Response.json({state:'failed',cancelled:false});};
  for(const client of [new ComfyClient('http://localhost:8188',unexpected),new GatewayClient('http://localhost:8188','model',unexpected)]){
    const job=record();
    job.state='queued';
    job.backend=client instanceof GatewayClient?'comfyui':'gateway';
    const coordinator=new JobCoordinator(client,{async save(){requests++;}});
    await assert.rejects(coordinator.cancel(job),{code:'pending-backend'});
    await assert.rejects(coordinator.follow(job,{progress(){},stopped:()=>false}),{code:'pending-backend'});
    job.state='created';
    await assert.rejects(coordinator.submit(job),{code:'pending-backend'});
    assert.equal(job.state,'created');
    job.state='running';job.backend='gateway';delete job.baseUrl;
    await assert.rejects(coordinator.cancel(job),{code:'pending-backend'});
  }
  assert.equal(requests,0);
});
test('legacy jobs without an origin only recover on the original local ComfyUI default',async()=>{
  const job=record();
  job.state='unknown';delete job.baseUrl;
  let requests=0;
  const responder=async()=>{requests++;return Response.json({[job.id]:{status:{status_str:'error'}}});};
  const local=new ComfyClient('http://127.0.0.1:8188/',responder),remote=new ComfyClient('https://example.com',responder);
  const store={async save(){}},control={progress(){},stopped:()=>false};
  await assert.rejects(new JobCoordinator(remote,store).follow(job,control),{code:'pending-backend'});
  assert.equal((await new JobCoordinator(local,store).follow(job,control)).state,'failed');
  assert.equal(requests,1);
});
test('unsubmitted local records cannot enter the cancel or polling paths',async()=>{
  const job=record();job.state='not-submitted';
  let requests=0;
  const coordinator=new JobCoordinator({
    base:job.baseUrl as string,async submitJob(){return job.id;},
    async status(){requests++;return {state:'failed'};},async cancel(){requests++;return true;}
  },{async save(){requests++;}});
  await assert.rejects(coordinator.follow(job,{progress(){},stopped:()=>false}));
  await assert.rejects(coordinator.cancel(job));
  assert.equal(requests,0);assert.equal(job.state,'not-submitted');
});
