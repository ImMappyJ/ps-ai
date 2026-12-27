import {DiagnosticError} from '../diagnostics/diagnostics';
import {normalizeBaseUrl} from '../infrastructure/config/profile';
import {HttpError} from '../infrastructure/backends/http';
import type {Status} from '../infrastructure/backends/client';import type {Graph} from './workflow';
import type {GenerationRequest} from '../infrastructure/backends/gateway-protocol';
export interface JobRecord {id:string;clientId:string;state:string;graph:Graph;createdAt:string;detail?:string;request?:GenerationRequest;backend?:'comfyui'|'gateway';tracking?:'detached';sourceName?:string;[key:string]:unknown}
export interface JobTransport {readonly backend?:JobRecord['backend'];readonly base?:string;submitJob(record:JobRecord):Promise<string>;status(id:string):Promise<Status>;cancel(id:string):Promise<boolean>}
export interface JobStore {save(record:JobRecord):Promise<void>}
export const PENDING_STATES=['submitting','queued','running','unknown','cancelling'];
/** Detaching is a local choice for unknown outcomes; it never changes remote state. */
export function blocksGeneration(record:JobRecord):boolean {return PENDING_STATES.includes(record.state)&&!(record.state==='unknown'&&record.tracking==='detached');}

/** Old direct ComfyUI records predate configurable origins. Gateway jobs
 * always require a saved URL, even when the active port is the default. */
export function jobOrigin(record:JobRecord):string|undefined{
  if(record.baseUrl===undefined&&(!record.backend||record.backend==='comfyui'))return 'http://localhost:8188';
  try{return normalizeBaseUrl(record.baseUrl);}catch{return;}
}
export function matchesEndpoint(record:JobRecord,base:string,backend:JobRecord['backend']='comfyui'){
  return (record.backend??'comfyui')===backend&&jobOrigin(record)===normalizeBaseUrl(base);
}

export type PollEvent='queued'|'running'|'unknown'|'disconnected'|'cancelling'|'stopping';
export interface FollowJob {
  stopped():boolean;
  progress(phase:PollEvent):void;
  sleep?:()=>Promise<void>;
  now?:()=>number;
}
const waitForPoll=()=>new Promise<void>(resolve=>setTimeout(resolve,2000));
const MAX_UNKNOWN_READS=15;
const MAX_WAIT_MS=60*60*1000;

/** Only explicit creation can cross the POST boundary. Recovery takes a saved
 * record and is limited to status and a single user-requested cancellation. */
export class JobCoordinator {
  constructor(private client:JobTransport,private store:JobStore){}
  private assertEndpoint(record:JobRecord){
    if(record.state==='not-submitted')throw new DiagnosticError('pending-task','inference','没有可恢复的任务');
    if(this.client.base&&!matchesEndpoint(record,this.client.base,this.client.backend??record.backend))
      throw new DiagnosticError('pending-backend','inference','后端配置已改变，请先保存并检查连接');
  }
  async submit(record:JobRecord,beforePost?:()=>void):Promise<void> {
    if(record.state!=='created')throw new DiagnosticError('pending-task','inference','请按原任务 ID 恢复，不要重复提交');
    if(this.client.base){
      if(record.baseUrl===undefined)record.baseUrl=this.client.base;
      this.assertEndpoint(record);
    }
    record.state='submitting';
    await this.store.save(record);
    // A source change or Stop during the durable write still precedes POST.
    try{beforePost?.();}
    catch(error){
      record.state='not-submitted';
      await this.store.save(record);
      throw error;
    }
    try{
      const accepted=await this.client.submitJob(record);
      if(accepted!==record.id)throw new Error('服务返回了不同任务 ID，请保留记录并检查版本');
      record.state='queued';
    }catch(error){
      const status=error instanceof HttpError?error.status:undefined;
      // Timeouts and conflicts can correspond to a request already in flight.
      const rejected=status!==undefined&&status>=400&&status<500&&![408,409,425,499].includes(status);
      record.state=rejected?'failed':'unknown';
      record.detail=status?'HTTP '+status:'提交状态未确认，请按原任务 ID 恢复';
      if(rejected&&error instanceof HttpError){
        await this.store.save(record);
        throw new HttpError(error.status,record.detail,error.code);
      }
    }
    await this.store.save(record);
  }

  async follow(record:JobRecord,control:FollowJob):Promise<Status>{
    this.assertEndpoint(record);
    const now=control.now??Date.now,sleep=control.sleep??waitForPoll,start=now();
    let uncertain=0,sent=false;
    while(now()-start<MAX_WAIT_MS){
      let result:Status|undefined;
      if(control.stopped()&&!sent){
        sent=true;
        control.progress('cancelling');
        result=await this.cancel(record);
        if(result.state==='unknown')throw new DiagnosticError('pending-task','inference','取消未确认，原任务 ID 已保留；请继续恢复或取消，不要重复生成');
      }else{
        try{result=await this.client.status(record.id);}
        catch{/* Only read failures count here. Never retry a write or a local processing error. */}
      }
      if(result?.state==='ready'||result?.state==='failed'||result?.state==='cancelled'){
        record.state=result.state;
        if(result.detail)record.detail=result.detail;else delete record.detail;
        return result;
      }
      if(!result||result.state==='unknown'){
        record.state='unknown';
        if(++uncertain>=MAX_UNKNOWN_READS)throw new DiagnosticError('pending-task','inference',
          result?'未确认任务状态，已保留 ID；请使用“恢复任务”，不要重复提交':'连续无法确认任务状态，已保留 ID；请按原 ID 重试恢复，或明确停止本地跟踪');
        control.progress(result?'unknown':'disconnected');
      }else{
        uncertain=0;
        record.state=sent&&record.state==='cancelling'?'cancelling':result.state;
        control.progress(sent?'stopping':result.state==='running'?'running':'queued');
      }
      await sleep();
    }
    record.state='unknown';
    throw new DiagnosticError('pending-task','inference','等待已超时；任务保留，请按 ID 恢复');
  }

  async cancel(record:JobRecord):Promise<Status> {
    this.assertEndpoint(record);
    record.state='cancelling';await this.store.save(record);
    let acknowledged:boolean,status:Status;
    try {
      acknowledged=await this.client.cancel(record.id);
      status=await this.client.status(record.id);
    }catch(error){
      // Transport failure proves neither cancellation nor a terminal remote state.
      record.state='unknown';await this.store.save(record);throw error;
    }
    if(status.state==='ready'){record.state='ready';record.outputs=status.images;}
    else if(status.state==='failed'||status.state==='cancelled')record.state=status.state;
    else if(acknowledged&&status.state==='unknown'&&record.backend!=='gateway'){record.state='cancelled';status={state:'cancelled'};}
    else {record.state=acknowledged?'cancelling':status.state;record.detail=record.backend==='gateway'&&!acknowledged?'后续候选已停止；当前平台任务继续，完成后保留结果':acknowledged?'已发送指定任务取消，等待终态':'取消未确认；继续保留原任务 ID';}
    if(['ready','failed','cancelled'].includes(record.state))delete record.detail;
    await this.store.save(record);return status;
  }
}
