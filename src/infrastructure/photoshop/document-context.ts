import {DiagnosticError} from '../../diagnostics/diagnostics';
import {checkDocumentSize} from '../../imaging/budget';
import type {Bounds} from '../../imaging/image';

export type DocumentContext=
  | {state:'empty'|'unavailable'|'unsupported'|'quick-mask'|'oversize'}
  | {state:'ready';documentId:number;width:number;height:number;mode:'RGB'|'Grayscale';depth:8|16;
     selection?:Bounds;layerSelection:boolean};

function layerForSelection(doc:any):any|undefined{
  const layers=doc.activeLayers;
  if(layers?.length!==1||typeof doc.selection?.load!=='function')return;
  const layer=layers[0];
  return Number.isSafeInteger(layer?.id)&&layer.id>0?layer:undefined;
}

/** Read-only, advisory metadata. This never obtains a file handle, creates a
 * working copy or grants capture/apply authority. */
export function inspectDocument(ps:any,whole=false):DocumentContext {
  try{
    if(!ps.app.documents.length)return {state:'empty'};
    const doc=ps.app.activeDocument;
    if(!doc)return {state:'empty'};
    const {width,height}=doc;
    try{checkDocumentSize(width,height);}catch{return {state:'oversize'};}
    if(doc.quickMaskMode)return {state:'quick-mask'};
    const {DocumentMode,BitsPerChannelType}=ps.constants;
    const mode=doc.mode===DocumentMode.RGB?'RGB':doc.mode!==undefined&&doc.mode===DocumentMode.GRAYSCALE?'Grayscale':undefined;
    const depth=doc.bitsPerChannel===BitsPerChannelType.EIGHT?8:doc.bitsPerChannel!==undefined&&doc.bitsPerChannel===BitsPerChannelType.SIXTEEN?16:undefined;
    if(!mode||!depth)return {state:'unsupported'};
    const bounds=whole?undefined:doc.selection.bounds;
    const selection=bounds?{left:Math.max(0,Math.floor(bounds.left)),top:Math.max(0,Math.floor(bounds.top)),
      right:Math.min(width,Math.ceil(bounds.right)),bottom:Math.min(height,Math.ceil(bounds.bottom))}:undefined;
    return {state:'ready',documentId:doc.id,width,height,mode,depth,layerSelection:!whole&&!!layerForSelection(doc),
      ...(selection&&selection.right>selection.left&&selection.bottom>selection.top?{selection}:{})};
  }catch{return {state:'unavailable'};}
}

/** Explicit user action. Load layer transparency via the native Selection DOM.
 * Keep partial alpha and roll back empty selections, cancellation or any error. */
export async function selectLayerPixels(ps:any):Promise<void>{
  const active=inspectDocument(ps);
  if(active.state!=='ready'||!active.layerSelection)
    throw new DiagnosticError('unsupported','capture','请在 Photoshop 中选择一个包含像素的图层');
  const doc=ps.app.activeDocument,layerId=layerForSelection(doc)?.id,historyId=doc.activeHistoryState?.id;
  const priorSelection=JSON.stringify(doc.selection.bounds);
  const changed=()=>new DiagnosticError('source-changed','capture','图层或文档已改变，请重新选择图层');
  function check(context:any,prior:boolean){
    if(context.isCancelled)throw new DiagnosticError('cancelled','capture','已取消建立选区');
    const current=ps.app.documents.length?ps.app.activeDocument:undefined;
    if(!current||current.id!==doc.id||current.quickMaskMode||!Number.isSafeInteger(historyId)||
       !Number.isSafeInteger(layerId)||layerForSelection(current)?.id!==layerId||
       prior&&(current.activeHistoryState?.id!==historyId||JSON.stringify(current.selection.bounds)!==priorSelection))throw changed();
    return current;
  }
  await ps.core.executeAsModal(async(context:any)=>{
    check(context,true);
    const suspension=await context.hostControl.suspendHistory({documentID:doc.id,name:'PS-AI · Layer transparency to selection'});
    let commit=false;
    try{
      const current=check(context,true);
      await current.selection.load(current.activeLayers[0]);
      check(context,false);
      const after=inspectDocument(ps);
      if(after.state!=='ready'||!after.selection)throw new DiagnosticError('selection-required','capture','图层没有可载入的像素，已保留原选区');
      commit=true;
    }finally{await context.hostControl.resumeHistory(suspension,commit);}
  },{commandName:'PS-AI · Layer transparency to selection'});
}

/** Modal actions can move the history cursor without notifying the plugin.
 * Only consult IDs. Reading layers and pixels on a timer is unnecessary. */
export function activeHistoryKey(ps:any):string|undefined{
  try{
    const doc=ps.app.documents.length?ps.app.activeDocument:undefined;
    const history=doc?.activeHistoryState?.id;
    if(Number.isSafeInteger(doc?.id)&&Number.isSafeInteger(history))return doc.id+'/'+history;
  }catch{/* The host may be closing the document. */}
}
