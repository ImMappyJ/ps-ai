import test from 'node:test';
import assert from 'node:assert/strict';
import {panelHarness} from './uxp-harness';
import {defaultSettings} from '../src/infrastructure/config/profile';
import {decodePng,encodePng} from '../src/imaging/image';

async function ready(count=1){
  const h=await panelHarness({settings:defaultSettings()});
  await h.wait();h.el('count').value=String(count);h.el('resolution').value='32';
  h.click('generate');await h.wait();
  return h;
}

test('comparison reads only the saved source, keeps the candidate immutable and never writes to Photoshop',async()=>{
  const h=await ready();
  try{
    assert.equal(h.records()[0].state,'ready');
    const raw=h.el('detail-preview').getAttribute('src'),id=h.records()[0].id;
    const input=h.files[id+'-source.png'] as Uint8Array;
    const original=decodePng(input),stored=Buffer.from(h.files[id+'-output.png'] as Uint8Array);
    const reads=h.pixelRequests.length,requests=h.requests.length;
    assert.equal(h.el('comparison-controls').style.display,'block');
    h.click('compare-split');await h.wait();
    const url=h.el('comparison-source').getAttribute('src');
    assert.match(url,/^data:image\/png;base64,/);
    const before=decodePng(new Uint8Array(Buffer.from(url.split(',')[1],'base64')));
    assert.equal(before.width,decodePng(new Uint8Array(Buffer.from(raw.split(',')[1],'base64'))).width);
    assert.equal(before.rgba[0],original.rgba[0]);
    const fileReads=h.fileReads.length;
    h.el('comparison-divider').value=37;h.event('comparison-divider','input');
    assert.equal(h.el('comparison-mask').style.width,'37%');
    h.click('compare-source');await h.wait();
    assert.equal(h.el('apply').disabled,true);assert.equal(h.el('export').disabled,true);
    assert.equal(h.el('comparison-mask').style.width,'100%');
    assert.equal(h.el('comparison-source').getAttribute('src'),url);
    h.click('compare-candidate');await h.wait();
    assert.equal(h.el('comparison-mask').style.display,'none');
    assert.equal(h.el('detail-preview').getAttribute('src'),raw);
    assert.equal(h.el('apply').disabled,false);
    assert.equal(h.fileReads.length,fileReads);
    assert.equal(h.pixelRequests.length,reads);assert.equal(h.requests.length,requests);
    assert.deepEqual(Buffer.from(h.files[id+'-output.png'] as Uint8Array),stored);
    assert.equal(h.appliedLayers.length,0);
  }finally{await h.close();}
});
test('a late comparison read cannot overwrite another candidate',async()=>{
  const h=await ready(2);
  try{
    const name=h.records().find(r=>r.id===h.posts[1].prompt_id)!.id+'-source.png';
    h.holdFileRead(name);h.click('compare-split');
    await new Promise(r=>setTimeout(r,30));
    h.el('candidate-select').value='0';h.change('candidate-select');h.releaseFileRead(name);await h.wait();
    assert.equal(h.el('comparison-mask').style.display,'none');
    assert.equal(h.el('comparison-source').getAttribute('src'),null);
    assert.equal(h.el('compare-candidate').getAttribute('aria-pressed'),'true');
    assert.equal(h.el('detail-frame').getAttribute('aria-busy'),'false');
    assert.equal(h.el('candidate-select').value,'0');
  }finally{await h.close();}
});
test('a same-size, unrelated original fails closed for comparison while PNG export stays available',async()=>{
  const h=await ready();
  try{
    const name=h.records()[0].id+'-source.png',source=decodePng(h.files[name] as Uint8Array);
    source.rgba[1]^=5;h.files[name]=encodePng(source);
    h.click('compare-source');await h.wait();
    assert.equal(h.el('compare-candidate').getAttribute('aria-pressed'),'true');
    assert.equal(h.el('comparison-source').getAttribute('src'),null);
    assert.equal(h.el('detail-frame').getAttribute('aria-busy'),'false');
    assert.equal(h.el('detail-preview').style.visibility,'visible');
    assert.equal(h.el('export').disabled,false);assert.equal(h.records()[0].state,'ready');
    assert.equal(h.appliedLayers.length,0);
    assert.match(h.el('comparison-note').textContent,/原图/);
  }finally{await h.close();}
});
test('text-to-selection keeps its original target private and offers no source comparison',async()=>{
  const h=await panelHarness({settings:defaultSettings()});
  try{
    await h.wait();h.click('tab-t2i');h.el('destination').value='selection';h.change('destination');h.el('resolution').value='32';
    h.click('generate');await h.wait();
    assert.equal(h.uploads.length,0);assert.equal(h.posts.length,1);
    assert.equal(h.el('comparison-controls').style.display,'none');
  }finally{await h.close();}
});

