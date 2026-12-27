import {DiagnosticError,type DiagnosticCode} from '../../diagnostics/diagnostics';
import {MAX_PNG_BYTES} from '../../imaging/color';

export class HttpError extends Error {
  constructor(public status:number,message:string,public code?:DiagnosticCode){super(message);}
}

const PUBLIC_CODES:readonly DiagnosticCode[]=[
  'unreachable','unauthorized','rate-limited','quota-exceeded','timeout','unsupported',
  'invalid-output','image-budget','cancelled','incompatible-api'
];
export function publicCode(value:unknown):DiagnosticCode|undefined {
  switch(value){
    case 'authentication':return 'unauthorized';
    case 'rate-limit':return 'rate-limited';
    case 'connection':return 'unreachable';
    case 'invalid-input':return 'unsupported';
    default:return PUBLIC_CODES.find(code=>code===value);
  }
}

interface BackendRequest {
  api:'ComfyUI'|'PS-AI gateway';
  transport:typeof fetch;
  url:string;
  init?:RequestInit;
  timeoutMs:number;
  binary?:boolean;
}

const MAX_METADATA_BYTES=16_000_000;
const MAX_ERROR_BYTES=65_536;
function tooLarge(binary:boolean):DiagnosticError {
  return binary?new DiagnosticError('image-budget','output','后端返回的图像超过大小限制'):
    new DiagnosticError('incompatible-api','environment','后端返回的数据超过大小限制');
}

function checkLength(response:Response,limit:number,binary:boolean):void {
  const length=response.headers?.get?.('content-length');
  if(length&&Number(length)>limit)throw tooLarge(binary);
}

// UXP versions differ in their streaming support. Check declared size before
// allocation and actual size even on hosts that only expose arrayBuffer().
async function readBytes(response:Response,limit:number,binary:boolean):Promise<Uint8Array>{
  checkLength(response,limit,binary);
  const reader=response.body?.getReader?.();
  if(!reader){
    const bytes=new Uint8Array(await response.arrayBuffer());
    if(bytes.byteLength>limit)throw tooLarge(binary);
    return bytes;
  }
  const chunks:Uint8Array[]=[];
  let length=0,buffered=0,page:Uint8Array|undefined;
  // Coalesce small chunks to keep allocation count bounded even when a host
  // splits a large response into thousands of short ArrayBuffers.
  function flush(){
    if(page&&buffered)chunks.push(page.subarray(0,buffered));
    page=undefined;buffered=0;
  }
  try{
    while(true){
      const {value,done}=await reader.read();
      if(done)break;
      // UXP 27 yields ArrayBuffer. Browsers and Node yield Uint8Array,
      // possibly views into a larger backing buffer with a nonzero offset.
      const part=ArrayBuffer.isView(value)?
        new Uint8Array(value.buffer,value.byteOffset,value.byteLength):new Uint8Array(value);
      length+=part.byteLength;
      if(length>limit){
        try{void reader.cancel?.()?.catch(()=>{});}catch{/* A native reader may not support cancellation. */}
        throw tooLarge(binary);
      }
      if(!part.byteLength)continue;
      if(page&&buffered+part.byteLength>page.length)flush();
      if(part.byteLength>=8192){flush();chunks.push(part);}
      else{
        page??=new Uint8Array(Math.min(limit,chunks.length?65536:Math.max(1024,part.byteLength)));
        page.set(part,buffered);buffered+=part.byteLength;
      }
    }
    flush();
  }finally{reader.releaseLock?.();}
  if(chunks.length===1&&chunks[0].byteLength===chunks[0].buffer.byteLength)return chunks[0];
  const bytes=new Uint8Array(length);
  let offset=0;
  for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
  return bytes;
}

/** Photoshop 27 exposes a byte stream without a global TextDecoder. A
 * malformed filename or task ID must not be normalized to replacement text. */
