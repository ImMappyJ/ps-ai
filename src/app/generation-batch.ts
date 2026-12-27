import {blendTaskMetadata} from '../features/blend/blend-session';
import {editModelInput} from '../features/editing/edit-behavior';
import {relightTaskMetadata,type FrozenRelightSubmission} from '../features/relight/relight-session';
import type {RelightCapabilities} from '../features/relight/relight-scene';
import type {Intent,Workspace} from '../generation/intent';
import type {JobRecord} from '../generation/jobs';
import {inputSlot,type InputRole,type TaskPlan} from '../generation/task-plan';
import {buildGraph,templateForDepth} from '../generation/workflow';
import {downsampleSnapshotMask,resampleGray} from '../imaging/budget';
import {encodePng,makeMapping,maskRaster,resize,resizeEditMask,type Raster} from '../imaging/image';
import {encodeNativePixels,validateNativeLightingSource} from '../imaging/native-lighting';
import {GATEWAY_TEMPLATE,validateGeneration,type GatewayCapabilities} from '../infrastructure/backends/gateway-protocol';
import type {BackendSettings} from '../infrastructure/config/profile';
import type {Capture,ReferenceRaster} from '../infrastructure/photoshop/photoshop';
import {preflightEdgeBlendCandidate,preflightEditAnalysisCandidate,preflightSelectionAssetCandidate} from './candidate-preparation';

export interface Batch {
  settings:BackendSettings;
  gateway?:{model:string;capabilities:GatewayCapabilities};
  workspace:Workspace;
  plan:TaskPlan;
  request:Intent;
  userPrompt:string;
  usage:string;
  destination:string;
  assetPreset?:string;
  steps:number;
  resolution:number;
  margin:number;
  depth:8|16;
  captured?:Capture;
  reference?:ReferenceRaster;
  relight?:{frozen:FrozenRelightSubmission;caps:RelightCapabilities;conflictResolution?:'structured-lighting'};
}

type Size={width:number;height:number};
type InputNames=Partial<Record<'source'|'guide'|'reference',string>>;
interface Attempt {
  id:string;
  clientId:string;
  seed:number;
  retainedBytes:number;
  guard():void;
  upload(bytes:Uint8Array,name:string):Promise<string>;
}

/** Construct only the next input. Subject and placement share the wire slots
 * of guide and reference, but never use an imported character reference. */
export function modelInput(role:InputRole,capture:Capture,plan:TaskPlan,size:Size,resolution:number,ref?:ReferenceRaster):Raster{
  const {image,snapshot}=capture,{width,height}=size;
  if(role==='source')return editModelInput(plan.mode,resize(image,width,height));
  if(role==='reference'){
    if(!ref)throw new Error('角色参考辅助需要选择一张参考图');
    const map=makeMapping({left:0,top:0,right:ref.width,bottom:ref.height},resolution);
    return resize(ref,map.width,map.height);
  }
  if(plan.context){
    const {bounds}=snapshot;
    const raw=role==='subject'?capture.selectionMask:snapshot.mask;
    return maskRaster(resampleGray(raw,bounds.right-bounds.left,bounds.bottom-bounds.top,width,height),width,height);
  }
  const gray=snapshot.captureGeometry?downsampleSnapshotMask(snapshot,image.width,image.height):snapshot.mask;
  return maskRaster(resizeEditMask(gray,image.width,image.height,width,height),width,height);
}

export function captureFiles(id:string,captured?:Capture){
  if(!captured)return [];
  const {snapshot,image,nativeLighting}=captured;
  const raw=captured.subjectMask??captured.selectionMask;
  if(!raw)throw new Error('背景历史的蒙版数据缺失或损坏，无法安全重建候选；原始输出已保留');
  const files:Array<{name:string;bytes:()=>Uint8Array}>=[
    {name:id+'-mask.bin',bytes:()=>snapshot.mask},
    {name:id+'-source.png',bytes:()=>encodePng(image)},
    {name:id+'-subject-mask.bin',bytes:()=>raw},
    {name:id+'-protection-mask.bin',bytes:()=>captured.protectionMask}
  ];
  if(snapshot.lightingColor){
    if(!nativeLighting)throw new Error('原 ICC 光影缓存缺失');
    validateNativeLightingSource(nativeLighting,snapshot.lightingColor);
    files.push({name:id+'-lighting-source.bin',bytes:()=>encodeNativePixels(nativeLighting)},
      {name:id+'-lighting-profile.bin',bytes:()=>nativeLighting.profileBytes});
  }
  return files;
}

