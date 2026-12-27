import {inspectDocument,selectLayerPixels} from '../../infrastructure/photoshop/document-context';
import type {PhotoshopAdapter} from '../../infrastructure/photoshop/photoshop';

/** Runs only on generated transparent documents owned by this probe. */
export async function verifyLayerSelection(ps:any,adapter:PhotoshopAdapter,depth:8|16){
  const previous=ps.app.documents.length?ps.app.activeDocument:undefined;
  const width=64,height=48,scale=depth===16?257:1;
  const rgba=depth===16?new Uint16Array(width*height*4):new Uint8Array(width*height*4);
  for(let y=8;y<40;y++)for(let x=12;x<52;x++){
    const alpha=x===12?128:255;
    rgba.set([72*scale,120*scale,196*scale,alpha*scale],(y*width+x)*4);
  }
  const id=await adapter.newDocument({width,height,rgba},'PS-AI · Selection check');
  const owned=()=>Array.from(ps.app.documents as any[]).find(d=>d.id===id);
  try{
    const doc=owned(),original=doc.activeLayers[0].id,layerCount=doc.layers.length;
    const before=inspectDocument(ps);
    if(before.state!=='ready'||before.documentId!==id||before.depth!==depth||!before.layerSelection||before.selection)
      throw new Error('Layer selection unavailable in the generated document');
    const history=doc.activeHistoryState.id;
    await selectLayerPixels(ps);
    const after=inspectDocument(ps);
    if(after.state!=='ready'||after.documentId!==id||!after.selection||after.selection.top!==8||
       after.selection.right!==52||after.selection.bottom!==40)throw new Error('Layer selection has unexpected bounds');
    const capture=await adapter.capture(.1,undefined,id,depth,{preserveNativeDepth:true});
    adapter.assertSubmissionSource(capture);
    const {bounds}=capture.snapshot;
    const at=(x:number,y:number)=>capture.selectionMask[(y-bounds.top)*(bounds.right-bounds.left)+x-bounds.left];
    const feather=at(12,18);
    if(Math.abs(feather-128)>1||at(13,18)!==255||at(11,18)!==0)
      throw new Error('The layer transparency ramp did not survive capture');
    await ps.core.executeAsModal(async()=>{
      if(ps.app.activeDocument?.id!==id)throw new Error('Active document switched');
      const [result]=await ps.action.batchPlay([{_obj:'select',_target:[{_ref:'historyState',_enum:'ordinal',_value:'previous'}]}],{});
      if(result?._obj==='error')throw new Error('Cannot undo layer selection');
    },{commandName:'PS-AI · Check selection undo'});
    if(doc.selection.bounds||doc.activeHistoryState.id!==history||doc.layers.length!==layerCount||doc.activeLayers[0].id!==original)
      throw new Error('Undo did not restore the selection and layer state');
    let staleRejected=false;
    try{adapter.assertSubmissionSource(capture);}catch(error){staleRejected=(error as any).code==='source-changed';}
    if(!staleRejected)throw new Error('Stale capture accepted after undo');
    return {depth,feather,selection:after.selection,undo:true,staleRejected};
  }finally{
    await ps.core.executeAsModal(async()=>{
      const doc=owned();
      if(doc)await doc.closeWithoutSaving();
      if(previous&&Array.from(ps.app.documents as any[]).some(d=>d.id===previous.id))ps.app.activeDocument=previous;
    },{commandName:'PS-AI · Close generated selection check'});
  }
}