function decodeMetadata(bytes:Uint8Array):string{
  if(typeof TextDecoder==='function')return new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  const invalid=()=>new Error('Invalid UTF-8 metadata');
  const parts:string[]=[],units=new Uint16Array(4096);
  let at=0,used=0;
  if(bytes[0]===0xef&&bytes[1]===0xbb&&bytes[2]===0xbf)at=3;
  while(at<bytes.length){
    let cp=bytes[at++];
    if(cp>=128){
      if(cp<0xc2||cp>0xf4)throw invalid();
      const count=cp<0xe0?1:cp<0xf0?2:3;
      cp&=0x7f>>(count+1);
      for(let n=0;n<count;n++){
        if(at>=bytes.length||(bytes[at]&0xc0)!==0x80)throw invalid();
        cp=(cp<<6)|(bytes[at++]&63);
      }
      if(count===2&&cp<0x800||count===3&&cp<0x10000||
          cp>0x10ffff||cp>=0xd800&&cp<=0xdfff)throw invalid();
    }
    if(cp<0x10000)units[used++]=cp;
    else{cp-=0x10000;units[used++]=0xd800+(cp>>10);units[used++]=0xdc00+(cp&1023);}
    if(used>=units.length-1){
      parts.push(String.fromCharCode(...units.subarray(0,used)));used=0;
    }
  }
  if(used)parts.push(String.fromCharCode(...units.subarray(0,used)));
  return parts.join('');
}

async function readJson(response:Response,limit:number):Promise<any>{
  checkLength(response,limit,false);
  if(response.body?.getReader||typeof response.arrayBuffer==='function'){
    const bytes=await readBytes(response,limit,false);
    return JSON.parse(decodeMetadata(bytes));
  }
  // A text-only host has already decoded the body. Count UTF-8 bytes
  // without allocating a second copy of potentially large metadata.
  const text=await response.text();
  if(text.length>limit)throw tooLarge(false);
  if(text.length>limit/3){
    let size=0;
    for(let i=0;i<text.length;i++){
      const cp=text.codePointAt(i)!;
      size+=cp<128?1:cp<2048?2:cp<65536?3:4;
      if(cp>=65536)i++;
      if(size>limit)throw tooLarge(false);
    }
  }
  return JSON.parse(text);
}

function sameEndpoint(requested:string,reported:string):boolean{
  // Permit canonical omission of the default port. Preserve every path/query
  // component, including case, even when the server stays on the same origin.
  const canonical=(value:string)=>value.replace(/^(http:\/\/[^/]+):80\//,'$1/').replace(/^(https:\/\/[^/]+):443\//,'$1/');
  return canonical(requested)===canonical(reported);
}

/** The deadline covers both headers and body. Request no redirects and reject a
 * changed destination before consuming it. Some UXP builds follow redirects
 * internally before this hook, so only configure trusted direct endpoints. */
export async function backendRequest({api,transport,url,init,timeoutMs,binary=false}:BackendRequest):Promise<any>{
  const controller=typeof AbortController==='function'?new AbortController():undefined;
  let timer:ReturnType<typeof setTimeout>|undefined;
  async function read(){
    let response:Response;
    try{response=await transport(url,{...init,redirect:'error',signal:controller?.signal});}
    catch(error){
      const offline=error instanceof TypeError||(error as Error)?.name==='TypeError';
      throw new DiagnosticError(offline?'unreachable':'unknown','connection','无法连接后端');
    }
    if(response.redirected||response.status>=300&&response.status<400||response.url&&!sameEndpoint(url,response.url)){
      throw new DiagnosticError('incompatible-api','connection','服务地址发生重定向，请直接配置受信任的服务地址');
    }
    if(!response.ok){
      let code:DiagnosticCode|undefined;
      if(api==='PS-AI gateway'){
        try{code=publicCode((await readJson(response,MAX_ERROR_BYTES))?.code);}catch{/* HTTP status still applies. */}
      }
      const message=api+' HTTP '+response.status;
      if(api==='ComfyUI'&&response.status===404&&!init?.method){
        throw new DiagnosticError(binary?'invalid-output':'incompatible-api',binary?'output':'environment',message);
      }
      throw new HttpError(response.status,message,response.status===413?'image-budget':code);
    }
    try{
      return binary?await readBytes(response,MAX_PNG_BYTES,true):await readJson(response,MAX_METADATA_BYTES);
    }catch(error){
      if(error instanceof DiagnosticError)throw error;
      throw new DiagnosticError(binary?'invalid-output':'incompatible-api',binary?'output':'environment',
        binary?'读取后端图像失败，请按原任务 ID 恢复':'后端没有返回有效的 JSON 数据');
    }
  }
  try{
    const timeout=new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>{
        reject(new DiagnosticError('timeout','connection','请求超时；已提交任务请按 ID 恢复'));
        controller?.abort();
      },timeoutMs);
    });
    return await Promise.race([read(),timeout]);
  }catch(error){
    controller?.abort();
    throw error;
  }finally{if(timer!==undefined)clearTimeout(timer);}
}
