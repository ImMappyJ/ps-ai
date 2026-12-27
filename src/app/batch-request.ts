import {DiagnosticError} from '../diagnostics/diagnostics';
import {compileRelightScene,type RelightCapabilities} from '../features/relight/relight-scene';
import type {FrozenRelightSubmission} from '../features/relight/relight-session';
import {intent,type Intent} from '../generation/intent';
import {modelRestriction} from '../generation/task-plan';
import {buildGraph} from '../generation/workflow';
import {uuid} from '../infrastructure/backends/client';
import {t} from '../localization/i18n';
import type {Batch} from './generation-batch';

/** Values are read once, before the first await. The editor can keep rendering
 * without becoming the source of truth for an in-flight batch. */
export type BatchDraft=Omit<Batch,'request'|'gateway'|'captured'|'relight'>&{
  count:number;
  baseSeed:number;
  frozenRelight?:FrozenRelightSubmission;
};

export function validateDraft(draft:BatchDraft):Intent{
  const {settings,workspace,plan,usage,reference,count,baseSeed,steps,resolution,depth}=draft;
  const {mode,kind,behavior,context}=plan;
  const gateway=settings.backend==='gateway';
  const request=intent(workspace,mode,draft.frozenRelight?'Structured relighting':draft.userPrompt,!!reference,
    behavior.guide,usage,gateway?'semantic':'images',false,context);
  if(kind==='asset')request.prompt+=draft.assetPreset==='atmosphere'?
    ' 素材类型：光效与氛围，保留柔和渐变和自然半透明。':' 素材类型：物体与粒子，保留独立物体轮廓和自然边缘。';
  if(!Number.isInteger(count)||count<1||count>4)throw new Error(t('候选数量须为 1–4'));
  if(!gateway)buildGraph({requestId:uuid(),prompt:request.prompt,seed:baseSeed+count-1,steps,resolution,
    models:settings.models,outputDepth:depth});
  if(request.kind==='edit'&&draft.destination!=='selection')throw new Error(t('编辑补丁需要捕获来源选区'));
  return request;
}

export function resolveBatch(draft:BatchDraft,request:Intent,gateway:Batch['gateway'],warnings:(list:string[])=>boolean){
  const {count,baseSeed,frozenRelight,...fields}=draft;
  const {plan,settings,reference,usage}=fields;
  const model=gateway?.capabilities.models.find(m=>m.id===gateway.model);
  if(gateway&&!model)throw new DiagnosticError('unsupported','environment',t('此平台模型不支持当前模式'));
  if(model){
    const restriction=modelRestriction(plan,model);
    if(restriction)throw new DiagnosticError('unsupported','environment',t(restriction));
    if(model.seedMax!==0&&(!Number.isSafeInteger(baseSeed)||baseSeed<0||baseSeed+count-1>model.seedMax))
      throw new Error(t('平台种子超出范围，请减小种子或候选数量'));
  }
  const batch:Batch={...fields,request,gateway};
  if(frozenRelight){
    const caps:RelightCapabilities={
      provider:gateway?.capabilities.provider??'comfyui',model:gateway?.model??settings.models.unet,
      edit:!model||model.operations.includes('edit'),maxInputImages:model?.maxInputImages??3,
      maskMode:plan.behavior.guide?(gateway?.capabilities.provider==='openai'?'native':'guide'):'none',
      seed:model?.seedMax!==0
    };
    const compilation=compileRelightScene(frozenRelight.scene,caps);
    const acknowledged=warnings(compilation.warnings);
    const conflict=compilation.warnings.some(w=>/Resolve this conflict/.test(w));
    if(conflict&&!acknowledged)throw new Error(t('布光与补充描述存在冲突，请修改或明确确认后生成'));
    const prefix=conflict?'Where additional instructions conflict, follow the structured lighting settings below. Preserve the additional instructions verbatim for nonconflicting details.\n':'';
    batch.request=intent('cosplay','relight',prefix+compilation.prompt,!!reference,plan.behavior.guide,usage,gateway?'semantic':'images',true);
    batch.relight={frozen:frozenRelight,caps,...(conflict?{conflictResolution:'structured-lighting'}:{})};
  }
  return {batch,seed:(index:number)=>model?.seedMax===0?0:baseSeed+index};
}