/** Prepare a single candidate from a frozen batch. No DOM, history mutation or
 * generation POST here. All model/geometry checks precede the first upload. */
export async function prepareSubmission(batch:Batch,attempt:Attempt){
  const {settings,gateway,workspace,request,plan,userPrompt,steps,resolution,depth,margin,usage,
    destination,assetPreset,captured,reference,relight}=batch;
  const {id,clientId,seed,retainedBytes,guard,upload}=attempt;
  const {mode,context,placement,behavior,roles}=plan;
  const snapshot=captured?.snapshot;
  if(request.kind!==plan.kind||!!snapshot!==(plan.target!=='none')||
     (request.kind==='asset'&&request.assetContext!==context)||
     (request.kind==='edit'&&roles.includes('reference')!==!!reference))throw new Error('任务输入与捕获范围不一致，请重新预览');
  guard();
  const mapping=roles.length?makeMapping(snapshot!.bounds,resolution):undefined;
  const modelSize=mapping?{width:mapping.width,height:mapping.height}:undefined;
  const names:InputNames={};
  for(const role of roles){
    const slot=inputSlot(role);
    names[slot]=id+'-'+slot+'.png';
  }
  const generation=gateway?validateGeneration({
    model:gateway.model,kind:request.kind,mode,prompt:request.prompt,seed,
    ...(modelSize??{width:resolution,height:resolution}),outputDepth:depth,
    ...(context?{assetContext:context}:{}),...names
  },gateway.capabilities):undefined;
  const blend=plan.captureOptions.blendOutput?blendTaskMetadata(captured!,id,plan.captureOptions.blendOutput):undefined;
  const params={
    workspace,mode,steps,resolution,seed,outputDepth:depth,...behavior,margin,usage,destination,
    outputKind:request.kind,modelSize,
    ...(snapshot?.edgeBlend?{edgeBlend:snapshot.edgeBlend.radius}:{}),
    ...(context?{assetContext:context}:{}),...(placement?{assetPlacement:placement}:{}),
    ...(assetPreset?{assetPreset}:{}),
    ...(roles.includes('reference')&&reference?.colorReason==='assumed-srgb'?{referenceColorReason:reference.colorReason}:{})
  };
  const record:JobRecord={
    id,clientId,baseUrl:settings.baseUrl,state:'created',createdAt:new Date().toISOString(),graph:{},
    template:generation?GATEWAY_TEMPLATE:templateForDepth(depth),userPrompt,params,
    ...(generation?{backend:'gateway' as const,request:generation,providerModel:generation.model}:{models:{...settings.models}}),
    ...(blend?{blend}:{}),...(captured?.documentName?{sourceName:captured.documentName}:{})
  };
  if(snapshot){
    const {mask,...metadata}=snapshot;
    record.snapshot=metadata;
    record.selectionRange={version:'native-v1',scope:relight?.frozen.scope??'selection'};
    const preflight=context?preflightSelectionAssetCandidate:snapshot.edgeBlend?preflightEdgeBlendCandidate:
      snapshot.captureGeometry?.kind==='edit-analysis'||snapshot.captureGeometry?.kind==='blend-analysis'?preflightEditAnalysisCandidate:undefined;
    preflight?.({...record,snapshot},retainedBytes);
  }
  if(relight)record.relight={
    ...relightTaskMetadata(relight.frozen,id,relight.caps,modelSize!,depth,seed),
    ...(relight.conflictResolution?{conflictResolution:relight.conflictResolution}:{})
  };
  const files=captureFiles(id,captured);
  const uploaded:InputNames={};
  for(const role of roles){
    const slot=inputSlot(role);
    const bytes=encodePng(modelInput(role,captured!,plan,modelSize!,resolution,reference));
    guard();
    uploaded[slot]=await upload(bytes,names[slot]!);
    guard();
  }
  if(!generation)record.graph=buildGraph({
    requestId:id,prompt:request.prompt,seed,steps,resolution,...uploaded,models:settings.models,outputDepth:depth
  });
  return {record,files};
}
