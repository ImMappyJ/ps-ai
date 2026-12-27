import test from 'node:test';
import assert from 'node:assert/strict';
import {planTask,inputSlot,modelRestriction,type TaskOptions} from '../src/generation/task-plan';
import {panelHarness} from './uxp-harness';
import {defaultSettings} from '../src/infrastructure/config/profile';
import {inspectDocument,selectLayerPixels} from '../src/infrastructure/photoshop/document-context';

const local:TaskOptions={workspace:'local',mode:'edit',destination:'selection',backend:'comfyui',guide:true,hasReference:false,preserveAlpha:true,alignSubject:true,matchColor:false};
test('a local target and the pixels sent for inference have independent scopes',()=>{
  const selection=planTask({...local,workspace:'t2i',mode:'t2i'});
  assert.equal(selection.target,'selection');assert.deepEqual(selection.roles,[]);assert.equal(selection.sendScope,'none');
  assert.equal(planTask({...local,workspace:'t2i',mode:'t2i',destination:'document'}).target,'none');
  const background=planTask({...local,mode:'background'});
  assert.equal(background.target,'subject');assert.equal(background.sendScope,'document');assert.deepEqual(background.roles,['source']);
  assert.deepEqual(planTask({...local,mode:'background',backend:'gateway'}).roles,['source','guide']);
  const portrait=planTask({...local,mode:'reference',hasReference:true});
  assert.deepEqual(portrait.roles,['source','guide','reference']);
  assert.equal(portrait.sendScope,'region');
  const whole=planTask({...local,mode:'relight',relightScope:'document'});
  assert.equal(whole.target,'document');assert.equal(whole.captureOptions.selection,'document');
  const effect=planTask({...local,workspace:'cosplay',mode:'effect',hasReference:true,context:'subject-v1',placement:{scope:'document',version:'subject-v1',occlusion:'behind'}});
  assert.equal(effect.sendScope,'document');assert.deepEqual(effect.roles,['source','subject','placement']);
  assert.deepEqual(effect.roles.map(inputSlot),['source','guide','reference']);
  assert.match(modelRestriction(effect,{operations:['asset'],assetContexts:['subject-v1'],maxInputImages:2} as any)!,/图片数量/);
  assert.match(modelRestriction(effect,{operations:['asset'],maxInputImages:3} as any)!,/素材/);
  assert.throws(()=>planTask({...local,mode:'effect',context:'subject-v1'}));
});
test('document inspection never reads pixels and whole-canvas work does not touch selection DOM',()=>{
  let reads=0;
  const doc:any={id:1,width:1024,height:768,mode:'G',bitsPerChannel:16,get selection(){reads++;throw Error('No selection DOM');}};
  const ps:any={app:{documents:[doc],activeDocument:doc},constants:{DocumentMode:{RGB:'R',GRAYSCALE:'G'},BitsPerChannelType:{EIGHT:8,SIXTEEN:16}}};
  assert.deepEqual(inspectDocument(ps,true),{state:'ready',documentId:1,width:1024,height:768,mode:'Grayscale',depth:16,layerSelection:false});
  assert.equal(reads,0);
  assert.equal(inspectDocument(ps).state,'unavailable');
  doc.quickMaskMode=true;assert.equal(inspectDocument(ps).state,'quick-mask');
  doc.quickMaskMode=false;doc.mode='CMYK';assert.equal(inspectDocument(ps).state,'unsupported');
  doc.width=31000;assert.equal(inspectDocument(ps).state,'oversize');
  ps.app.documents=[];assert.equal(inspectDocument(ps).state,'empty');
  assert.equal(reads,1);
});

test('layer transparency is explicit, undoable and empty layers restore the prior selection',async()=>{
  const h=await panelHarness({settings:defaultSettings(),showPanel:false});
  try{
    const doc=h.ps.app.activeDocument;doc.activeLayers=[doc.layers[0]];
    const mask=new Uint8Array(doc.width*doc.height);mask[0]=128;mask[1]=255;
    let empty=false;
    Object.defineProperty(doc,'selection',{get:()=>({bounds:h.selectionState().bounds,load:async(layer:any)=>{
      assert.equal(layer,doc.layers[0]);
      h.setSelection(empty?{mask:new Uint8Array(mask.length),bounds:null as any}:{mask,bounds:{left:0,top:0,right:2,bottom:1}});
    }})});
    h.showPanel();await h.wait();
    assert.equal(h.el('layer-selection').disabled,false);
    h.click('layer-selection');await h.wait();
    assert.deepEqual(h.selectionState().mask,mask);assert.match(h.el('document-context').textContent,/2×1/);
    empty=true;h.click('layer-selection');await h.wait();
    assert.deepEqual(h.selectionState().mask,mask);
    assert.deepEqual(h.selectionTransactions,[['suspend',11],['resume',11,true],['suspend',11],['resume',11,false]]);
    assert.equal(h.pixelRequests.length+h.requests.length+h.posts.length,0);
    doc.activeLayers.push({id:99});
    await assert.rejects(selectLayerPixels(h.ps),{code:'unsupported'});
    doc.activeLayers.pop();
    const modal=h.ps.core.executeAsModal;
    h.ps.core.executeAsModal=(fn:any)=>{doc.activeLayers=[{id:88}];return modal(fn);};
    await assert.rejects(selectLayerPixels(h.ps),{code:'source-changed'});
    assert.equal(h.selectionTransactions.length,4);
  }finally{await h.close();}
});

test('disclosure follows the actual destination and survives language and scope changes without requests',async()=>{
  const h=await panelHarness({settings:defaultSettings()});
  try{
    await h.wait();assert.match(h.el('send-summary').textContent,/本机 ComfyUI/);
    h.el('mode').value='background';h.change('mode');assert.match(h.el('send-summary').textContent,/整张画布/);
    assert.doesNotMatch(h.el('send-summary').textContent,/范围图/);
    h.click('tab-t2i');h.el('destination').value='selection';h.change('destination');
    assert.match(h.el('send-summary').textContent,/仅文字/);assert.match(h.el('submission-info').textContent,/不上传/);
    h.el('language').value='en-US';h.change('language');await h.wait();
    assert.doesNotMatch(h.el('send-summary').textContent+h.el('submission-info').textContent,/[\u4e00-\u9fff]/);
    h.el('backend-url').value='http://localhost:8190';h.event('backend-url','input');
    assert.doesNotMatch(h.el('send-summary').textContent,/ComfyUI/);
    assert.equal(h.requests.length+h.pixelRequests.length,0);
  }finally{await h.close();}
});
