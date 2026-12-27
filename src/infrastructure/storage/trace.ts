import {isDiagnosticCode} from '../../diagnostics/diagnostics';

export interface TraceMetrics {
  operationId?:string;snapshotId?:string;documentId?:number;
  width?:number;height?:number;analysisWidth?:number;analysisHeight?:number;depth?:number;
  durationMs?:number;modalMs?:number;estimatedBytes?:number;discardedPreviews?:number;listeners?:number;
}
export interface TraceEvent {at:string;stage:string;taskId?:string;metrics?:TraceMetrics}
const idPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fields=['documentId','width','height','analysisWidth','analysisHeight','depth','durationMs',
  'modalMs','estimatedBytes','discardedPreviews','listeners'] as const;
function traceMetrics(metrics:TraceMetrics):TraceMetrics {
  const clean:TraceMetrics={};
  if(typeof metrics.operationId==='string'&&/^operation-[0-9]{1,16}$/.test(metrics.operationId))clean.operationId=metrics.operationId;
  if(typeof metrics.snapshotId==='string'&&idPattern.test(metrics.snapshotId))clean.snapshotId=metrics.snapshotId;
  for(const key of fields){
    const value=metrics[key];
    if(typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<=Number.MAX_SAFE_INTEGER)clean[key]=value;
  }
  return clean;
}

const stages=new Set([
  'panel.local-ready','generate.start','task.submit','task.wait','task.detach','candidate.apply.complete',
  'candidate.download','candidate.preview','candidate.ready','candidate.reference','capture.start','capture.complete',
  'capture.selection.read','capture.selection.disposed','capture.pixels.read','capture.pixels.getData','capture.pixels.disposed',
  'apply.start','apply.putPixels','apply.clip.create','apply.disposed','apply.mask.create','apply.mask.put',
  'apply.edit.start','apply.edit.putPixels','apply.edit.mask.put','apply.layers.start','apply.layers.source.read',
  'apply.layers.disposed','relight.source-notifications.unavailable','relight.capture.complete','operation.complete'
]);
function knownStage(stage:string):boolean{
  return stages.has(stage)||/^stage-\d{1,8}$/.test(stage)||
    /^operation\.(generate|recover|capture|restore-selection|apply|connect|panel-initialize)\.complete\.(connection|environment|capture|inference|output|lighting-extraction|apply)$/.test(stage)||
    /^(blend|relight)\.extraction\.failed\.(structure-mismatch|unsupported-boundary|local-validation)$/.test(stage)||
    stage.startsWith('operation.error.')&&isDiagnosticCode(stage.slice('operation.error.'.length));
}

/** Validate both new and persisted entries. Rebuilding the shape prevents an
 * older plugin or a damaged log from passing arbitrary properties to exports. */
export function traceEvent(input:unknown):TraceEvent|undefined{
  if(!input||typeof input!=='object')return;
  const {at,stage,taskId,metrics}=input as TraceEvent;
  if(typeof at!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(at)||
      typeof stage!=='string'||stage.length>96||!knownStage(stage))return;
  return {at,stage,...(typeof taskId==='string'&&idPattern.test(taskId)?{taskId}:{}),
    ...(metrics&&typeof metrics==='object'?{metrics:traceMetrics(metrics)}:{})};
}
export function traceEvents(log:unknown):TraceEvent[]{
  const events=(log as any)?.events;
  if(!Array.isArray(events))return [];
  return events.slice(-80).map(traceEvent).filter((event):event is TraceEvent=>!!event);
}
