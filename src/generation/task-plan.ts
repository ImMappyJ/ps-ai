import {editBehavior} from '../features/editing/edit-behavior';
import {supportsEdgeBlend} from '../features/editing/edge-blend';
import type {AssetPlacement} from '../features/assets/asset-placement';
import type {AssetContext,GatewayModel} from '../infrastructure/backends/gateway-protocol';
import type {CaptureOptions} from '../infrastructure/photoshop/photoshop';
import {isBackgroundMode,type Workspace,type OutputKind} from './intent';

export type InputRole='source'|'guide'|'subject'|'placement'|'reference';
export interface TaskOptions {
  workspace:Workspace;
  mode:string;
  destination:'selection'|'document';
  backend:'comfyui'|'gateway';
  hasReference:boolean;
  context?:AssetContext;
  placement?:AssetPlacement;
  guide:boolean;
  preserveAlpha:boolean;
  alignSubject:boolean;
  matchColor:boolean;
  relightScope?:'selection'|'document';
  blendOutput?:'lighting-layers'|'full-result';
  edgeBlend?:'auto'|number;
}
export interface TaskPlan {
  kind:OutputKind;
  mode:string;
  target:'none'|'selection'|'subject'|'document';
  sendScope:'none'|'region'|'document';
  roles:readonly InputRole[];
  captureOptions:CaptureOptions;
  behavior:ReturnType<typeof editBehavior>;
  context?:AssetContext;
  placement?:AssetPlacement;
}

/** One source of truth for the disclosure, local capture, gateway and ComfyUI.
 * Text-to-selection binds a local target but sends no document pixels. */
export function planTask(options:TaskOptions):TaskPlan {
  const {workspace,mode,context,placement}=options;
  const asset=mode==='effect'||mode==='atmosphere';
  const kind=workspace==='t2i'?'t2i':asset?'asset':'edit';
  const background=isBackgroundMode(mode),blend=mode==='blend',relight=mode==='relight';
  const whole=relight&&options.relightScope==='document';
  if((!!context&&!asset)||(context==='subject-v1')!==!!placement)throw new Error('不支持的素材上下文');
  const behavior=asset?{guide:!!context,preserveAlpha:false,alignSubject:false,matchColor:false}:
    editBehavior(mode,{...options,alignSubject:!relight&&options.alignSubject,matchColor:!relight&&options.matchColor},options.backend);
  const target=kind==='t2i'?(options.destination==='selection'?'selection':'none'):
    asset&&!context?'none':whole?'document':background||blend||placement?'subject':'selection';
  const sendScope=kind==='t2i'||target==='none'?'none':
    whole||background||blend||placement?.scope==='document'?'document':'region';
  const roles:InputRole[]=[];
  if(sendScope!=='none'){
    roles.push('source');
    if(behavior.guide)roles.push(placement?'subject':'guide');
    if(placement)roles.push('placement');
    else if(!asset&&options.hasReference)roles.push('reference');
  }
  let captureOptions:CaptureOptions={};
  if(context)captureOptions={purpose:placement?'subject-asset':'selection-asset',preserveNativeDepth:true,
    ...(placement?{assetPlacement:placement,context:placement.scope==='document'?'document':'selection'}:{})};
  else if(background)captureOptions={context:'document',selection:'subject-background'};
  else if(blend)captureOptions={context:'document',selection:'edit',purpose:'blend-analysis',blendOutput:options.blendOutput,preserveNativeDepth:true};
  else if(relight)captureOptions={selection:whole?'document':'edit',preserveNativeDepth:true};
  else if(supportsEdgeBlend(mode))captureOptions={edgeBlend:options.edgeBlend};
  return {kind,mode,target,sendScope,roles,captureOptions,behavior,context,placement};
}

export function inputSlot(role:InputRole):'source'|'guide'|'reference' {
  return role==='subject'?'guide':role==='placement'?'reference':role;
}

export function modelRestriction(plan:TaskPlan,model:GatewayModel):string|undefined {
  if(!model.operations.includes(plan.kind))return '此平台模型不支持当前模式';
  if(plan.context&&!model.assetContexts?.includes(plan.context))
    return '此平台模型不支持参考当前图片与选区生成透明素材；请明确选择仅文字素材或更换模型';
  if(plan.roles.length>model.maxInputImages)return '输入图片数量超过模型限制，请减少参考图或切换模型';
}