test('apply releases stale create thumbnails and undo or a document switch hides the opacity control',async()=>{
  const h=await ready(2);
  try{
    h.click('nav-results');
    const doc=h.ps.app.activeDocument;
    assert.equal(h.el('selection-previews').style.display,'flex');
    h.click('apply');await h.wait();
    assert.equal(h.appliedLayers.length,1);
    assert.equal(h.el('selection-previews').style.display,'none');
    assert.equal(h.el('source-preview').getAttribute('src'),null);
    assert.equal(h.el('applied-opacity').style.display,'flex');
    const applied=h.appliedLayers[0].layer;
    h.el('opacity').value='43';h.change('opacity');await h.wait();
    assert.equal(applied.opacity,43);
    const previous=h.el('candidate-select').value;
    h.el('candidate-select').value=previous==='0'?'1':'0';h.change('candidate-select');await h.wait();
    assert.equal(h.el('applied-opacity').style.display,'none');
    h.el('candidate-select').value=previous;h.change('candidate-select');await h.wait();
    assert.equal(Number(h.el('opacity').value),43);
    const reads=h.pixelRequests.length;
    h.switchDocument(22);h.focus('compare-split');
    assert.equal(h.el('applied-opacity').style.display,'none');
    h.switchDocument(doc.id);h.focus('compare-split');
    assert.equal(h.el('applied-opacity').style.display,'flex');
    doc.activeHistoryState.id++;
    h.focus('compare-split');
    assert.equal(h.el('applied-opacity').style.display,'none');
    assert.equal(h.el('opacity').disabled,true);
    doc.activeHistoryState.id--;doc.layers=doc.layers.filter((l:any)=>l.id!==applied.id);
    h.focus('compare-split');assert.equal(h.el('opacity').disabled,true);
    assert.equal(h.pixelRequests.length,reads);
  }finally{await h.close();}
});

test('narrow range actions keep explicit full labels and short visible copy',async()=>{
  const h=await panelHarness({panelWidth:300});
  try{
    await h.wait();h.click('capture');await h.wait();
    assert.equal(h.el('restore-selection').textContent,'恢复上次选区');
    assert.equal(h.el('restore-selection').getAttribute('aria-label'),'恢复上次选区并重新读取');
    assert.match(h.el('layer-selection').getAttribute('title'),/替换选区/);
    h.setPanelWidth(525);
    assert.equal(h.el('restore-selection').textContent,'恢复上次选区并重新读取');
  }finally{await h.close();}
});

test('a visible applied result notices an undo without a Photoshop notification or a focus event',async()=>{
  const h=await ready();
  try{
    h.click('nav-results');h.click('apply');await h.wait();
    assert.equal(h.el('applied-opacity').style.display,'flex');
    const doc=h.ps.app.activeDocument,reads=h.pixelRequests.length;
    doc.activeHistoryState.id--;
    doc.layers=doc.layers.filter((l:any)=>l.id!==h.appliedLayers[0].layer.id);
    await new Promise(resolve=>setTimeout(resolve,1100));
    assert.equal(h.el('applied-opacity').style.display,'none');
    assert.equal(h.pixelRequests.length,reads);
  }finally{await h.close();}
});
test('manually choosing the second candidate wins over a deferred jump to the first',async()=>{
  const h=await panelHarness({settings:defaultSettings()});
  try{
    await h.wait();h.el('resolution').value='32';h.el('count').value='2';h.focus('prompt');
    h.click('generate');await h.wait();h.click('nav-results');
    h.el('candidate-select').value='1';h.change('candidate-select');await h.wait();
    h.blur();await new Promise(resolve=>setTimeout(resolve,60));
    assert.equal(h.el('candidate-select').value,'1');
    assert.match(h.el('candidate-caption').textContent,/2 \/ 2/);
  }finally{await h.close();}
});
