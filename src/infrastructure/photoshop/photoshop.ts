import {mask16,readSelectionPlane} from '../../imaging/selection-plane';
import {Bounds,Raster,checkSize,expandPixels,effectiveMask,resize,convertDepth,rasterDepth,rasterMax} from '../../imaging/image';
import {retainSourceAlpha,backgroundEditMask,prepareBackgroundCandidate} from '../../imaging/composite';
import {requireSourceProfile,hasSourceProfile} from '../../imaging/color';
import type {SourceColorReader,SourceColorReason,SavedSourceColor} from './source-color';
import {DiagnosticError} from '../../diagnostics/diagnostics';
import {IMAGE_BUDGETS,ImageBudgetError,checkDocumentSize,planRelightMemory,planNativeCaptureMemory,planEditAnalysisMemory,planEditApplyMemory,imageStrips,mapCaptureRaster,downsampleSnapshotMask} from '../../imaging/budget';
import {sampleEditStrip,nativeMaskStrip} from '../../imaging/native-edit';
import {validateRelightLayerFields,renderRelightLayerStrip,type RelightLayerFields} from '../../features/relight/relight-layers';
import {sha256} from '@noble/hashes/sha2.js';
import {planBlendMemory} from '../../imaging/blend-budget';
import {planEdgeBlendCapture} from '../../imaging/edge-blend-budget';
import {edgeBlendMask,automaticEdgeRadius,MAX_EDGE_RADIUS,type EdgeBlend} from '../../features/editing/edge-blend';
import {assetPlacementMask,validateAssetPlacement,type AssetPlacement} from '../../features/assets/asset-placement';
import type {AssetContext} from '../backends/gateway-protocol';
import {nativeLightingIdentity,colorHash,type NativeLightingSource,type NativeLightingIdentity} from '../../imaging/native-lighting';
import type {PhotoshopLightingColor} from './lighting-color';
export interface Snapshot {lightingColor?:NativeLightingIdentity;lightingOpaqueScope?:boolean;documentId:number;width:number;height:number;profile:string;mode:string;depth:unknown;nativeDepth?:8|16;historyId:number;sessionId:string;bounds:Bounds;mask:Uint8Array;sourceHash:string;sourceLayerIds?:number[];clipBaseLayerId?:number;requiresClipping?:boolean;colorReason?:SourceColorReason;backgroundComposite?:'subject-background-v1';blendOpaqueScope?:boolean;edgeBlend?:EdgeBlend;captureGeometry?:{kind:'relight-analysis'|'edit-analysis'|'blend-analysis';width:number;height:number}}
export interface Capture {selectionState?:string;nativeLighting?:NativeLightingSource;snapshot:Snapshot;image:Raster;selectionMask:Uint8Array;protectionMask:Uint8Array;subjectMask?:Uint8Array;workingCopyOf?:number;documentName?:string}
export interface ReferenceRaster extends Raster {colorReason?:'assumed-srgb'}
export interface CaptureOptions {context?:'selection'|'document';selection?:'edit'|'subject-background'|'document';preserveNativeDepth?:boolean;purpose?:'relight-analysis'|'blend-analysis'|'selection-asset'|'subject-asset';blendOutput?:'lighting-layers'|'full-result';assetPlacement?:AssetPlacement;analysisResolution?:number;retainedBytes?:number;edgeBlend?:number|'auto'}
export interface EditAnalysisApplyOptions {preserveAlpha:boolean;assetContext?:AssetContext;subjectMask?:Uint8Array;protectionMask?:Uint8Array;signal?:AbortSignal;onProgress?:(done:number,total:number)=>void;retainedBytes?:number}
export interface Protection {documentId:number;width:number;height:number;bounds:Bounds;mask:Uint8Array;sessionId:string}
/** Geometry only: restoring it grants no permission to apply an old candidate. */
export interface SelectionRange {documentId:number;sessionId:string;width:number;height:number;mode:string;depth:unknown;bounds:Bounds;mask:Uint8Array}
interface ColorCopyProvenance {sessionId:string;workingCopyOf:number;origin:string;colorReason:SourceColorReason;colorState:string}
export class PhotoshopAdapter {
  private applications=new Map<string,{documentId:number;historyId:number;layerId:number;sourceIdentity:string}>();
  private sourceProofs=new Map<string,{key:string;state:string;historyId:number}>();
  private maskKeys=new WeakMap<Uint8Array,number>();
  private colorCopies=new Map<number,ColorCopyProvenance>();
  constructor(public ps:any,public sessionId:string,private checkpoint:(stage:string)=>Promise<void>=async()=>{},private readSourceColor:SourceColorReader=async()=>undefined,public lightingColor?:PhotoshopLightingColor){}
  private activeDocument():any {return this.ps.app.documents.length?this.ps.app.activeDocument:undefined;}
  private async deleteOwnedOutput(layer:any):Promise<void> {
    // Photoshop can delete just the group wrapper and promote its children.
    // Call only for the source/history-validated owned output, inside the
    // writer's suspended history so any failure restores the complete tree.
    for(const child of Array.from((layer.layers??[]) as any[]))await this.deleteOwnedOutput(child);
    await layer.delete();
  }
  private profiled(doc:any):boolean {return hasSourceProfile(doc,this.ps.constants.ColorProfileType?.NONE);}
  private sourceState(doc:any,profileName=doc.colorProfileName):string {return JSON.stringify([doc.id,doc.width,doc.height,doc.mode,doc.bitsPerChannel,profileName,doc.colorProfileType,doc.activeHistoryState.id,doc.path,doc.saved,doc.quickMaskMode]);}
  /** Bind a requested capture across local history and capability checks.
   * The actual native capture still performs its own in-modal revalidation. */
  guardRequestedCapture(documentId:number):()=>void {
    const state=()=>{
      const doc=this.activeDocument();
      if(!doc||doc.id!==documentId)return;
      return this.sourceState(doc)+'|'+JSON.stringify(doc.selection.bounds);
    };
    const expected=state();
    return ()=>{
      if(!expected||expected!==state())
        throw new DiagnosticError('source-changed','capture','来源文档或选区已改变，已停止提交，请重新预览');
    };
  }
  private async savedColor(doc:any,file?:any,allowAssumed=false):Promise<Pick<SavedSourceColor,'reason'>|undefined> {
    // Photoshop has already applied any opening policy/conversion to a tagged
    // document. A stale disk declaration must never reinterpret those pixels.
    if(this.profiled(doc))return;
    if(allowAssumed&&this.colorRecoveryAvailability(doc.id)==='available')requireSourceProfile(doc,this.ps.constants.ColorProfileType?.NONE);
    const color=await this.readSourceColor(doc,file);
    const depth=doc.bitsPerChannel===this.ps.constants.BitsPerChannelType.SIXTEEN?16:8;
    if(color?.kind!=='srgb'||color.width!==doc.width||color.height!==doc.height||color.depth!==depth||doc.mode!==this.ps.constants.DocumentMode.RGB){
      if(allowAssumed&&doc.mode===this.ps.constants.DocumentMode.RGB&&[this.ps.constants.BitsPerChannelType.EIGHT,this.ps.constants.BitsPerChannelType.SIXTEEN].includes(doc.bitsPerChannel))return {reason:'assumed-srgb'};
      requireSourceProfile(doc,this.ps.constants.ColorProfileType?.NONE);
    }
    return color;
  }
  private capturedColorReason(doc:any):SourceColorReason|undefined {
    this.pruneColorCopies();
    const proof=this.colorCopies.get(doc.id);
    if(!proof||!this.profiled(doc)||doc.colorProfileName!=='sRGB IEC61966-2.1'||doc.mode!==this.ps.constants.DocumentMode.RGB||![this.ps.constants.BitsPerChannelType.EIGHT,this.ps.constants.BitsPerChannelType.SIXTEEN].includes(doc.bitsPerChannel))return;
    if(proof.colorState!==JSON.stringify([doc.width,doc.height,doc.mode,doc.bitsPerChannel,doc.colorProfileName,doc.colorProfileType])||!Number.isSafeInteger(doc.activeHistoryState?.id)||doc.activeHistoryState.id<=0)return;
    return proof.colorReason;
  }
  private colorOrigin(doc:any):string|undefined {
    // Use scalar native identities, never DOM wrapper identity or historyStates
    // length: inactive native collections can expose trailing undefined IDs.
    if(this.profiled(doc)||doc.path!==undefined&&doc.path!==null&&doc.path!==''||doc.quickMaskMode||doc.mode!==this.ps.constants.DocumentMode.RGB||![this.ps.constants.BitsPerChannelType.EIGHT,this.ps.constants.BitsPerChannelType.SIXTEEN].includes(doc.bitsPerChannel)||!Number.isSafeInteger(doc.activeHistoryState?.id)||doc.activeHistoryState.id<=0)return;
    try {
      checkDocumentSize(doc.width,doc.height);
      let count=0;const seen=new Set<number>();
      const identities=(layers:any,depth=0):unknown[]=>Array.from(layers as any[]).map(layer=>{
        if(depth>64||++count>10000||!Number.isSafeInteger(layer.id)||layer.id<=0||seen.has(layer.id))throw new Error('Invalid layer identity');
        seen.add(layer.id);return [layer.id,layer.layers?identities(layer.layers,depth+1):null];
      });
      // With an explicit native NONE type, the display name is not an ICC and
      // can retain the assigned name after Undo. Canonicalize only this field
      // in the session-origin comparison; capture/apply state stays exact.
      const none=this.ps.constants.ColorProfileType?.NONE;
      return JSON.stringify([this.sourceState(doc,none!==undefined&&doc.colorProfileType===none?'':doc.colorProfileName),identities(doc.layers)]);
    }catch{return;}
  }
  private pruneColorCopies():void {
    const live=new Set(Array.from(this.ps.app.documents as any[]).map(doc=>doc.id));
    for(const [id,record] of this.colorCopies)if(!live.has(id)||record.sessionId!==this.sessionId)this.colorCopies.delete(id);
  }
  private rememberColorCopy(doc:any,workingCopyOf:number,origin:string|undefined,colorReason:SourceColorReason|undefined):void {
    this.pruneColorCopies();
    if(!origin||!['webp-default','png-srgb','assumed-srgb'].includes(colorReason??''))return;
    this.colorCopies.set(doc.id,{sessionId:this.sessionId,workingCopyOf,origin,colorReason:colorReason!,colorState:JSON.stringify([doc.width,doc.height,doc.mode,doc.bitsPerChannel,doc.colorProfileName,doc.colorProfileType])});
    while(this.colorCopies.size>32)this.colorCopies.delete(this.colorCopies.keys().next().value!);
  }
  /** Session proof only; this observation grants no candidate apply permission. */
  colorRecoveryAvailability(documentId:number):'available'|'not-needed'|'unavailable' {
    this.pruneColorCopies();
    const doc=Array.from(this.ps.app.documents as any[]).find(doc=>doc.id===documentId);
    if(!doc)return 'unavailable';
    if(this.profiled(doc))return 'not-needed';
    const proof=this.colorCopies.get(documentId);
    return proof&&this.colorOrigin(doc)===proof.origin?'available':'unavailable';
  }
  /** Explicitly duplicate the proven undone origin, retaining its entire redo branch. */
  async createRecoveredColorCopy(documentId:number):Promise<{documentId:number;workingCopyOf:number;colorReason:SourceColorReason}> {
    const unavailable=()=>new Error('当前来源没有可验证的会话色彩恢复记录；请在副本中指定正确配置文件');
    if(this.colorRecoveryAvailability(documentId)!=='available')throw unavailable();
    const proof=this.colorCopies.get(documentId)!;
    return this.ps.core.executeAsModal(async(context:any)=>{
      const previous=this.activeDocument();let copy:any,origin:string|undefined,keep=false,unregistered=false;
      const check=()=>{if(context.isCancelled)throw new DiagnosticError('cancelled','capture','色彩副本恢复已取消');};
      try {
        check();
        if(this.colorRecoveryAvailability(documentId)!=='available'||this.colorCopies.get(documentId)!==proof)throw unavailable();
        const doc=Array.from(this.ps.app.documents as any[]).find(doc=>doc.id===documentId)!;
        copy=await this.colorCopy(doc,context,value=>{origin=value;});check();
        // Recheck the old source after asynchronous duplication/assignment. All
        // assignment/history writes belong exclusively to the newly created copy.
        if(!origin||this.colorRecoveryAvailability(documentId)!=='available')throw unavailable();
        requireSourceProfile(copy,this.ps.constants.ColorProfileType?.NONE);
        await context.hostControl.unregisterAutoCloseDocument(copy.id);unregistered=true;check();
        this.ps.app.activeDocument=copy;
        this.rememberColorCopy(copy,documentId,origin,proof.colorReason);keep=true;
        return {documentId:copy.id,workingCopyOf:documentId,colorReason:proof.colorReason};
      }finally{
        try{if(copy&&!keep){
          this.colorCopies.delete(copy.id);
          try{await copy.closeWithoutSaving();}
          catch(error){
            // Cancellation can arrive just after successful unregister. If the
            // explicit close then fails, restore the host's cleanup fallback.
            if(unregistered)await context.hostControl.registerAutoCloseDocument(copy.id);
            throw error;
          }
          if(!unregistered)await context.hostControl.unregisterAutoCloseDocument(copy.id);
        }}
        finally{if(!keep&&previous&&Array.from(this.ps.app.documents as any[]).some(doc=>doc.id===previous.id))this.ps.app.activeDocument=previous;}
      }
    },{commandName:'PS-AI 创建已恢复色彩的副本'});
  }
  private async colorCopy(doc:any,context:any,onOrigin?:(origin:string|undefined)=>void):Promise<any> {
    const copy=await doc.duplicate(`${doc.name||'PS-AI'} — sRGB`,false);
    if(!copy||copy.id===doc.id)throw new Error('工作副本的 sRGB 配置失败');
    let suspension:any,pending=false;
    try {
      await context.hostControl.registerAutoCloseDocument(copy.id);
      onOrigin?.(this.colorOrigin(copy));
      if(context.isCancelled)throw new DiagnosticError('cancelled','capture','色彩副本创建已取消');
      // Commit the assignment as the duplicate's own history baseline. A live
      // profile setter alone can leave the previous, untagged history state as
      // the target of Undo after the first candidate application.
      suspension=await context.hostControl.suspendHistory({documentID:copy.id,name:'ps-ai 工作副本色彩空间'});pending=true;
      copy.colorProfileName='sRGB IEC61966-2.1';
      requireSourceProfile(copy,this.ps.constants.ColorProfileType?.NONE);
      if(copy.colorProfileName!=='sRGB IEC61966-2.1')throw new Error('工作副本的 sRGB 配置失败');
      await context.hostControl.resumeHistory(suspension,true);pending=false;
      requireSourceProfile(copy,this.ps.constants.ColorProfileType?.NONE);
      return copy;
    }catch(error){try{if(pending)await context.hostControl.resumeHistory(suspension,false);}finally{try{await copy.closeWithoutSaving();await context.hostControl.unregisterAutoCloseDocument(copy.id);}finally{this.ps.app.activeDocument=doc;}}throw error;}
  }
  private async rgbData(data:any,depth:8|16=8,nativeProfile?:string):Promise<Raster> {
    if(nativeProfile&&(data?.componentSize!==depth||data?.colorSpace!=='RGB'||data?.colorProfile!==nativeProfile))throw new DiagnosticError('unsupported','capture','原生 ICC 像素的色彩空间、配置文件或位深不符，已停止读取');
    if(!data||![8,16].includes(data.componentSize)||(data.components!==3&&data.components!==4))throw new Error('没有返回 RGB / RGBA 8/16-bit 数据');
    const values=await data.getData({chunky:true,fullRange:true}),max=data.componentSize===16?65535:255;
    if(nativeProfile&&Object.prototype.toString.call(values)!==(depth===16?'[object Uint16Array]':'[object Uint8Array]'))throw new DiagnosticError('unsupported','capture','原生 ICC 像素缓冲区类型不符，已停止读取');
    if(values.length!==data.width*data.height*data.components)throw new Error('RGB 像素缓冲区尺寸不符');
    if(data.components===4&&data.componentSize===depth&&Object.prototype.toString.call(values)===(depth===16?'[object Uint16Array]':'[object Uint8Array]'))return {width:data.width,height:data.height,rgba:depth===16?new Uint16Array(values):new Uint8Array(values)};
    const target=depth===16?65535:255;
    const rgba=depth===16?new Uint16Array(data.width*data.height*4):new Uint8Array(data.width*data.height*4);
    for(let i=0;i<data.width*data.height;i++){for(let c=0;c<3;c++)rgba[i*4+c]=Math.round(Math.min(1,Math.max(0,values[i*data.components+c]/max))*target);rgba[i*4+3]=data.components===4?Math.round(Math.min(1,Math.max(0,values[i*4+3]/max))*target):target;}
    return {width:data.width,height:data.height,rgba};
  }
  async importReference(file:any,retainedBytes=0,options:{assumeSrgb?:boolean}={}):Promise<ReferenceRaster> {
    // UXP can stringify rejections at the modal boundary. Preserve only the
    // actual callback failure, never infer trusted codes from arbitrary strings.
    let failure:{error:unknown}|undefined;
    return this.ps.core.executeAsModal(async(context:any)=>{
      try {
      const previous=this.activeDocument(),existing=new Set(Array.from(this.ps.app.documents as any[]).map((d:any)=>d.id));
      const doc=await this.ps.app.open(file),owned=!existing.has(doc.id);let data:any,copy:any,state:string|undefined,image:ReferenceRaster;
      const cancelled=()=>{if(context.isCancelled)throw new DiagnosticError('cancelled','capture','参考图读取已取消');};
      try {
        if(owned)await context.hostControl.registerAutoCloseDocument(doc.id);
        cancelled();
        checkSize(doc.width,doc.height);
        this.checkDocumentFormat(doc);
        planNativeCaptureMemory(doc.width,doc.height,doc.bitsPerChannel===this.ps.constants.BitsPerChannelType.SIXTEEN?16:8,retainedBytes);
        state=this.sourceState(doc);const color=await this.savedColor(doc,file,options.assumeSrgb===true);
        const check=()=>{cancelled();if(state!==this.sourceState(doc))throw new Error('来源文档尺寸、颜色或内容状态已改变，请重新捕获');};check();
        if(color)copy=await this.colorCopy(doc,context);
        check();
        const source=copy??doc;
        const bounds={left:0,top:0,right:doc.width,bottom:doc.height};
        const result=await this.ps.imaging.getPixels({documentID:source.id,sourceBounds:bounds,colorSpace:'RGB',colorProfile:'sRGB IEC61966-2.1',componentSize:doc.bitsPerChannel===this.ps.constants.BitsPerChannelType.SIXTEEN?16:8,applyAlpha:false});
        data=result.imageData;check();const raster=expandPixels(await this.rgbData(data),result.sourceBounds,bounds,result.level??0);check();
        image={...raster,...(color?.reason==='assumed-srgb'?{colorReason:'assumed-srgb' as const}:{})};
      } finally {
        try{data?.dispose();}finally{
          try{if(copy){await copy.closeWithoutSaving();await context.hostControl.unregisterAutoCloseDocument(copy.id);}}finally{
            try{if(owned){await doc.closeWithoutSaving();await context.hostControl.unregisterAutoCloseDocument(doc.id);}}finally{
              if(previous&&Array.from(this.ps.app.documents as any[]).some((d:any)=>d.id===previous.id))this.ps.app.activeDocument=previous;
            }
          }
        }
      }
      cancelled();
      if(!owned&&(!Array.from(this.ps.app.documents as any[]).some(d=>d.id===doc.id)||state!==this.sourceState(doc)))throw new Error('来源文档尺寸、颜色或内容状态已改变，请重新捕获');
      return image;
      }catch(error){failure={error};throw error;}
    },{commandName:'ps-ai 读取并转换参考图'}).catch((error:unknown)=>{throw failure?failure.error:error;});
  }
  private document():any {
    const doc=this.activeDocument();if(!doc)throw new Error('请先打开 Photoshop 文档');
    checkDocumentSize(doc.width,doc.height);
    this.checkDocumentFormat(doc);
    if(doc.quickMaskMode)throw new Error('请先退出快速蒙版模式');
    return doc;
  }
  private checkDocumentFormat(doc:any):void {
    const modes=[this.ps.constants.DocumentMode.RGB,this.ps.constants.DocumentMode.GRAYSCALE].filter(v=>v!==undefined);
    const depths=[this.ps.constants.BitsPerChannelType.EIGHT,this.ps.constants.BitsPerChannelType.SIXTEEN].filter(v=>v!==undefined);
    if(!modes.includes(doc.mode)||!depths.includes(doc.bitsPerChannel))throw new Error('支持 RGB / 灰度 8/16-bit；其他模式请先在副本中转换为 RGB，原文档不会自动转换');
  }
  private bounds(doc:any,analysis=false):Bounds {
    const b=doc.selection.bounds;if(!b)throw new DiagnosticError('selection-required','capture','请先建立编辑选区');
    const bounds={left:Math.max(0,Math.floor(b.left)),top:Math.max(0,Math.floor(b.top)),right:Math.min(doc.width,Math.ceil(b.right)),bottom:Math.min(doc.height,Math.ceil(b.bottom))};
    if(bounds.right<=bounds.left||bounds.bottom<=bounds.top)throw new DiagnosticError('selection-required','capture','选区为空');
    (analysis?checkDocumentSize:checkSize)(bounds.right-bounds.left,bounds.bottom-bounds.top);return bounds;
  }
  private captureBounds(doc:any,margin:number,fullContext:boolean,whole:boolean,analysis=false,edgeBlend=0):Bounds {
    const selection=whole?{left:0,top:0,right:doc.width,bottom:doc.height}:this.bounds(doc,analysis);
    const pad=edgeBlend+Math.max(32,Math.round(Math.min(selection.right-selection.left,selection.bottom-selection.top)*margin));
    const bounds=fullContext?{left:0,top:0,right:doc.width,bottom:doc.height}:{left:Math.max(0,selection.left-pad),top:Math.max(0,selection.top-pad),right:Math.min(doc.width,selection.right+pad),bottom:Math.min(doc.height,selection.bottom+pad)};
    (analysis?checkDocumentSize:checkSize)(bounds.right-bounds.left,bounds.bottom-bounds.top);return bounds;
  }
  private async maskStrips(doc:any,bounds:Bounds,guard:()=>void):Promise<Uint8Array> {
    guard();const selection=this.bounds(doc,true),width=bounds.right-bounds.left,out=new Uint8Array(width*(bounds.bottom-bounds.top));
    for(const strip of imageStrips(bounds)){
      guard();
      // Context is not selected coverage. PS rejects a getSelection request
      // wholly outside its bounding box; untouched output there stays zero.
      // Keep gray values inside the box, including feathers and empty islands.
      const readBounds={left:Math.max(strip.left,selection.left),top:Math.max(strip.top,selection.top),right:Math.min(strip.right,selection.right),bottom:Math.min(strip.bottom,selection.bottom)};
      if(readBounds.right<=readBounds.left||readBounds.bottom<=readBounds.top)continue;
      await this.checkpoint('capture.selection.read');
      const result=await this.ps.imaging.getSelection({documentID:doc.id,sourceBounds:readBounds}),data=result.imageData;
      if(!data)throw new DiagnosticError('selection-required','capture','选区为空');
      try{
        if(data.components!==1||![8,16,32].includes(data.componentSize))throw new Error('选区没有返回可用的灰度数据');
        if(!Number.isSafeInteger(data.width)||!Number.isSafeInteger(data.height)||data.width<1||data.height<1||data.width*data.height>IMAGE_BUDGETS.stripPixels)throw new Error('选区条带尺寸不符');
        const values=await data.getData({chunky:true,fullRange:true}),max=data.componentSize===16?65535:data.componentSize===32?1:255,scale=2**(result.level??0),actual=result.sourceBounds;
        if(!actual||!Object.values(actual).every(Number.isSafeInteger)||actual.right<=actual.left||actual.bottom<=actual.top||!Number.isInteger(result.level??0)||(result.level??0)<0||(result.level??0)>10)throw new Error('选区缓存坐标无效');
        if(values.length!==data.width*data.height||data.width*data.height>IMAGE_BUDGETS.stripPixels)throw new Error('选区条带尺寸不符');
        if(scale===1&&data.componentSize===8&&Object.prototype.toString.call(values)==='[object Uint8Array]'&&data.width===actual.right-actual.left&&data.height===actual.bottom-actual.top){
          const left=Math.max(readBounds.left,actual.left),right=Math.min(readBounds.right,actual.right);
          if(right>left)for(let y=Math.max(readBounds.top,actual.top);y<Math.min(readBounds.bottom,actual.bottom);y++)out.set(values.subarray((y-actual.top)*data.width+left-actual.left,(y-actual.top)*data.width+right-actual.left),(y-bounds.top)*width+left-bounds.left);
          continue;
        }
        for(let y=readBounds.top;y<readBounds.bottom;y++)for(let x=readBounds.left;x<readBounds.right;x++){
          if(x<actual.left*scale||x>=actual.right*scale||y<actual.top*scale||y>=actual.bottom*scale)continue;
          const sx=Math.min(data.width-1,Math.max(0,(x+.5-actual.left*scale)*data.width/((actual.right-actual.left)*scale)-.5)),sy=Math.min(data.height-1,Math.max(0,(y+.5-actual.top*scale)*data.height/((actual.bottom-actual.top)*scale)-.5)),x0=Math.floor(sx),y0=Math.floor(sy),x1=Math.min(data.width-1,x0+1),y1=Math.min(data.height-1,y0+1),fx=sx-x0,fy=sy-y0;
          const value=(values[y0*data.width+x0]*(1-fx)+values[y0*data.width+x1]*fx)*(1-fy)+(values[y1*data.width+x0]*(1-fx)+values[y1*data.width+x1]*fx)*fy;
          out[(y-bounds.top)*width+x-bounds.left]=Math.round(Math.max(0,Math.min(1,value/max))*255);
        }
      }finally{data.dispose();await this.checkpoint('capture.selection.disposed');}guard();
    }
    guard();return out;
  }
  private async mask(documentId:number,bounds:Bounds):Promise<Uint8Array> {
    await this.checkpoint('capture.selection.read');
    const result=await this.ps.imaging.getSelection({documentID:documentId,sourceBounds:bounds});
    if(!result.imageData)throw new DiagnosticError('selection-required','capture','选区为空');
    const data=result.imageData;
    try {
      if(![8,16,32].includes(data.componentSize)||data.components!==1)throw new Error('选区没有返回可用的灰度数据');
      const values=await data.getData({chunky:true,fullRange:true});
      return readSelectionPlane(values,data.componentSize,data.width,data.height,result.sourceBounds,bounds,result.level??0);
    } finally {data.dispose();await this.checkpoint('capture.selection.disposed');}
  }
  private needsClipping(image:Raster,mask:Uint8Array):boolean {
    return mask.some((v,i)=>v>0&&image.rgba[i*4+3]>0&&image.rgba[i*4+3]<rasterMax(image));
  }
  private clippingBase(doc:any,excludeLayerId?:number):any {
    // A top clipping stack may share one base. A separate hidden layer still breaks
    // that stack, so do not skip it or change the user's layer arrangement.
    const layer=Array.from(doc.layers as any[]).find((l:any)=>l.id!==excludeLayerId&&!l.isClippingMask);
    return layer&&layer.visible&&layer.kind===this.ps.constants.LayerKind.NORMAL&&layer.blendMode===this.ps.constants.BlendMode.NORMAL&&layer.opacity===100&&layer.fillOpacity===100?layer:undefined;
  }
  private outsideLayerPixels(layer:any,bounds:Bounds):boolean {
    // Only current capture uses DOM bounds. They cannot prove the extent of a
    // historical layer during apply. Unknown bounds must still reach the API.
    const b=layer.boundsNoEffects;
    if(!b||![b.left,b.top,b.right,b.bottom].every(Number.isFinite)||b.right<b.left||b.bottom<b.top)return false;
    return b.right===b.left||b.bottom===b.top||b.right<=bounds.left||b.left>=bounds.right||b.bottom<=bounds.top||b.top>=bounds.bottom;
  }
  private async captureClippingBase(doc:any,bounds:Bounds,image:Raster,mask:Uint8Array):Promise<number|undefined> {
    if(!this.needsClipping(image,mask))return;
    const base=this.clippingBase(doc);if(!base)return;
    if(this.outsideLayerPixels(base,bounds))return;
    const result=await this.ps.imaging.getPixels({documentID:doc.id,layerID:base.id,sourceBounds:bounds,colorSpace:'RGB',colorProfile:'sRGB IEC61966-2.1',componentSize:doc.bitsPerChannel===this.ps.constants.BitsPerChannelType.SIXTEEN?16:8,applyAlpha:false});
    const data=result.imageData;if(!data)return;
    try {
      const pixels=expandPixels(await this.rgbData(data,rasterDepth(image)),result.sourceBounds,bounds,result.level??0);
      if(mask.every((v,i)=>!v||pixels.rgba[i*4+3]===image.rgba[i*4+3]))return base.id;
    } finally {data.dispose();}
  }
  /** Only a bounded native strip may cross the Imaging API/getData boundary. */
  private async sourceStrip(doc:any,bounds:Bounds,depth:8|16,historyId:number,layerId?:number):Promise<Raster> {
    const result=await this.ps.imaging.getPixels({documentID:doc.id,historyStateID:historyId,...(layerId===undefined?{}:{layerID:layerId}),sourceBounds:bounds,colorSpace:'RGB',colorProfile:'sRGB IEC61966-2.1',componentSize:depth,applyAlpha:false}),data=result.imageData;
    if(!data)throw new Error('来源条带没有可读取像素');
    try{
      const actual=result.sourceBounds;
      if((result.level??0)!==0||![3,4].includes(data.components)||data.componentSize!==depth||!actual||!Object.values(actual).every(Number.isSafeInteger)||actual.right<=actual.left||actual.bottom<=actual.top||data.width!==actual.right-actual.left||data.height!==actual.bottom-actual.top||data.width*data.height>IMAGE_BUDGETS.stripPixels)throw new Error('原生条带尺寸、位深或缓存坐标不符，已停止读取');
      const read=await this.rgbData(data,depth);
      return actual.left===bounds.left&&actual.top===bounds.top&&actual.right===bounds.right&&actual.bottom===bounds.bottom?read:expandPixels(read,actual,bounds,0);
    }finally{data.dispose();}
  }
  private async scanEditSource(doc:any,bounds:Bounds,mask:Uint8Array,guard:()=>void,subjectMask?:Uint8Array,protectionMask?:Uint8Array):Promise<{requiresClipping:boolean;opaqueScope:boolean;clipBaseLayerId?:number;selectionMask?:Uint8Array}> {
    const depth=doc.bitsPerChannel===this.ps.constants.BitsPerChannelType.SIXTEEN?16:8,max=depth===16?65535:255,width=bounds.right-bounds.left,historyId=doc.activeHistoryState.id,base=subjectMask?undefined:this.clippingBase(doc);
    let requiresClipping=false,opaqueScope=true,baseMatches=!!base;const selectionMask=subjectMask?new Uint8Array(mask.length):undefined;
    for(const strip of imageStrips(bounds)){
      guard();const source=await this.sourceStrip(doc,strip,depth,historyId);guard();const start=(strip.top-bounds.top)*width;
      if(subjectMask){
        for(let p=0;p<source.width*source.height;p++){
          const at=start+p,s=subjectMask[at],protection=protectionMask?.[at]??0,partial=source.rgba[p*4+3]<max;
          selectionMask![at]=partial?255:255-s;mask[at]=partial?255-protection:protection?Math.round((255-s)*(255-protection)/255):255-s;
        }
      }else{
        for(let p=0;p<source.width*source.height;p++)if(mask[start+p]){if(source.rgba[p*4+3]<max)opaqueScope=false;if(source.rgba[p*4+3]>0&&source.rgba[p*4+3]<max)requiresClipping=true;}
        // A semitransparent edge can occupy one native pixel which the work
        // grid never samples. Compare every effective source/base alpha.
        // PS rejects layer reads wholly outside boundsNoEffects, even though
        // the composite strip is valid. Capture may continue without a proven
        // base; partial-alpha apply still requires its existing clipping proof.
        if(baseMatches&&this.outsideLayerPixels(base,strip))baseMatches=false;
        if(baseMatches){const pixels=await this.sourceStrip(doc,strip,depth,historyId,base.id);guard();for(let p=0;p<source.width*source.height;p++)if(mask[start+p]&&source.rgba[p*4+3]!==pixels.rgba[p*4+3]){baseMatches=false;break;}}
      }
    }
    return {requiresClipping,opaqueScope,...(requiresClipping&&baseMatches?{clipBaseLayerId:base.id}:{}),...(selectionMask?{selectionMask}:{})};
  }
  async capture(margin=.15,protection?:Protection,expectedDocumentId=this.activeDocument()?.id,outputDepth:8|16=8,options:CaptureOptions={},beforeCommit?:(capture:Capture)=>void):Promise<Capture> {
    if(!Number.isFinite(margin)||margin<0||margin>1)throw new Error('上下文边距无效');
    if(!options||typeof options!=='object'||Array.isArray(options)||Object.keys(options).some(k=>!['context','selection','preserveNativeDepth','purpose','blendOutput','assetPlacement','analysisResolution','retainedBytes','edgeBlend'].includes(k))||options.context!==undefined&&!['selection','document'].includes(options.context)||options.selection!==undefined&&!['edit','subject-background','document'].includes(options.selection)||options.selection==='document'&&options.context==='selection'||options.preserveNativeDepth!==undefined&&typeof options.preserveNativeDepth!=='boolean'||options.purpose!==undefined&&!['relight-analysis','blend-analysis','selection-asset','subject-asset'].includes(options.purpose)||options.blendOutput!==undefined&&(options.purpose!=='blend-analysis'||!['lighting-layers','full-result'].includes(options.blendOutput))||options.purpose==='relight-analysis'&&options.selection==='subject-background'||options.analysisResolution!==undefined&&(!Number.isInteger(options.analysisResolution)||options.analysisResolution<32||options.analysisResolution>2048||options.analysisResolution%32)||options.retainedBytes!==undefined&&(!Number.isSafeInteger(options.retainedBytes)||options.retainedBytes<0)||![8,16].includes(outputDepth))throw new Error('捕获策略无效');
    if(options.edgeBlend!==undefined&&(options.edgeBlend!=='auto'&&(!Number.isInteger(options.edgeBlend)||options.edgeBlend<0||options.edgeBlend>MAX_EDGE_RADIUS)||options.edgeBlend!==0&&(options.purpose!==undefined||options.context==='document'||options.selection!==undefined&&options.selection!=='edit')))throw new Error('捕获策略无效');
    const blend=options.purpose==='blend-analysis',analysis=options.purpose==='relight-analysis'||blend,subjectAsset=options.purpose==='subject-asset',asset=options.purpose==='selection-asset'||subjectAsset;
    if(!subjectAsset&&options.assetPlacement!==undefined)throw new Error('捕获策略无效');
    const placement=subjectAsset?validateAssetPlacement(options.assetPlacement):undefined;
    if(placement&&((options.context==='document')!==(placement.scope==='document')))throw new Error('捕获策略无效');
    if(blend&&(options.selection!==undefined&&options.selection!=='edit'||options.context==='selection'||options.preserveNativeDepth===false))throw new Error('捕获策略无效');
    if(asset&&(options.selection!==undefined&&options.selection!=='edit'||!subjectAsset&&options.context==='document'||options.preserveNativeDepth===false))throw new Error('捕获策略无效');
    const background=options.selection==='subject-background',whole=options.selection==='document',fullContext=blend||background||whole||options.context==='document';
    await this.checkpoint('capture.start');
    const expected=this.document();
    if(expected.id!==expectedDocumentId)throw new Error('活动文档已切换，请在来源文档重新生成');
    // Selection/scope errors must precede asynchronous request-only file access.
    const edgeRadius=options.edgeBlend==='auto'?automaticEdgeRadius(this.bounds(expected,true)):options.edgeBlend??0,edge:EdgeBlend|undefined=edgeRadius?{version:'outward-v2',radius:edgeRadius}:undefined;
    const initialBounds=this.captureBounds(expected,margin,fullContext,whole,true,edgeRadius),nativeDepth=expected.bitsPerChannel===this.ps.constants.BitsPerChannelType.SIXTEEN?16:8;
    const nativeLighting=analysis&&options.blendOutput!=='full-result'&&this.profiled(expected)&&expected.mode===this.ps.constants.DocumentMode.RGB&&!/^sRGB(?: IEC61966-2\.1)?$/i.test(expected.colorProfileName.trim());
    if(nativeLighting&&!this.lightingColor)throw new DiagnosticError('unsupported','capture','原 ICC 光影转换服务不可用，请重新加载插件');
    let memory=blend||nativeLighting?planBlendMemory(initialBounds.right-initialBounds.left,initialBounds.bottom-initialBounds.top,nativeDepth,options.analysisResolution,outputDepth,options.retainedBytes,nativeLighting):analysis?planRelightMemory(initialBounds.right-initialBounds.left,initialBounds.bottom-initialBounds.top,nativeDepth,undefined,options.retainedBytes):undefined,editAnalysis=false;
    if(edge){memory=planEdgeBlendCapture(initialBounds.right-initialBounds.left,initialBounds.bottom-initialBounds.top,nativeDepth,options.analysisResolution,outputDepth,options.retainedBytes,edge.version);editAnalysis=!!memory;}
    else if(!analysis)try{planNativeCaptureMemory(initialBounds.right-initialBounds.left,initialBounds.bottom-initialBounds.top,nativeDepth,options.retainedBytes);}catch(error){if(!(error instanceof ImageBudgetError))throw error;memory=planEditAnalysisMemory(initialBounds.right-initialBounds.left,initialBounds.bottom-initialBounds.top,nativeDepth,options.analysisResolution,options.retainedBytes);editAnalysis=true;}
    const bounded=!!memory;
    const selectionState=whole?undefined:JSON.stringify(expected.selection.bounds);
    const state=this.sourceState(expected),color=await this.savedColor(expected,undefined,true);
    const profileBytes=nativeLighting?await this.lightingColor!.captureProfile(expected.id,options.retainedBytes):undefined;
    const calibration=profileBytes?await this.lightingColor!.calibrate(profileBytes,expected.colorProfileName,nativeDepth):undefined;
    const captured:Capture=await this.ps.core.executeAsModal(async(context:any)=>{
      let doc=this.document();const original=doc;
      if(doc.id!==expectedDocumentId)throw new Error('活动文档已切换，请在来源文档重新生成');
      const bounds=this.captureBounds(doc,margin,fullContext,whole,true,edgeRadius);
      if(state!==this.sourceState(doc))throw new Error('来源文档尺寸、颜色或内容状态已改变，请重新捕获');
      if(!whole&&selectionState!==JSON.stringify(doc.selection.bounds))throw new Error('来源或选区已改变，请重新读取原图；原有布光配置已保留');
      const guard=()=>{if(context.isCancelled)throw new DiagnosticError('cancelled','capture','原图读取已取消');if(state!==this.sourceState(original)||!whole&&selectionState!==JSON.stringify(original.selection.bounds))throw new Error('来源或选区已改变，请重新读取原图；原有布光配置已保留');};
      let mask=whole?new Uint8Array(doc.width*doc.height).fill(255):bounded?await this.maskStrips(doc,bounds,guard):await this.mask(doc.id,bounds);
      if(!mask.some(v=>v>0))throw new DiagnosticError('selection-required','capture','选区为空');
      let selectionMask=mask;const subjectMask=background?mask:undefined,protectionMask=new Uint8Array(mask.length);
      if(protection) {
        if(protection.sessionId!==this.sessionId||protection.documentId!==doc.id||protection.width!==doc.width||protection.height!==doc.height)throw new Error('保护区来源文档已改变，请重新指定');
        {
          const pw=protection.bounds.right-protection.bounds.left,ph=protection.bounds.bottom-protection.bounds.top;
          if(protection.mask.length!==pw*ph)throw new Error('保护区尺寸错误');
          const left=Math.max(bounds.left,protection.bounds.left),right=Math.min(bounds.right,protection.bounds.right),width=bounds.right-bounds.left;
          if(right>left)for(let y=Math.max(bounds.top,protection.bounds.top);y<Math.min(bounds.bottom,protection.bounds.bottom);y++)protectionMask.set(protection.mask.subarray((y-protection.bounds.top)*pw+left-protection.bounds.left,(y-protection.bounds.top)*pw+right-protection.bounds.left),(y-bounds.top)*width+left-bounds.left);
        }
        if(!subjectAsset&&!edge)mask=effectiveMask(mask,protectionMask);
      }
      if(edge)mask=edgeBlendMask(selectionMask,bounds.right-bounds.left,bounds.bottom-bounds.top,edge,protectionMask);
      if(placement)mask=assetPlacementMask(selectionMask,protectionMask,placement.occlusion);
      if(!background&&!mask.some(v=>v>0))throw new Error('编辑范围完全被保护区覆盖');
      if(background&&editAnalysis&&mask===subjectMask)mask=new Uint8Array(mask.length);
      let copy:any,colorOrigin:string|undefined,keepCopy=false,copyUnregistered=false;
      try {
        guard();
        if(color){
          copy=await this.colorCopy(doc,context,value=>{colorOrigin=value;});doc=copy;
          if(!whole&&!doc.selection.bounds){
            const copyState=JSON.stringify([doc.id,doc.width,doc.height,doc.mode,doc.bitsPerChannel,doc.colorProfileName,doc.colorProfileType]);
            const copyGuard=()=>{guard();if(copyState!==JSON.stringify([doc.id,doc.width,doc.height,doc.mode,doc.bitsPerChannel,doc.colorProfileName,doc.colorProfileType]))throw new Error('来源副本尺寸或颜色状态已改变，请重新捕获');};
            await this.writeSelection(doc,bounds,selectionMask,context,copyGuard);copyGuard();
          }
        }
        // Native duplication may leave the new document without a selection.
        // The mask is already frozen from the original; guard each document's
        // own selection baseline rather than comparing unrelated DOM states.
        const pixelSelectionState=whole?undefined:JSON.stringify(doc.selection.bounds);
        await this.checkpoint('capture.pixels.read');
        const pixelState=this.sourceState(doc);
        const result=await this.ps.imaging.getPixels({documentID:doc.id,sourceBounds:bounds,...(memory?{targetSize:{width:memory.width,height:memory.height}}:{}),colorSpace:'RGB',...(nativeLighting?{}:{colorProfile:'sRGB IEC61966-2.1'}),componentSize:doc.bitsPerChannel===this.ps.constants.BitsPerChannelType.SIXTEEN?16:8,applyAlpha:false});
        const data=result.imageData;
        if(!data)throw new Error('选区上下文没有可读取的像素');
        let image:Raster;
        try {
          if(memory&&(!Number.isSafeInteger(data.width)||!Number.isSafeInteger(data.height)||data.width<1||data.height<1||data.width*data.height>memory.width*memory.height))throw new DiagnosticError('image-budget','capture','Photoshop 返回的分析图超过预算，已停止读取');
          await this.checkpoint('capture.pixels.getData');
          // The background matte must see native alpha, even for an 8-bit
          // provider: 65534 must not round up to an opaque, protected core.
          const captureDepth=asset||edge||options.preserveNativeDepth||bounded?(doc.bitsPerChannel===this.ps.constants.BitsPerChannelType.SIXTEEN?16:8):background&&doc.bitsPerChannel===this.ps.constants.BitsPerChannelType.SIXTEEN?16:outputDepth;
          const read=await this.rgbData(data,captureDepth,nativeLighting?doc.colorProfileName:undefined);
          image=memory?mapCaptureRaster(read,result.sourceBounds,bounds,result.level??0,memory.width,memory.height,editAnalysis?IMAGE_BUDGETS.editPixels:IMAGE_BUDGETS.analysisPixels):expandPixels(read,result.sourceBounds,bounds,result.level??0);
        } finally {data.dispose();await this.checkpoint('capture.pixels.disposed');}
        if(context.isCancelled)throw new DiagnosticError('cancelled','capture','原图读取已取消');
        if(pixelState!==this.sourceState(doc))throw new Error('来源文档尺寸、颜色或内容状态已改变，请重新捕获');
        let nativeScan:{requiresClipping:boolean;opaqueScope:boolean;clipBaseLayerId?:number;selectionMask?:Uint8Array}|undefined;
        const pixelGuard=()=>{guard();if(pixelState!==this.sourceState(doc)||!whole&&pixelSelectionState!==JSON.stringify(doc.selection.bounds))throw new Error('来源或选区已改变，请重新读取原图');};
        if(editAnalysis||blend||nativeLighting){nativeScan=await this.scanEditSource(doc,bounds,mask,pixelGuard,subjectMask,protectionMask);if(nativeScan.selectionMask)selectionMask=nativeScan.selectionMask;}
        if(background&&!editAnalysis){
          selectionMask=backgroundEditMask(image,subjectMask!);
          mask=backgroundEditMask(image,subjectMask!,protectionMask);
        }
        if(background&&!mask.some(v=>v>0))throw new Error('编辑范围完全被保护区覆盖或没有可替换背景');
        if(!background&&!asset&&fullContext&&!whole){const contextMask=bounded?downsampleSnapshotMask({bounds,mask:selectionMask},image.width,image.height):selectionMask;if(!contextMask.some((s,p)=>s===0&&image.rgba[p*4+3]>=16*rasterMax(image)/255))throw new Error('主体选区外没有可见环境，请保留可见背景作为溶图参考');}
        const visibleMask=bounded?downsampleSnapshotMask({bounds,mask},image.width,image.height):mask;
        if(!background&&!asset&&!blend&&(options.preserveNativeDepth||analysis)&&!visibleMask.some((v,p)=>v>0&&image.rgba[p*4+3]>0))throw new Error('作用区域没有可见像素，请选择可见内容后重新读取原图');
        let hash=2166136261;for(const v of image.rgba)hash=Math.imul(hash^v,16777619);
        const clipBaseLayerId=editAnalysis||blend?nativeScan?.clipBaseLayerId:background||analysis?undefined:await this.captureClippingBase(doc,bounds,image,mask);
        const sourceLayerIds:number[]=[];
        const visible=(layers:any[])=>{for(const layer of Array.from(layers)){if(layer.visible===false||layer.opacity===0)continue;if(Number.isSafeInteger(layer.id)&&layer.id>0)sourceLayerIds.push(layer.id);if(layer.layers)visible(layer.layers);}};
        visible(doc.layers);
        const colorReason=color?.reason??this.capturedColorReason(doc);
        const snapshot:Snapshot={documentId:doc.id,width:doc.width,height:doc.height,profile:doc.colorProfileName,mode:doc.mode,depth:doc.bitsPerChannel,nativeDepth:doc.bitsPerChannel===this.ps.constants.BitsPerChannelType.SIXTEEN?16:8,historyId:doc.activeHistoryState.id,sessionId:this.sessionId,bounds,mask,sourceHash:(hash>>>0).toString(16),sourceLayerIds,...(edge?{edgeBlend:edge}:{}),...(memory?{captureGeometry:{kind:blend?'blend-analysis' as const:editAnalysis?'edit-analysis' as const:'relight-analysis' as const,width:memory.width,height:memory.height}}:{}),...(editAnalysis||blend?{requiresClipping:nativeScan!.requiresClipping}:{}),...(blend?{blendOpaqueScope:nativeScan!.opaqueScope}:{}),...(nativeLighting?{lightingOpaqueScope:nativeScan!.opaqueScope}:{}),...(clipBaseLayerId===undefined?{}:{clipBaseLayerId}),...(colorReason?{colorReason}:{}),...(background?{backgroundComposite:'subject-background-v1' as const}:{})};
        const captured:Capture={snapshot,image,...(pixelSelectionState===undefined?{}:{selectionState:pixelSelectionState}),selectionMask,protectionMask,...(profileBytes?{nativeLighting:{width:image.width,height:image.height,depth:nativeDepth,profileName:doc.colorProfileName,profileBytes,nativePixels:image.rgba,calibration:calibration!}}:{}),...(typeof doc.name==='string'?{documentName:doc.name}:{}),...(subjectMask?{subjectMask}:{}),...(copy?{workingCopyOf:original.id}:{})};
        if(!nativeLighting)beforeCommit?.(captured);pixelGuard();
        if(copy){await context.hostControl.unregisterAutoCloseDocument(copy.id);copyUnregistered=true;}
        pixelGuard();
        if(copy){this.rememberColorCopy(copy,original.id,colorOrigin,color?.reason);keepCopy=true;}
        return captured;
      }finally{if(copy&&!keepCopy){
        try{
          try{await copy.closeWithoutSaving();}catch(error){if(copyUnregistered)await context.hostControl.registerAutoCloseDocument(copy.id);throw error;}
          if(!copyUnregistered)await context.hostControl.unregisterAutoCloseDocument(copy.id);
        }finally{if(Array.from(this.ps.app.documents as any[]).some(doc=>doc.id===original.id))this.ps.app.activeDocument=original;}
      }}
    },{commandName:'ps-ai 捕获选区'});
    if(captured.nativeLighting){
      captured.image=await this.lightingColor!.toSrgb(captured.nativeLighting);
      captured.snapshot.lightingColor=nativeLightingIdentity(captured.nativeLighting);
      let hash=2166136261;for(const v of captured.image.rgba)hash=Math.imul(hash^v,16777619);captured.snapshot.sourceHash=(hash>>>0).toString(16);
      this.assertSourceCurrent(captured.snapshot);
      if(!whole&&selectionState!==JSON.stringify(expected.selection.bounds))throw new Error('来源或选区已改变，请重新读取原图');
      beforeCommit?.(captured);this.assertSourceCurrent(captured.snapshot);
    }
    return captured;
  }
  async protection():Promise<Protection> {
    const expectedDocumentId=this.activeDocument()?.id;
    return this.ps.core.executeAsModal(async(context:any)=>{
      const doc=this.document();if(doc.id!==expectedDocumentId)throw new Error('保护区来源文档已切换');const bounds=this.bounds(doc,true),state=this.sourceState(doc),selection=JSON.stringify(doc.selection.bounds);
      const guard=()=>{if(context.isCancelled)throw new DiagnosticError('cancelled','capture','保护区读取已取消');if(state!==this.sourceState(doc)||selection!==JSON.stringify(doc.selection.bounds))throw new Error('保护区来源或选区已改变');};
      const mask=await this.maskStrips(doc,bounds,guard);
      return {documentId:doc.id,width:doc.width,height:doc.height,bounds,mask,sessionId:this.sessionId};
    },{commandName:'ps-ai 读取人物保护区'});
  }
  async restoreSelection(range:SelectionRange):Promise<void> {
    const b=range?.bounds;
    if(!range||!b||![range.documentId,range.width,range.height,b.left,b.top,b.right,b.bottom].every(Number.isSafeInteger)||range.documentId<=0||range.width<=0||range.height<=0||b.left<0||b.top<0||b.right>range.width||b.bottom>range.height||b.right<=b.left||b.bottom<=b.top||!(range.mask instanceof Uint8Array)||range.mask.length!==(b.right-b.left)*(b.bottom-b.top)||!range.mask.some(v=>v>0))throw new Error('上次选区范围无效，请重新圈选后预览');
    checkDocumentSize(range.width,range.height);checkDocumentSize(b.right-b.left,b.bottom-b.top);
    const saved:SelectionRange={...range,bounds:{...b},mask:range.mask.slice()};
    const source=()=>{
      if(saved.sessionId!==this.sessionId)throw new Error('上次选区属于已结束的会话，请重新圈选后预览');
      const doc=this.document();
      if(doc.id!==saved.documentId||doc.width!==saved.width||doc.height!==saved.height||doc.mode!==saved.mode||doc.bitsPerChannel!==saved.depth)throw new Error('上次选区的来源文档、尺寸、模式或位深已改变，请重新圈选后预览');
      return doc;
    };
    source();
    await this.ps.core.executeAsModal(async(context:any)=>{
      await this.writeSelection(source(),saved.bounds,saved.mask,context,()=>{source();});
    },{commandName:'ps-ai 恢复选区'});
  }
  private async writeSelection(doc:any,bounds:Bounds,mask:Uint8Array,context:any,guard:()=>void):Promise<void> {
    const sixteen=doc.bitsPerChannel===this.ps.constants.BitsPerChannelType.SIXTEEN;
    const suspension=await context.hostControl.suspendHistory({documentID:doc.id,name:'ps-ai 恢复选区'});
    let data:any,pending=true,first=true;
    try{
      for(const strip of imageStrips(bounds)){
        if(context.isCancelled)throw new DiagnosticError('cancelled','capture','选区恢复已取消');guard();
        const gray=nativeMaskStrip(mask,bounds,strip);
        try{data=await this.ps.imaging.createImageDataFromBuffer(sixteen?mask16(gray):gray,{width:strip.right-strip.left,height:strip.bottom-strip.top,components:1,colorSpace:'Grayscale',colorProfile:'Gray Gamma 2.2',...(sixteen?{fullRange:true}:{})});
          if(context.isCancelled)throw new DiagnosticError('cancelled','capture','选区恢复已取消');guard();
          await this.ps.imaging.putSelection({documentID:doc.id,imageData:data,replace:first,targetBounds:{left:strip.left,top:strip.top}});first=false;
        }finally{data?.dispose();data=undefined;}
      }
      if(context.isCancelled)throw new DiagnosticError('cancelled','capture','选区恢复已取消');guard();
      await context.hostControl.resumeHistory(suspension,true);pending=false;
    }catch(error){if(pending)await context.hostControl.resumeHistory(suspension,false);throw error;}
    finally{data?.dispose();}
  }
  private key(s:Snapshot,refresh=false):string {
    let hash=this.maskKeys.get(s.mask);
    if(hash===undefined||refresh){hash=2166136261;for(const v of s.mask)hash=Math.imul(hash^v,16777619);hash>>>=0;this.maskKeys.set(s.mask,hash);}
    return JSON.stringify([s.documentId,s.historyId,s.sourceHash,s.bounds,s.captureGeometry,s.nativeDepth,s.requiresClipping,s.clipBaseLayerId,s.backgroundComposite,s.blendOpaqueScope,s.lightingColor,hash]);
  }
  private validate(s:Snapshot):any {
    if(s.sessionId!==this.sessionId)throw new Error('来源会话已结束，请重新捕获；候选仍可另存或新建文档');
    const doc=Array.from(this.ps.app.documents as any[]).find((d:any)=>d.id===s.documentId);
    if(!doc)throw new Error('来源文档已关闭，候选已保留');
    const own=this.applications.get(this.key(s));
    const proof=this.sourceProofs.get(this.sourceIdentity(s));
    const historyMatches=doc.activeHistoryState.id===s.historyId||(own&&own.historyId===doc.activeHistoryState.id&&Array.from(doc.layers as any[]).some((l:any)=>l.id===own.layerId))||(proof&&proof.key===this.key(s)&&proof.state===this.sourceState(doc));
    if(doc.width!==s.width||doc.height!==s.height||!this.profiled(doc)||doc.colorProfileName!==s.profile||doc.mode!==s.mode||doc.bitsPerChannel!==s.depth||!historyMatches)throw new Error('来源文档尺寸、颜色或内容状态已改变，请重新捕获');
    return doc;
  }
  private async batch(commands:unknown[]):Promise<void> {
    const results=await this.ps.action.batchPlay(commands,{});
    for(const r of results)if(r?._obj==='error')throw new Error(r.message||'Photoshop 命令失败');
  }
  applicationMode(snapshot:Snapshot):'new'|'replace'|'unavailable' {
    try{const doc=this.validate(snapshot),own=this.applications.get(this.key(snapshot));return own&&own.historyId===doc.activeHistoryState.id?'replace':'new';}
    catch{return 'unavailable';}
  }
  private sourceIdentity(s:Omit<Snapshot,'mask'>):string {return JSON.stringify([s.documentId,s.width,s.height,s.profile,s.mode,s.depth,s.historyId,s.sessionId,s.bounds,s.sourceHash,s.captureGeometry,s.nativeDepth,s.requiresClipping,s.clipBaseLayerId,s.backgroundComposite,s.blendOpaqueScope]);}
  /** Cheap UI observation only; actual writes still validate the exact native mask. */
  sourceAvailability(snapshot:Omit<Snapshot,'mask'>,allowOwned=false):'current'|'changed'|'unavailable' {
    if(snapshot.sessionId!==this.sessionId)return 'unavailable';
    const doc=Array.from(this.ps.app.documents as any[]).find((d:any)=>d.id===snapshot.documentId);if(!doc)return 'unavailable';
    if(doc.width!==snapshot.width||doc.height!==snapshot.height||!this.profiled(doc)||doc.colorProfileName!==snapshot.profile||doc.mode!==snapshot.mode||doc.bitsPerChannel!==snapshot.depth)return 'changed';
    if(doc.activeHistoryState.id===snapshot.historyId)return 'current';
    const proof=this.sourceProofs.get(this.sourceIdentity(snapshot));if(proof&&proof.historyId===doc.activeHistoryState.id&&proof.state===this.sourceState(doc))return 'current';
    if(allowOwned){const identity=this.sourceIdentity(snapshot);if([...this.applications.values()].some(a=>a.documentId===doc.id&&a.historyId===doc.activeHistoryState.id&&a.sourceIdentity===identity&&Array.from(doc.layers as any[]).some((l:any)=>l.id===a.layerId)))return 'current';}
    return 'changed';
  }
  /** Explicit, read-only proof. A different history ID alone is not a pixel edit. */
  async verifyCandidateSource(snapshot:Snapshot,options:{retainedBytes?:number;signal?:AbortSignal;onProgress?:(done:number,total:number)=>void}={}):Promise<void> {
    if(options.signal?.aborted)throw new DiagnosticError('cancelled','apply','来源检查已取消');
    const b=snapshot.bounds,width=b?.right-b?.left,height=b?.bottom-b?.top;
    checkDocumentSize(snapshot.width,snapshot.height);checkDocumentSize(width,height);
    if(!(snapshot.mask instanceof Uint8Array)||snapshot.mask.length!==width*height||!snapshot.mask.some(v=>v>0))throw new Error('历史候选的原生蒙版无效');
    const key=this.key(snapshot,true),identity=this.sourceIdentity(snapshot);
    try{this.validate(snapshot);return;}catch{/* A changed history requires proof, never an assumed rebind. */}
    if(this.sourceAvailability(snapshot)==='unavailable')throw new Error('来源会话已结束或文档已关闭；候选仍可导出');
    const doc=Array.from(this.ps.app.documents as any[]).find(d=>d.id===snapshot.documentId);
    if(!doc||doc.width!==snapshot.width||doc.height!==snapshot.height||!this.profiled(doc)||doc.colorProfileName!==snapshot.profile||doc.mode!==snapshot.mode||doc.bitsPerChannel!==snapshot.depth||![this.ps.constants.DocumentMode.RGB,this.ps.constants.DocumentMode.GRAYSCALE].includes(doc.mode))throw new Error('来源文档尺寸、颜色或内容状态已改变，请重新捕获');
    const depth=doc.bitsPerChannel===this.ps.constants.BitsPerChannelType.SIXTEEN?16:8;
    if(![this.ps.constants.BitsPerChannelType.EIGHT,this.ps.constants.BitsPerChannelType.SIXTEEN].includes(doc.bitsPerChannel)||snapshot.nativeDepth!==undefined&&snapshot.nativeDepth!==depth)throw new Error('来源位深已改变，请重新读取');
    planEditApplyMemory(doc.width,doc.height,depth,0,0,options.retainedBytes??0);
    const expectedState=this.sourceState(doc);
    await this.ps.core.executeAsModal(async(context:any)=>{
      if(this.sourceState(doc)!==expectedState)throw new Error('来源在检查期间已改变，请重新检查');
      const state=this.sourceState(doc),current=doc.activeHistoryState.id,own=this.applications.get(key);
      const owned=own&&Array.from(doc.layers as any[]).some(l=>l.id===own.layerId)?own:undefined;
      const baseline=owned?.historyId??snapshot.historyId;
      const hasHistory=(id:number)=>Number.isSafeInteger(id)&&id>0&&Array.from((doc.historyStates??[]) as any[]).some(h=>h?.id===id);
      const guard=()=>{
        if(context.isCancelled||options.signal?.aborted)throw new DiagnosticError('cancelled','apply','来源检查已取消');
        if(!Array.from(this.ps.app.documents as any[]).some(d=>d.id===doc.id)||this.sourceState(doc)!==state)throw new Error('来源在检查期间已改变，请重新检查');
        if(!hasHistory(snapshot.historyId)||!hasHistory(baseline)||!hasHistory(current))throw new Error('Photoshop 已无法读取此候选的原始来源历史像素；请复用选区重新生成，原候选仍可导出');
      };
      guard();let done=0;const total=doc.width*doc.height;
      for(const strip of imageStrips({left:0,top:0,right:doc.width,bottom:doc.height})){
        guard();const before=await this.proofStrip(doc,strip,depth,baseline);guard();
        const after=await this.proofStrip(doc,strip,depth,current);guard();
        if(before.length!==after.length||before.some((value,index)=>value!==after[index]))throw new Error('来源图像像素已改变，请复用选区重新生成；旧候选仍可导出');
        done+=(strip.right-strip.left)*(strip.bottom-strip.top);options.onProgress?.(done,total);
      }
      guard();
      if(owned)this.applications.set(key,{...owned,historyId:current});
      this.sourceProofs.set(identity,{key,state,historyId:current});
    },{commandName:'ps-ai 检查历史来源像素'});
  }
  /** Compare native ICC/depth, never the lossy sRGB model or working raster. */
  private async proofStrip(doc:any,bounds:Bounds,depth:8|16,historyId:number):Promise<Uint8Array|Uint16Array> {
    const gray=doc.mode===this.ps.constants.DocumentMode.GRAYSCALE;
    const result=await this.ps.imaging.getPixels({documentID:doc.id,historyStateID:historyId,sourceBounds:bounds,colorSpace:gray?'Grayscale':'RGB',colorProfile:doc.colorProfileName,componentSize:depth,applyAlpha:false}),data=result.imageData;
    if(!data)throw new Error('历史来源像素不可读取');
    try{
      const actual=result.sourceBounds,components=gray?[1,2]:[3,4];
      if((result.level??0)!==0||data.componentSize!==depth||!components.includes(data.components)||!actual||!Object.values(actual).every(Number.isSafeInteger)||actual.left<bounds.left||actual.top<bounds.top||actual.right>bounds.right||actual.bottom>bounds.bottom||actual.right<=actual.left||actual.bottom<=actual.top||data.width!==actual.right-actual.left||data.height!==actual.bottom-actual.top||data.width*data.height>IMAGE_BUDGETS.stripPixels)throw new Error('历史来源像素尺寸、位深或坐标不符');
      const values=await data.getData({chunky:true,fullRange:true});
      if(Object.prototype.toString.call(values)!==(depth===16?'[object Uint16Array]':'[object Uint8Array]')||values.length!==data.width*data.height*data.components)throw new Error('历史来源原生像素缓冲区无效');
      const rgba=depth===16?new Uint16Array(data.width*data.height*4):new Uint8Array(data.width*data.height*4),max=depth===16?65535:255;
      for(let p=0;p<data.width*data.height;p++){
        for(let c=0;c<3;c++)rgba[p*4+c]=values[p*data.components+(gray?0:c)];
        rgba[p*4+3]=data.components===(gray?2:4)?values[(p+1)*data.components-1]:max;
      }
      return actual.left===bounds.left&&actual.top===bounds.top&&actual.right===bounds.right&&actual.bottom===bounds.bottom?rgba:expandPixels({width:data.width,height:data.height,rgba},actual,bounds).rgba;
    }finally{data.dispose();}
  }
  /** Read-only submission check, stricter than the owned-layer apply exception. */
  // A proof for applying an earlier candidate or an owned layer replacement
  // never authorizes a fresh submission. Do not hash a native mask on every upload.
  assertSourceCurrent(snapshot:Snapshot):void {
    const doc=this.submissionDocument(snapshot);
    if(doc.quickMaskMode)throw new DiagnosticError('source-changed','inference','请先退出快速蒙版模式');
  }
  private submissionDocument(snapshot:Snapshot):any {
    const doc=Array.from(this.ps.app.documents as any[]).find(d=>d.id===snapshot.documentId);
    if(!doc||snapshot.sessionId!==this.sessionId||doc.activeHistoryState.id!==snapshot.historyId||
       doc.width!==snapshot.width||doc.height!==snapshot.height||doc.mode!==snapshot.mode||
       doc.bitsPerChannel!==snapshot.depth||!this.profiled(doc)||doc.colorProfileName!==snapshot.profile){
      throw new DiagnosticError('source-changed','inference','来源文档尺寸、颜色或内容状态已改变，请重新捕获');
    }
    return doc;
  }
  assertSubmissionSource(capture:Capture,requireActive=true):void {
    const doc=this.submissionDocument(capture.snapshot);
    if((requireActive&&this.activeDocument()?.id!==doc.id)||doc.quickMaskMode||
       (capture.selectionState!==undefined&&capture.selectionState!==JSON.stringify(doc.selection.bounds))){
      throw new DiagnosticError('source-changed','inference','来源文档或选区已改变，已停止提交，请重新预览');
    }
  }
  async apply(snapshot:Snapshot,image:Raster,name:string,sourceAlpha?:Raster):Promise<number> {
    this.key(snapshot,true);
    const width=snapshot.bounds.right-snapshot.bounds.left,height=snapshot.bounds.bottom-snapshot.bounds.top;
    checkSize(width,height);if(snapshot.mask.length!==width*height||!snapshot.mask.some(v=>v>0))throw new Error('候选回填蒙版无效');
    let restored=resize(image,width,height);if(sourceAlpha)restored=retainSourceAlpha(restored,sourceAlpha);
    const clip=!!sourceAlpha&&this.needsClipping(sourceAlpha,snapshot.mask);
    await this.checkpoint('apply.start');
    return this.ps.core.executeAsModal(async(context:any)=>{
      const doc=this.validate(snapshot);const previous=this.ps.app.activeDocument;
      const owned=this.applications.get(this.key(snapshot));
      if(clip&&(!snapshot.clipBaseLayerId||this.clippingBase(doc,owned&&owned.historyId===doc.activeHistoryState.id?owned.layerId:undefined)?.id!==snapshot.clipBaseLayerId))throw new Error('半透明来源没有安全的剪贴底层；请在副本中合并可见层后重新生成，候选仍可另存 PNG');
      // Photoshop's clipping stack supplies the base alpha exactly once. Writing
      // the same semi-transparent alpha into a NORMAL overlay would make it opaque.
      if(clip)for(let i=3;i<restored.rgba.length;i+=4)if(restored.rgba[i]>0)restored.rgba[i]=rasterMax(restored);
      this.ps.app.activeDocument=doc;
      const suspension=await context.hostControl.suspendHistory({documentID:doc.id,name:'ps-ai 应用候选'});
      let pixels:any,mask:any;
      try {
        const own=this.applications.get(this.key(snapshot));
        if(own&&own.historyId===doc.activeHistoryState.id){const prior=Array.from(doc.layers as any[]).find((l:any)=>l.id===own.layerId);if(prior)await this.deleteOwnedOutput(prior);}
        const layer=await doc.createLayer(this.ps.constants.LayerKind.NORMAL,{name,opacity:100,blendMode:this.ps.constants.BlendMode.NORMAL});
        if(doc.layers[0]?.id!==layer.id)await layer.move(doc.layers[0],this.ps.constants.ElementPlacement.PLACEBEFORE);
        const sixteen=doc.bitsPerChannel===this.ps.constants.BitsPerChannelType.SIXTEEN;
        pixels=await this.ps.imaging.createImageDataFromBuffer(convertDepth(restored,sixteen?16:8).rgba,{width,height,components:4,colorSpace:'RGB',colorProfile:'sRGB IEC61966-2.1',...(sixteen?{fullRange:true}:{})});
        await this.checkpoint('apply.putPixels');
        await this.ps.imaging.putPixels({documentID:doc.id,layerID:layer.id,imageData:pixels,replace:true,targetBounds:{left:snapshot.bounds.left,top:snapshot.bounds.top}});
        // A hide-all mask establishes black everywhere, including outside the written patch.
        await this.checkpoint('apply.mask.create');
        await this.batch([{_obj:'select',_target:[{_ref:'layer',_id:layer.id}],makeVisible:false},{_obj:'make',new:{_class:'channel'},at:{_ref:'channel',_enum:'channel',_value:'mask'},using:{_enum:'userMaskEnabled',_value:'hideAll'}}]);
        mask=await this.ps.imaging.createImageDataFromBuffer(sixteen?mask16(snapshot.mask):snapshot.mask,{width,height,components:1,colorSpace:'Grayscale',colorProfile:'Gray Gamma 2.2',...(sixteen?{fullRange:true}:{})});
        await this.checkpoint('apply.mask.put');
        await this.ps.imaging.putLayerMask({documentID:doc.id,layerID:layer.id,imageData:mask,replace:false,targetBounds:{left:snapshot.bounds.left,top:snapshot.bounds.top}});
        if(clip){await this.checkpoint('apply.clip.create');layer.isClippingMask=true;}
        await context.hostControl.resumeHistory(suspension,true);
        this.applications.set(this.key(snapshot),{documentId:doc.id,historyId:doc.activeHistoryState.id,layerId:layer.id,sourceIdentity:this.sourceIdentity(snapshot)});
        return layer.id;
      } catch(error){await context.hostControl.resumeHistory(suspension,false);throw error;}
      finally {
        pixels?.dispose();mask?.dispose();await this.checkpoint('apply.disposed');
        if(previous&&previous.id!==doc.id&&Array.from(this.ps.app.documents as any[]).some((d:any)=>d.id===previous.id))this.ps.app.activeDocument=previous;
      }
    },{commandName:'ps-ai 应用为新图层'});
  }
  /** Rebuild only bounded native strips, using the frozen source history once per pixel. */
  async applyEditAnalysis(snapshot:Snapshot,image:Raster,name:string,options:EditAnalysisApplyOptions):Promise<number> {
    const b=snapshot.bounds,width=b.right-b.left,height=b.bottom-b.top,g=snapshot.captureGeometry,background=snapshot.backgroundComposite==='subject-background-v1';
    checkDocumentSize(snapshot.width,snapshot.height);checkDocumentSize(width,height);checkSize(image.width,image.height);
    if(!Object.values(b).every(Number.isSafeInteger)||b.left<0||b.top<0||b.right>snapshot.width||b.bottom>snapshot.height||(g?.kind!=='edit-analysis'&&g?.kind!=='blend-analysis')||g.kind==='blend-analysis'&&(typeof snapshot.blendOpaqueScope!=='boolean'||background||g.width>width||g.height>height||g.width*g.height>IMAGE_BUDGETS.analysisPixels||Math.max(g.width,g.height)>IMAGE_BUDGETS.analysisSide||b.left!==0||b.top!==0||b.right!==snapshot.width||b.bottom!==snapshot.height)||!Number.isSafeInteger(g.width)||!Number.isSafeInteger(g.height)||g.width<1||g.height<1||g.width*g.height>IMAGE_BUDGETS.editPixels||Math.max(g.width,g.height)>IMAGE_BUDGETS.editSide||snapshot.nativeDepth!==8&&snapshot.nativeDepth!==16||typeof snapshot.requiresClipping!=='boolean'||!(snapshot.mask instanceof Uint8Array)||snapshot.mask.length!==width*height||!snapshot.mask.some(v=>v>0)||image.rgba.length!==image.width*image.height*4)throw new Error('编辑工作图来源、尺寸或原生蒙版无效，请重新捕获');
    if(!options||typeof options.preserveAlpha!=='boolean'||options.retainedBytes!==undefined&&(!Number.isSafeInteger(options.retainedBytes)||options.retainedBytes<0)||background&&(options.preserveAlpha||!(options.subjectMask instanceof Uint8Array)||options.subjectMask.length!==width*height||!(options.protectionMask instanceof Uint8Array)||options.protectionMask.length!==width*height||snapshot.requiresClipping)||!background&&(options.subjectMask!==undefined||options.protectionMask!==undefined))throw new Error('编辑工作图回填策略或背景蒙版无效');
    if(options.assetContext!==undefined&&(!['selection-v1','subject-v1'].includes(options.assetContext)||options.preserveAlpha||background||options.subjectMask!==undefined||options.protectionMask!==undefined))throw new Error('编辑工作图回填策略或背景蒙版无效');
    if(options.assetContext){
      const max=rasterMax(image);let transparent=false;
      for(let p=3;p<image.rgba.length;p+=4)if(image.rgba[p]<max){transparent=true;break;}
      if(!transparent)throw new Error('素材输出没有透明部分；原始输出可另存检查，暂不回填。');
    }
    const masks=new Set<Uint8Array>([snapshot.mask,...(options.subjectMask?[options.subjectMask]:[]),...(options.protectionMask?[options.protectionMask]:[])]);
    planEditApplyMemory(width,height,snapshot.nativeDepth,image.rgba.byteLength,[...masks].reduce((sum,m)=>sum+m.byteLength,0),options.retainedBytes);
    const check=(context?:any)=>{if(options.signal?.aborted||context?.isCancelled){const error=new Error('候选回填已取消，已回滚本次操作');error.name='AbortError';throw error;}};
    check();this.key(snapshot,true);this.validate(snapshot);await this.checkpoint('apply.edit.start');
    return this.ps.core.executeAsModal(async(context:any)=>{
      check(context);const doc=this.validate(snapshot),previous=this.ps.app.activeDocument,depth=doc.bitsPerChannel===this.ps.constants.BitsPerChannelType.SIXTEEN?16:8,sixteen=depth===16,max=sixteen?65535:255;
      if(depth!==snapshot.nativeDepth)throw new Error('来源原生位深已改变，请重新捕获');
      const own=this.applications.get(this.key(snapshot)),clip=options.preserveAlpha&&snapshot.requiresClipping;
      if(clip&&(!snapshot.clipBaseLayerId||this.clippingBase(doc,own&&own.historyId===doc.activeHistoryState.id?own.layerId:undefined)?.id!==snapshot.clipBaseLayerId))throw new Error('半透明来源没有安全的剪贴底层；请在副本中合并可见层后重新生成，候选仍可另存 PNG');
      const strips=[...imageStrips(b)],readSource=background||options.preserveAlpha,total=strips.length*(readSource?3:2);let done=0;
      const progress=()=>{options.onProgress?.(++done,total);context.reportProgress?.({value:done/total,commandName:'PS-AI 原尺寸回填'});check(context);};
      // Verify native alpha and the saved background matte before creating a
      // layer. This also catches a one-pixel translucent edge absent in preview.
      if(readSource){
        const state=this.sourceState(doc);let actualClipping=false;
        for(const strip of strips){
          check(context);const source=await this.sourceStrip(doc,strip,depth,snapshot.historyId),gray=nativeMaskStrip(snapshot.mask,b,strip);
          if(background){const expected=backgroundEditMask(source,nativeMaskStrip(options.subjectMask!,b,strip),nativeMaskStrip(options.protectionMask!,b,strip));if(!expected.every((v,p)=>v===gray[p]))throw new Error('背景原生蒙版与冻结来源、主体或保护区不一致，请重新捕获');}
          else{
            for(let p=0;p<gray.length;p++)if(gray[p]&&source.rgba[p*4+3]>0&&source.rgba[p*4+3]<max)actualClipping=true;
            if(clip){const base=await this.sourceStrip(doc,strip,depth,snapshot.historyId,snapshot.clipBaseLayerId);if(!gray.every((v,p)=>!v||source.rgba[p*4+3]===base.rgba[p*4+3]))throw new Error('半透明来源的剪贴底层透明度不匹配，请重新捕获');}
          }
          if(state!==this.sourceState(doc))throw new Error('来源文档内容已改变，请重新捕获');progress();
        }
        if(!background&&actualClipping!==snapshot.requiresClipping)throw new Error('来源原生透明度记录不匹配，请重新捕获');
      }
      this.ps.app.activeDocument=doc;let suspension:any,pending=false,pixels:any,mask:any;
      try{
        check(context);suspension=await context.hostControl.suspendHistory({documentID:doc.id,name:'PS-AI 原尺寸回填候选'});pending=true;
        if(own&&own.historyId===doc.activeHistoryState.id){const prior=Array.from(doc.layers as any[]).find((l:any)=>l.id===own.layerId);if(prior)await this.deleteOwnedOutput(prior);}
        const layer=await doc.createLayer(this.ps.constants.LayerKind.NORMAL,{name,opacity:100,blendMode:this.ps.constants.BlendMode.NORMAL});layer.fillOpacity=100;
        if(doc.layers[0]?.id!==layer.id)await layer.move(doc.layers[0],this.ps.constants.ElementPlacement.PLACEBEFORE);
        await this.batch([{_obj:'select',_target:[{_ref:'layer',_id:layer.id}],makeVisible:false},{_obj:'make',new:{_class:'channel'},at:{_ref:'channel',_enum:'channel',_value:'mask'},using:{_enum:'userMaskEnabled',_value:'hideAll'}}]);
        let alphaSum=0,weightSum=0;
        for(const strip of strips){
          check(context);let patch=sampleEditStrip(image,b,strip,depth);const gray=nativeMaskStrip(snapshot.mask,b,strip);
          if(readSource){const source=await this.sourceStrip(doc,strip,depth,snapshot.historyId);check(context);
            if(background){for(let p=0;p<gray.length;p++){weightSum+=gray[p];alphaSum+=gray[p]*patch.rgba[p*4+3]/max;}patch=prepareBackgroundCandidate(patch,source,nativeMaskStrip(options.subjectMask!,b,strip));}
            else patch=retainSourceAlpha(patch,source);
          }
          if(clip)for(let p=3;p<patch.rgba.length;p+=4)if(patch.rgba[p])patch.rgba[p]=max;
          try{
            pixels=await this.ps.imaging.createImageDataFromBuffer(patch.rgba,{width:patch.width,height:patch.height,components:4,colorSpace:'RGB',colorProfile:'sRGB IEC61966-2.1',...(sixteen?{fullRange:true}:{})});
            await this.checkpoint('apply.edit.putPixels');await this.ps.imaging.putPixels({documentID:doc.id,layerID:layer.id,imageData:pixels,replace:false,targetBounds:{left:strip.left,top:strip.top}});
          }finally{pixels?.dispose();pixels=undefined;}progress();
          try{
            mask=await this.ps.imaging.createImageDataFromBuffer(sixteen?mask16(gray):gray,{width:strip.right-strip.left,height:strip.bottom-strip.top,components:1,colorSpace:'Grayscale',colorProfile:'Gray Gamma 2.2',...(sixteen?{fullRange:true}:{})});
            await this.checkpoint('apply.edit.mask.put');await this.ps.imaging.putLayerMask({documentID:doc.id,layerID:layer.id,imageData:mask,replace:false,targetBounds:{left:strip.left,top:strip.top}});
          }finally{mask?.dispose();mask=undefined;}progress();
        }
        if(background&&(!weightSum||alphaSum/weightSum<.9))throw new Error('生成背景的有效覆盖不足 90%；保留原始输出供检查和导出');
        if(clip)layer.isClippingMask=true;check(context);await context.hostControl.resumeHistory(suspension,true);pending=false;
        this.applications.set(this.key(snapshot),{documentId:doc.id,historyId:doc.activeHistoryState.id,layerId:layer.id,sourceIdentity:this.sourceIdentity(snapshot)});return layer.id;
      }catch(error){if(pending)await context.hostControl.resumeHistory(suspension,false);throw error;}
      finally{pixels?.dispose();mask?.dispose();if(previous&&previous.id!==doc.id&&Array.from(this.ps.app.documents as any[]).some((d:any)=>d.id===previous.id))this.ps.app.activeDocument=previous;}
    },{commandName:'PS-AI 原尺寸条带回填'});
  }
  /**
   * Bounded influence strips in a PASSTHROUGH group act on the source below.
   * Validate the frozen native source alpha without duplicating its pixels:
   * editable coverage must remain opaque for these opaque influence layers.
   */
  async applyRelightLayers(snapshot:Snapshot,fields:RelightLayerFields,name:string,options:{signal?:AbortSignal;onProgress?:(done:number,total:number)=>void;retainedBytes?:number}={}):Promise<number> {
    validateRelightLayerFields(fields);const blend=fields.version==='blend-fields-v1';const width=snapshot.bounds.right-snapshot.bounds.left,height=snapshot.bounds.bottom-snapshot.bounds.top;
    checkDocumentSize(snapshot.width,snapshot.height);
    if(!Object.values(snapshot.bounds).every(Number.isSafeInteger)||snapshot.bounds.left<0||snapshot.bounds.top<0||snapshot.bounds.right>snapshot.width||snapshot.bounds.bottom>snapshot.height)throw new Error('光影层原生坐标无效');
    if(blend||snapshot.lightingColor){
      const fieldBytes=fields.guide.byteLength+fields.channels.reduce((bytes,c)=>bytes+c.amount.byteLength+(c.rgbAmount?.byteLength??0)+(c.color?.byteLength??0),0);
      planEditApplyMemory(width,height,snapshot.depth===this.ps.constants.BitsPerChannelType.SIXTEEN?16:8,fieldBytes,snapshot.mask.byteLength,options.retainedBytes);
    }else planRelightMemory(width,height,snapshot.depth===this.ps.constants.BitsPerChannelType.SIXTEEN?16:8);
    if(snapshot.mask.length!==width*height||!snapshot.mask.some(v=>v>0))throw new Error('光影层原生蒙版无效');
    if(!fields.channels.length)throw new Error('本次参考未产生可靠光影影响；没有创建空图层');
    const source=fields.source;
    if(source.documentId!==snapshot.documentId||source.docWidth!==snapshot.width||source.docHeight!==snapshot.height||source.historyId!==snapshot.historyId||source.sessionId!==snapshot.sessionId||source.sourceHash!==snapshot.sourceHash||source.profile!==snapshot.profile||source.documentDepth!==(snapshot.depth===this.ps.constants.BitsPerChannelType.SIXTEEN?16:8)||JSON.stringify(source.bounds)!==JSON.stringify(snapshot.bounds)||snapshot.captureGeometry&&(fields.width!==snapshot.captureGeometry.width||fields.height!==snapshot.captureGeometry.height))throw new Error('光影影响场不属于此来源快照，请重新读取原图');
    if(blend&&(snapshot.captureGeometry?.kind!=='blend-analysis'||snapshot.blendOpaqueScope!==true||snapshot.nativeDepth!==source.documentDepth||source.documentMode!==String(snapshot.mode)||JSON.stringify(source.layerIds)!==JSON.stringify(snapshot.sourceLayerIds)||snapshot.bounds.left!==0||snapshot.bounds.top!==0||snapshot.bounds.right!==snapshot.width||snapshot.bounds.bottom!==snapshot.height||fields.width>width||fields.height>height)||!blend&&snapshot.captureGeometry?.kind==='blend-analysis')throw new Error('光影影响场不属于此来源快照，请重新读取原图');
    const maskRef=`${blend?'blend':'relight'}-mask-v1:sha256:${Array.from(sha256(snapshot.mask),v=>v.toString(16).padStart(2,'0')).join('')}`;
    if(source.maskRef!==maskRef)throw new DiagnosticError('source-changed','apply','光影影响场的选区或保护区已改变，请重新读取原图');
    const native=snapshot.lightingColor;
    if(JSON.stringify(native)!==JSON.stringify(fields.lightingColor)||native&&(native.version!=='native-rgb-v1'||native.profileName!==snapshot.profile||native.depth!==source.documentDepth||native.width!==fields.width||native.height!==fields.height||![native.profileHash,native.pixelsHash,native.calibration].every(h=>/^[a-f0-9]{64}$/.test(h))||fields.channels.some(c=>c.blendMode==='color'||!c.rgbAmount)))throw new Error('原 ICC 光影影响场身份无效');
    if(!native&&!/^sRGB(?: IEC61966-2\.1)?$/i.test(snapshot.profile.trim())||snapshot.mode!==this.ps.constants.DocumentMode.RGB)throw new Error('实验光影层仅支持已验证的原 ICC RGB 来源；旧非 sRGB 任务请重新读取');
    const blends=this.ps.constants.BlendMode;
    if(![blends.PASSTHROUGH,blends.MULTIPLY,blends.SCREEN,blends.COLOR].every(v=>v!==undefined))throw new Error('当前 Photoshop 不提供所需光影混合模式');
    const check=(context?:any)=>{if(options.signal?.aborted||context?.isCancelled){const error=new Error('光影层回填已取消，已回滚本次操作');error.name='AbortError';throw error;}};
    check();this.key(snapshot,true);this.validate(snapshot);
    let verifiedProfile:Uint8Array|undefined;
    if(native){if(!this.lightingColor)throw new Error('原 ICC 转换服务不可用');verifiedProfile=await this.lightingColor.captureProfile(snapshot.documentId,(options.retainedBytes??0)+snapshot.mask.byteLength+fields.guide.byteLength+fields.channels.reduce((n,c)=>n+c.amount.byteLength+(c.rgbAmount?.byteLength??0),0),options.signal);if(colorHash(verifiedProfile)!==native.profileHash)throw new Error('原文档实际 ICC 已改变，请重新读取');this.validate(snapshot);check();}
    await this.checkpoint('apply.layers.start');
    return this.ps.core.executeAsModal(async(context:any)=>{
      check(context);const doc=this.validate(snapshot),previous=this.ps.app.activeDocument;
      if(typeof doc.createLayerGroup!=='function')throw new Error('当前 Photoshop 不支持原生光影图层组');
      this.ps.app.activeDocument=doc;let suspension:any,pending=false;
      const strips=[...imageStrips(snapshot.bounds)],total=strips.length*(fields.channels.length+2),sixteen=doc.bitsPerChannel===this.ps.constants.BitsPerChannelType.SIXTEEN,depth=sixteen?16:8,max=sixteen?65535:255;
      let done=0;const progress=()=>{options.onProgress?.(++done,total);context.reportProgress?.({value:done/total,commandName:'PS-AI 光影层回填'});check(context);};
      const makeMask=async(layerId:number,kind:'hideAll'|'revealAll')=>this.batch([{_obj:'select',_target:[{_ref:'layer',_id:layerId}],makeVisible:false},{_obj:'make',new:{_class:'channel'},at:{_ref:'channel',_enum:'channel',_value:'mask'},using:{_enum:'userMaskEnabled',_value:kind}}]);
      try{
        suspension=await context.hostControl.suspendHistory({documentID:doc.id,name:'PS-AI 应用保细节光影层'});pending=true;
        const own=this.applications.get(this.key(snapshot));
        if(own&&own.historyId===doc.activeHistoryState.id){const prior=Array.from(doc.layers as any[]).find((l:any)=>l.id===own.layerId);if(prior)await this.deleteOwnedOutput(prior);}
        const created:any[]=[];
        for(const strip of strips){
          check(context);await this.checkpoint('apply.layers.source.read');
          // Pin validation to the captured history. New lighting pixels,
          // including a previous owned result, cannot leak into later reads.
          const result=await this.ps.imaging.getPixels({documentID:doc.id,historyStateID:snapshot.historyId,sourceBounds:strip,colorSpace:'RGB',...(native?{}:{colorProfile:snapshot.profile}),componentSize:depth,applyAlpha:false}),data=result.imageData;
          if(!data)throw new Error('来源条带没有可读取像素');
          try{
            const actual=result.sourceBounds;
            if((result.level??0)!==0||![3,4].includes(data.components)||data.componentSize!==depth||!actual||data.width!==actual.right-actual.left||data.height!==actual.bottom-actual.top||data.width*data.height>262_144)throw new Error('原生条带尺寸、位深或缓存坐标不符，已停止回填');
            const values=await data.getData({chunky:true,fullRange:true});
            for(let y=strip.top;y<strip.bottom;y++)for(let x=strip.left;x<strip.right;x++)if(snapshot.mask[(y-snapshot.bounds.top)*width+x-snapshot.bounds.left]){
              if(x<actual.left||x>=actual.right||y<actual.top||y>=actual.bottom||data.components===4&&values[((y-actual.top)*data.width+x-actual.left)*4+3]!==max)throw new Error('光影层暂不支持作用范围内的透明/半透明来源；请缩小到不透明区域，或明确使用整图重绘并检查透明度');
            }
          }finally{data.dispose();}progress();
        }
        const names={'shadow':'Shadow','cast-shadow':'Cast Shadow','color-atmosphere':'Color Atmosphere','light':'Light','rim-light':'Rim Light'};
        for(const channel of fields.channels){
          check(context);const layer=await doc.createLayer(this.ps.constants.LayerKind.NORMAL,{name:names[channel.kind],opacity:100,blendMode:channel.blendMode==='multiply'?blends.MULTIPLY:channel.blendMode==='screen'?blends.SCREEN:blends.COLOR});created.push(layer);
          layer.fillOpacity=100;
          if(doc.layers[0]?.id!==layer.id)await layer.move(doc.layers[0],this.ps.constants.ElementPlacement.PLACEBEFORE);
          for(const strip of strips){
            check(context);let data:any;
            try{const pixels=renderRelightLayerStrip(fields,channel,snapshot.bounds,strip,depth);data=await this.ps.imaging.createImageDataFromBuffer(pixels.rgba,{width:pixels.width,height:pixels.height,components:4,colorSpace:'RGB',colorProfile:native?'':snapshot.profile,...(sixteen?{fullRange:true}:{})});await this.ps.imaging.putPixels({documentID:doc.id,layerID:layer.id,imageData:data,replace:false,targetBounds:{left:strip.left,top:strip.top}});}finally{data?.dispose();}progress();
          }
          // An editable white mask controls only this channel; native selection
          // and protection are applied once, to the pass-through group below.
          await makeMask(layer.id,'revealAll');
        }
        const group=await doc.createLayerGroup({name,opacity:100,blendMode:blends.PASSTHROUGH,fromLayers:created.slice().reverse()});group.blendMode=blends.PASSTHROUGH;group.opacity=100;group.fillOpacity=100;
        if(doc.layers[0]?.id!==group.id)await group.move(doc.layers[0],this.ps.constants.ElementPlacement.PLACEBEFORE);
        await makeMask(group.id,'hideAll');
        for(const strip of strips){
          check(context);let data:any;
          try{const start=(strip.top-snapshot.bounds.top)*width,gray=snapshot.mask.subarray(start,start+(strip.bottom-strip.top)*width);data=await this.ps.imaging.createImageDataFromBuffer(sixteen?mask16(gray):gray,{width,height:strip.bottom-strip.top,components:1,colorSpace:'Grayscale',colorProfile:'Gray Gamma 2.2',...(sixteen?{fullRange:true}:{})});await this.ps.imaging.putLayerMask({documentID:doc.id,layerID:group.id,imageData:data,replace:false,targetBounds:{left:strip.left,top:strip.top}});}finally{data?.dispose();}progress();
        }
        check(context);await context.hostControl.resumeHistory(suspension,true);pending=false;
        this.applications.set(this.key(snapshot),{documentId:doc.id,historyId:doc.activeHistoryState.id,layerId:group.id,sourceIdentity:this.sourceIdentity(snapshot)});if(verifiedProfile)this.lightingColor!.rememberWrittenProfile(doc.id,verifiedProfile);return group.id;
      }catch(error){if(pending)await context.hostControl.resumeHistory(suspension,false);throw error;}
      finally{await this.checkpoint('apply.layers.disposed');if(previous&&previous.id!==doc.id&&Array.from(this.ps.app.documents as any[]).some((d:any)=>d.id===previous.id))this.ps.app.activeDocument=previous;}
    },{commandName:'PS-AI 应用保细节光影层'});
  }
  /** Read-only eligibility for the last applied result. An Undo, a switch to
   * another document or an intervening edit can invalidate a visible slider. */
  appliedOpacity(documentId:number,layerId:number):number|undefined {
    try{
      const doc=this.ps.app.documents.length?this.ps.app.activeDocument:undefined;
      if(!doc||doc.id!==documentId)return;
      const historyId=doc.activeHistoryState.id;
      if(![...this.applications.values()].some(a=>a.documentId===documentId&&a.layerId===layerId&&a.historyId===historyId))return;
      const value=Array.from(doc.layers as any[]).find(layer=>layer.id===layerId)?.opacity;
      return Number.isFinite(value)&&value>=0&&value<=100?value:undefined;
    }catch{return;}
  }
  async opacity(documentId:number,layerId:number,value:number):Promise<void> {
    if(!Number.isFinite(value)||value<0||value>100)throw new Error('不透明度须为 0–100');
    await this.ps.core.executeAsModal(async()=>{
      const doc=Array.from(this.ps.app.documents as any[]).find((d:any)=>d.id===documentId);
      const layer=doc&&Array.from(doc.layers as any[]).find((l:any)=>l.id===layerId);
      if(!layer)throw new Error('应用图层已关闭或移动，请使用 PS 图层面板');
      const authorized=[...this.applications.entries()].filter(([,a])=>a.documentId===documentId&&a.layerId===layerId&&a.historyId===doc.activeHistoryState.id);
      if(!authorized.length||this.ps.app.activeDocument?.id!==documentId)throw new Error('来源文档内容已改变，请在 PS 图层面板调整不透明度或重新读取原图');
      layer.opacity=value;
      for(const [key,a] of authorized)this.applications.set(key,{...a,historyId:doc.activeHistoryState.id});
    },{commandName:'PS-AI 调整图层不透明度'});
  }
  async newDocument(image:Raster,name:string):Promise<number> {
    checkSize(image.width,image.height);
    return this.ps.core.executeAsModal(async(context:any)=>{
      const depth=rasterDepth(image),doc=await this.ps.app.createDocument({width:image.width,height:image.height,resolution:72,mode:this.ps.constants.NewDocumentMode.RGB,fill:this.ps.constants.DocumentFill.TRANSPARENT,depth,name,profile:'sRGB IEC61966-2.1'});
      await context.hostControl.registerAutoCloseDocument(doc.id);
      let data:any;
      try {
        const layer=await doc.createLayer(this.ps.constants.LayerKind.NORMAL,{name:'ps-ai 生成'});
        data=await this.ps.imaging.createImageDataFromBuffer(image.rgba,{width:image.width,height:image.height,components:4,colorSpace:'RGB',colorProfile:'sRGB IEC61966-2.1',...(depth===16?{fullRange:true}:{})});
        await this.ps.imaging.putPixels({documentID:doc.id,layerID:layer.id,imageData:data,replace:true});
        await context.hostControl.unregisterAutoCloseDocument(doc.id);return doc.id;
      }finally{data?.dispose();}
    },{commandName:'ps-ai 生图到新文档'});
  }
}
