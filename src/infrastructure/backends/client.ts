import {backendRequest} from './http';
export {HttpError} from './http';
import type {Graph} from '../../generation/workflow';import {DEFAULT_MODELS,validateModels,ModelFiles,normalizeBaseUrl,diffusionLoader} from '../config/profile';
import type {JobRecord} from '../../generation/jobs';
import {DiagnosticError,backendFailureCode} from '../../diagnostics/diagnostics';import type {DiagnosticCode} from '../../diagnostics/diagnostics';
export interface OutputFile {filename:string;subfolder:string;type:string}
export type Status={state:'queued'|'running'|'ready'|'failed'|'cancelled'|'unknown';images?:OutputFile[];detail?:string;code?:DiagnosticCode};
function outputDescriptor(value:unknown):OutputFile {
  const file=value as OutputFile;
  const safeSegment=(part:string)=>!!part&&part!=='.'&&part!=='..'&&!/[\\/:\x00-\x1f?#]/.test(part);
  if(!file||file.type!=='output'||typeof file.filename!=='string'||file.filename.length>255||
     !safeSegment(file.filename)||!file.filename.toLowerCase().endsWith('.png')||
     typeof file.subfolder!=='string'||file.subfolder.length>1024||
     file.subfolder&&!file.subfolder.split(/[\\/]/).every(safeSegment)){
    throw new DiagnosticError('invalid-output','output','输出文件信息无效');
  }
  return {filename:file.filename,subfolder:file.subfolder,type:'output'};
}
export function uuid():string {
  const bytes=new Uint8Array(16);
  // Job IDs are public correlation IDs. The relay uses a separate challenge
  // and must fail closed on a host without secure random bytes.
  if(typeof crypto!=='undefined'&&typeof crypto.getRandomValues==='function')crypto.getRandomValues(bytes);
  else for(let i=0;i<bytes.length;i++)bytes[i]=Math.floor(Math.random()*256);
  bytes[6]=(bytes[6]&0x0f)|0x40;bytes[8]=(bytes[8]&0x3f)|0x80;
  const hex=Array.from(bytes,byte=>byte.toString(16).padStart(2,'0')).join('');
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
}
export class ComfyClient {
  readonly backend='comfyui' as const;
  private models:ModelFiles;
  constructor(public readonly base='http://localhost:8188',private transport:typeof fetch=fetch,private timeoutMs=30000,models:ModelFiles=DEFAULT_MODELS) {
    this.base=normalizeBaseUrl(base);
    this.models=validateModels(models);
  }
  private request(path:string,init?:RequestInit,binary=false):Promise<any>{
    return backendRequest({api:'ComfyUI',transport:this.transport,url:this.base+path,timeoutMs:this.timeoutMs,init,binary});
  }
  private json(path:string,body?:unknown):Promise<any> {
    return this.request(path,body===undefined?undefined:{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)
    });
  }
  async connect():Promise<unknown> {const stats=await this.json('/system_stats');if(!stats||typeof stats!=='object'||Array.isArray(stats))throw new DiagnosticError('incompatible-api','connection','ComfyUI system_stats 格式不匹配');return stats;}
  private modelFiles(nodeInfo:Record<string,any>,cls:string,field:string,key:keyof ModelFiles):string[] {
    const definition=nodeInfo[cls]?.input?.required?.[field],files=definition?.[0];
    if(!Array.isArray(definition)||!Array.isArray(files)||files.some(filename=>typeof filename!=='string'))throw new DiagnosticError('incompatible-api','environment',`节点模型字段不匹配：${cls}.${field}`);
    return files.filter(filename=>{try{validateModels({...this.models,[key]:filename});return key!=='unet'||diffusionLoader(filename)===cls;}catch{return false;}});
  }
  async inspect(outputDepth:8|16=8):Promise<{stats:unknown;nodeInfo:Record<string,any>;models:Record<keyof ModelFiles,string[]>}> {
    const stats=await this.connect();
    const loaders=['UnetLoaderGGUF','UNETLoader'];
    const classes=[...loaders,'CLIPLoader','VAELoader','TextEncodeQwenImage21','QwenImage21Cache','KSampler','VAEDecode','SaveImage','LoadImage','JoinImageWithAlpha'];
    if(outputDepth===16)classes.push('PS_AISavePNG16');
    const infos=await Promise.all(classes.map(async cls=>{
      const info=await this.json(`/object_info/${cls}`);
      if(!info||typeof info!=='object'||Array.isArray(info)||Object.keys(info).length&&!Object.prototype.hasOwnProperty.call(info,cls))throw new DiagnosticError('incompatible-api','environment',`节点响应格式不匹配：${cls}`);
      if(Object.prototype.hasOwnProperty.call(info,cls)&&(!info[cls]||typeof info[cls]!=='object'||Array.isArray(info[cls])))throw new DiagnosticError('incompatible-api','environment',`节点字段不匹配：${cls}`);
      return Object.prototype.hasOwnProperty.call(info,cls)?{[cls]:info[cls]}:{};
    }));
    const nodeInfo=Object.assign({},...infos);
    if(!loaders.some(cls=>nodeInfo[cls]))throw new DiagnosticError('missing-node','environment',`缺少节点：${loaders.join(' / ')}`);
    for(const cls of classes)if(!loaders.includes(cls)&&!nodeInfo[cls])throw new DiagnosticError('missing-node','environment',`缺少节点：${cls}`);
    const models:Record<keyof ModelFiles,string[]>={unet:[...new Set(loaders.flatMap(cls=>nodeInfo[cls]?this.modelFiles(nodeInfo,cls,'unet_name','unet'):[]))],clip:this.modelFiles(nodeInfo,'CLIPLoader','clip_name','clip'),vae:this.modelFiles(nodeInfo,'VAELoader','vae_name','vae')};
    const names=nodeInfo.TextEncodeQwenImage21.input?.required?.images?.[1]?.template?.names;
    if(!names?.includes('image_1')||!names?.includes('image_3'))throw new DiagnosticError('incompatible-api','environment','多参考图节点字段不匹配');
    return {stats,nodeInfo,models};
  }
  async check(outputDepth:8|16=8):Promise<{stats:unknown;nodeInfo:Record<string,any>}> {
    const result=await this.inspect(outputDepth);
    const loader=diffusionLoader(this.models.unet);
    if(!result.nodeInfo[loader])throw new DiagnosticError('missing-node','environment',`缺少节点：${loader}`);
    for(const key of ['unet','clip','vae'] as const)if(!(key==='unet'?this.modelFiles(result.nodeInfo,loader,'unet_name',key):result.models[key]).includes(this.models[key]))throw new DiagnosticError('missing-model','environment',`缺少模型 ${key}：${this.models[key]}；请在模型配置中扫描并选择文件`);
    return result;
  }
  async upload(bytes:Uint8Array,name:string):Promise<string> {
    if(!/^[\w-]+\.png$/.test(name))throw new Error('输入文件名必须是任务 ID PNG');
    const boundary=`psai-${uuid()}`;
    const ascii=(s:string)=>Uint8Array.from(s,c=>c.charCodeAt(0));
    const head=ascii(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="${name}"\r\nContent-Type: image/png\r\n\r\n`);
    const tail=ascii(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="subfolder"\r\n\r\nps-ai\r\n--${boundary}\r\nContent-Disposition: form-data; name="overwrite"\r\n\r\nfalse\r\n--${boundary}--\r\n`);
    const data=new Uint8Array(head.length+bytes.length+tail.length);data.set(head);data.set(bytes,head.length);data.set(tail,head.length+bytes.length);
    const result=await this.request('/upload/image',{method:'POST',headers:{'Content-Type':`multipart/form-data; boundary=${boundary}`},body:data.buffer});
    if(result?.name!==name||result.subfolder!=='ps-ai'||result.type!==undefined&&result.type!=='input')throw new DiagnosticError('incompatible-api','inference','上传返回的文件与本任务不匹配，已停止提交');
    return 'ps-ai/'+name;
  }
  async submit(graph:Graph,promptId:string,clientId:string):Promise<string> {
    this.validateId(promptId);this.validateId(clientId);
    // This local server accepts caller-assigned UUIDs. Never retry this POST.
    const result=await this.json('/prompt',{prompt:graph,prompt_id:promptId,client_id:clientId});
    if(result.prompt_id!==promptId)throw new Error('服务返回了不同任务 ID，请保留记录并检查版本');
    return result.prompt_id;
  }
  async submitJob(record:JobRecord):Promise<string>{return this.submit(record.graph,record.id,record.clientId);}
  private validateId(id:string):void {if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id))throw new Error('任务 ID 无效');}
  async status(id:string):Promise<Status> {
    this.validateId(id);const history=await this.json(`/history/${id}`);const own=history[id];
    if(own) {
      const messages=Array.isArray(own.status?.messages)?own.status.messages:[];
      if(messages.some((m:any)=>Array.isArray(m)&&m[0]==='execution_interrupted'))return {state:'cancelled'};
      if(own.status?.status_str==='error')return {state:'failed',code:backendFailureCode(messages)};
      const images=own.outputs?.['8']?.images;
      if(own.status?.completed&&Array.isArray(images)&&images.length===1){
        try{return {state:'ready',images:[outputDescriptor(images[0])]};}
        catch{return {state:'failed',code:'invalid-output',detail:'输出文件信息无效'};}
      }
      if(own.status?.completed)return {state:'failed',code:'invalid-output',detail:'任务完成但节点 8 没有输出'};
    }
    const queue=await this.json('/queue');
    if(queue.queue_running?.some((item:any[])=>item[1]===id))return {state:'running'};
    if(queue.queue_pending?.some((item:any[])=>item[1]===id))return {state:'queued'};
    return {state:'unknown'};
  }
  async output(file:OutputFile):Promise<Uint8Array> {
    file=outputDescriptor(file);
    const path=`/view?filename=${encodeURIComponent(file.filename)}&subfolder=${encodeURIComponent(file.subfolder)}&type=output`;
    return this.request(path,undefined,true);
  }
  async cancel(id:string):Promise<boolean> {
    this.validateId(id);
    // Verified in the installed server.py: atomic matching of the running ID.
    // No fallback to the legacy racy global/targeted interrupt endpoint.
    const result=await this.json(`/api/jobs/${id}/cancel`,{});
    if(typeof result.cancelled!=='boolean')throw new Error('服务没有返回取消确认，保留任务 ID');
    return result.cancelled;
  }
  watch(clientId:string,promptId:string,update:(value:number,max:number)=>void):()=>void {
    this.validateId(clientId);this.validateId(promptId);
    if(typeof WebSocket!=='function')return ()=>{};
    let ws:WebSocket;
    try{ws=new WebSocket(this.base.replace(/^http/,'ws')+`/ws?clientId=${clientId}`);}catch{return ()=>{};}
    ws.onmessage=event=>{if(typeof event.data!=='string')return;try{const m=JSON.parse(event.data);if(m.type==='progress'&&m.data.prompt_id===promptId)update(m.data.value,m.data.max);}catch{/* polling remains authoritative */}};
    ws.onerror=()=>{};return ()=>{ws.onmessage=null;try{ws.close();}catch{/* Polling remains authoritative. */}};
  }
}
