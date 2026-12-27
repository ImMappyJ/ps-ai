import assert from 'node:assert/strict';
import test from 'node:test';
import {backendRequest} from '../src/infrastructure/backends/http';
import {encodePng,decodePng} from '../src/imaging/image';

const url='http://localhost:8188/view?filename=example.png&type=output';
function request(response:unknown,binary=true,timeoutMs=500){
  return backendRequest({url,binary,api:'ComfyUI',timeoutMs,transport:async()=>response as Response});
}
function stream(chunks:unknown[]){
  let released=false;
  const response={url,ok:true,status:200,body:{getReader:()=>({
    read:async()=>chunks.length?{value:chunks.shift(),done:false}:{done:true},
    releaseLock:()=>{released=true;}
  })}};
  return {response,released:()=>released};
}
test('Photoshop 27 streams separate ArrayBuffers; both single and split PNGs keep their bytes',async()=>{
  const file=encodePng({width:2,height:2,rgba:new Uint8Array(16).fill(190)});
  for(const parts of [[file.buffer],[file.slice(0,33).buffer,file.slice(33).buffer],[file.subarray(0,20),file.slice(20).buffer]]){
    const {response,released}=stream(parts);
    const result=await request(response);
    assert.ok(result instanceof Uint8Array);assert.deepEqual(result,file);
    assert.equal(decodePng(result).width,2);assert.equal(released(),true);
  }
});
test('split UTF-8 metadata decodes on mixed stream implementations',async()=>{
  const bytes=new TextEncoder().encode('{"model":"测量 / example"}');
  const {response}=stream([bytes.slice(0,12).buffer,bytes.slice(12)]);
  assert.deepEqual(await request(response,false),{model:'测量 / example'});
});
test('Photoshop can follow a redirect without response.redirected, so compare its final URL',async()=>{
  let read=false;
  const changed={ok:true,status:200,url:'http://localhost:8199/view',arrayBuffer:async()=>{read=true;return new ArrayBuffer(0);}};
  await assert.rejects(request(changed),{code:'incompatible-api'});
  await assert.rejects(request({...changed,url:url+'&key=unsafe'}),{code:'incompatible-api'});
  assert.equal(read,false);
});
test('deadline covers the body when the host has no stream implementation',async()=>{
  const never={ok:true,status:200,arrayBuffer:()=>new Promise(()=>{})};
  await assert.rejects(request(never,true,12),{code:'timeout'});
});
test('the host fallback accepts byte arrays and never exposes a malformed provider body',async()=>{
  const bytes=new Uint8Array([1,3,5]);
  assert.deepEqual(await request({ok:true,status:200,arrayBuffer:async()=>bytes.buffer}),bytes);
  await assert.rejects(request({ok:true,status:200,text:async()=>'{"token":"private"'},false),(e:Error)=>!e.message.includes('private'));
});

test('metadata limits apply to UTF-8 bytes on hosts without streams',async()=>{
  const large='{"x":"'+'测'.repeat(5_400_000)+'"}';
  await assert.rejects(request({ok:true,status:200,text:async()=>large},false),
    {code:'incompatible-api',message:'后端返回的数据超过大小限制'});
  let decoded=false;
  const small=new TextEncoder().encode('{"name":"测试"}').buffer;
  assert.deepEqual(await request({ok:true,status:200,arrayBuffer:async()=>small,
    text:async()=>{decoded=true;return '{}';}},false),{name:'测试'});
  assert.equal(decoded,false);
});

test('a UXP host without TextDecoder still reads bounded byte streams and rejects malformed UTF-8',async()=>{
  const original=Object.getOwnPropertyDescriptor(globalThis,'TextDecoder')!;
  const value={name:'工程／分组 👩‍🎨 · café',prompt:'A'.repeat(17_000)+'🟧测试'};
  const bytes=new TextEncoder().encode('\uFEFF'+JSON.stringify(value));
  const {response,released}=stream(Array.from(bytes,v=>Uint8Array.of(v).buffer));
  try{
    Object.defineProperty(globalThis,'TextDecoder',{value:undefined,configurable:true});
    assert.deepEqual(await request(response,false),value);assert.equal(released(),true);
    for(const invalid of [[0x80],[0xc0,0xaf],[0xe0,0x80,0x80],[0xf4,0x90,0x80,0x80],[0xed,0xa0,0x80],[0xf0,0x9f]]){
      const input=stream([Uint8Array.of(34,...invalid,34)]);
      await assert.rejects(request(input.response,false),{code:'incompatible-api'});
      assert.equal(input.released(),true);
    }
  }finally{Object.defineProperty(globalThis,'TextDecoder',original);}
});
