import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {defaultSettings} from '../src/infrastructure/config/profile';
import {panelHarness} from './uxp-harness';

function panel(width=300){
  return panelHarness({panelWidth:width,settings:defaultSettings(),uxpSelect:true});
}

test('output follows available space until explicitly folded, without resetting options or expanding advanced controls',async()=>{
  const h=await panel();
  try{
    await h.wait();
    const generation=h.el('generation-body'),toggle=h.el('toggle-generation');
    assert.equal(generation.style.display,'none');
    h.click('quantity-4');h.el('resolution').value='768';h.change('resolution');
    assert.equal(h.el('quantity-4').getAttribute('aria-pressed'),'true');
    h.setPanelWidth(680);
    assert.equal(generation.style.display,'block');
    assert.equal(toggle.getAttribute('aria-expanded'),'true');
    assert.equal(h.el('advanced-body').style.display,'none');
    h.setPanelWidth(600);
    assert.equal(generation.style.display,'none');
    h.click('toggle-generation');h.setPanelWidth(800);h.setPanelWidth(300);
    assert.equal(generation.style.display,'block');
    h.click('toggle-generation');h.setPanelWidth(720);
    assert.equal(generation.style.display,'none');
    assert.equal(h.el('resolution').value,'768');
    assert.equal(h.el('count').value,'4');
    h.el('count').value='2';h.change('count');
    assert.equal(h.el('quantity-4').getAttribute('aria-pressed'),'false');
    assert.equal(h.el('quantity-2').getAttribute('aria-pressed'),'true');
    assert.equal(h.requests.length,0);
  }finally{await h.close();}
});

test('mode, optional tools and inline submission details have separate state and preserve the draft',async()=>{
  const h=await panel();
  try{
    await h.wait();
    const draft='深海蓝\nPreserve the seams';
    h.el('prompt').value=draft;h.event('prompt','input');
    h.click('mode-background');h.click('tab-local');
    assert.equal(h.el('mode').value,'background');
    assert.equal(h.el('mode-background').getAttribute('aria-pressed'),'true');
    assert.match(h.el('mode-background').getAttribute('aria-label'),/主体/);
    assert.match(h.el('selection-instruction').textContent,/整张画布/);
    assert.equal(h.el('mode-help').style.display,'none');
    h.click('toggle-mode-help');
    assert.equal(h.el('mode-help').style.display,'block');
    h.click('mode-edit');
    assert.equal(h.el('mode-help').style.display,'none');
    h.click('toggle-presets');h.el('preset-category').value='landscape';h.change('preset-category');
    h.click('toggle-edges');h.el('edge-blend').value='17';
    assert.equal(h.el('presets-body').style.display,'none');
    assert.equal(h.el('edges-body').style.display,'block');
    h.click('toggle-reference');h.click('review-inputs');
    assert.equal(h.el('submission-info').style.display,'block');
    assert.equal(h.el('review-inputs').getAttribute('aria-controls'),'submission-info');
    assert.equal(h.el('generation-body').style.display,'none');
    h.el('language').value='en-US';h.change('language');await h.wait();
    assert.equal(h.el('reference-body').style.display,'block');
    assert.equal(h.el('toggle-edges').getAttribute('aria-expanded'),'false');
    assert.doesNotMatch(h.el('submission-info').textContent,/[一-龥]/);
    assert.equal(h.el('review-inputs').getAttribute('aria-expanded'),'true');
    h.click('review-inputs');h.click('toggle-presets');
    assert.equal(h.el('submission-info').style.display,'none');
    assert.equal(h.el('preset-category').value,'landscape');
    assert.equal(h.el('edge-blend').value,'17');
    assert.equal(h.el('prompt').value,draft);
    assert.equal(h.posts.length+h.uploads.length+h.pixelRequests.length,0);
    assert.deepEqual(h.errors,[]);
  }finally{await h.close();}
});

test('hiding a preview never recaptures pixels and cannot keep a stale source valid',async()=>{
  const h=await panel();
  try{
    await h.wait();h.click('capture');await h.wait();
    const reads=h.pixelRequests.length,src=h.el('source-preview').src;
    assert.ok(reads>0&&src);
    h.click('toggle-preview');h.click('toggle-source-info');
    assert.equal(h.el('preview-block').style.display,'none');
    assert.equal(h.el('source-details').style.display,'block');
    assert.match(h.el('source-info').textContent,/×/);
    h.click('toggle-preview');
    assert.equal(h.el('source-preview').src,src);
    assert.equal(h.pixelRequests.length,reads);
    h.click('toggle-preview');
    h.switchDocument(77);h.click('nav-create');
    assert.equal(h.el('selection-previews').style.display,'none');
    assert.equal(h.el('toggle-preview').style.display,'none');
    assert.match(h.el('source-info').textContent,/改变/);
    assert.equal(h.el('source-details').style.display,'block');
    assert.equal(h.pixelRequests.length,reads);
    assert.equal(h.posts.length,0);
  }finally{await h.close();}
});

test('prompt escape respects composition and keyboard navigation stays on tabs',async()=>{
  const h=await panel();
  try{
    await h.wait();h.click('expand-prompt');
    const expanded=()=>h.el('expand-prompt').getAttribute('aria-expanded');
    h.event('prompt','keydown',{key:'Escape',isComposing:true});
    h.event('prompt','keydown',{key:'Escape',keyCode:229});
    assert.equal(expanded(),'true');
    h.event('prompt','keydown',{key:'Escape'});
    assert.equal(expanded(),'false');
    h.event('prompt','keydown',{key:'ArrowRight'});
    h.event('nav-create','keydown',{key:'End',ctrlKey:true});
    assert.equal(h.el('nav-create').getAttribute('aria-selected'),'true');
    for(const [from,key,to] of [['create','ArrowLeft','settings'],['settings','Home','create'],['create','ArrowRight','results'],['results','End','settings']]){
      h.event('nav-'+from,'keydown',{key});
      assert.equal(h.el('nav-'+from).getAttribute('tabindex'),'-1');
      assert.equal(h.el('nav-'+to).getAttribute('tabindex'),'0');
      assert.equal(h.el('view-'+to).getAttribute('aria-hidden'),'false');
    }
    assert.equal(h.posts.length,0);
    assert.deepEqual(h.errors,[]);
  }finally{await h.close();}
});

test('previous and next stop at the ends and never submit or apply a result',async()=>{
  const h=await panel();
  try{
    await h.wait();h.el('resolution').value='32';h.el('prompt').value='indigo';
    h.click('quantity-2');h.click('generate');await h.wait();h.click('nav-results');
    assert.equal(h.el('candidate-traversal').style.display,'flex');
    const select=h.el('candidate-select');
    select.value='0';h.change('candidate-select');await h.wait();
    assert.equal(h.el('previous-result').disabled,true);
    h.click('next-result');
    assert.equal(h.el('detail-frame').getAttribute('aria-busy'),'true');
    assert.equal(h.el('apply').disabled,true,'a queued click cannot apply an unseen candidate');
    h.click('apply');await h.wait();
    assert.equal(h.el('detail-frame').getAttribute('aria-busy'),'false');
    assert.equal(h.el('apply').disabled,false);
    assert.equal(select.value,'1');
    assert.equal(h.el('next-result').disabled,true);
    h.click('next-result');h.click('previous-result');await h.wait();
    assert.equal(select.value,'0');
    assert.equal(h.el('previous-result').disabled,true);
    assert.equal(h.posts.length,2);
    assert.equal(h.appliedLayers.length,0);
    assert.deepEqual(h.errors,[]);
  }finally{await h.close();}
});

test('a newly opened editor is revealed without hiding its toggle or moving on an obsolete layout',async()=>{
  const h=await panel();
  try{
    await h.wait();
    const page=h.el('view-create');
    page.scrollTop=0;
    page.getBoundingClientRect=()=>({top:50,bottom:300,height:250});
    function rect(id:string,top:number,bottom:number){
      h.el(id).getBoundingClientRect=()=>({top:top-page.scrollTop,bottom:bottom-page.scrollTop,height:bottom-top});
    }
    rect('toggle-presets',250,278);rect('presets-body',284,700);
    rect('toggle-edges',250,278);rect('edges-body',284,400);
    h.click('toggle-presets');
    await new Promise(resolve=>setTimeout(resolve,65));
    assert.ok(page.scrollTop>170&&page.scrollTop<=200,'opening a long tool leaves its button visible');
    page.scrollTop=0;h.click('toggle-edges');
    await new Promise(resolve=>setTimeout(resolve,65));
    assert.ok(page.scrollTop>=100&&page.scrollTop<=120,'opening a smaller tool scrolls only enough to reveal it');
    page.scrollTop=0;
    h.click('toggle-presets');h.click('toggle-presets');
    page.scrollTop=0;
    await new Promise(resolve=>setTimeout(resolve,65));
    assert.equal(page.scrollTop,0,'closing cancels any pending movement');
    assert.equal(h.posts.length,0);
  }finally{await h.close();}
});

test('a delayed UXP layout reveals the whole preset list and respects manual scrolling',async()=>{
  const h=await panel();
  try{
    const page=h.el('view-create');
    page.scrollTop=0;
    page.getBoundingClientRect=()=>({top:67,bottom:346,height:279});
    h.el('toggle-presets').getBoundingClientRect=()=>({top:299-page.scrollTop,bottom:327-page.scrollTop,height:28});
    let samples=0;
    h.el('presets-body').getBoundingClientRect=()=>++samples===1
      ?{top:0,bottom:0,height:0}
      :{top:333-page.scrollTop,bottom:491-page.scrollTop,height:158};
    h.click('toggle-presets');
    await new Promise(resolve=>setTimeout(resolve,180));
    assert.equal(page.scrollTop,151);
    h.click('toggle-presets');
    page.scrollTop=samples=0;h.click('toggle-presets');
    page.scrollTop=35;
    await new Promise(resolve=>setTimeout(resolve,180));
    assert.equal(page.scrollTop,35);
  }finally{await h.close();}
});

test('typing within a nonblank prompt leaves the plan and all output controls untouched',async()=>{
  const h=await panel();
  try{
    await h.wait();
    h.click('connect');await h.wait();h.click('nav-create');
    h.click('capture');await h.wait();
    const input=h.el('prompt'),guide=h.el('workflow-guide'),requests=h.requests.length;
    input.value='blue';h.event('prompt','input');
    assert.equal(guide.getAttribute('data-step'),'ready');
    let updates=0;
    const set=guide.setAttribute.bind(guide);
    guide.setAttribute=(key:string,value:string)=>{if(key==='data-step')updates++;set(key,value);};
    for(const suffix of [' ','s','k','y']){
      input.value+=suffix;h.event('prompt','input');
    }
    assert.equal(updates,0,'typing should not re-render the panel on every letter');
    input.value='  ';h.event('prompt','input');
    assert.equal(guide.getAttribute('data-step'),'prompt');
    assert.equal(h.requests.length,requests);
    assert.equal(h.posts.length,0);
  }finally{await h.close();}
});

test('choosing a preset returns to the editable draft and never changes the source image',async()=>{
  const h=await panel(360);
  try{
    await h.wait();h.click('toggle-presets');
    h.el('prompt').value='literal draft';
    h.el('preset-category').value='landscape';h.change('preset-category');
    h.el('photo-preset').value='landscape-sunset';h.change('photo-preset');
    assert.equal(h.el('prompt').value,'literal draft');
    h.click('apply-photo-preset');await h.wait();
    assert.equal(h.el('presets-body').style.display,'none');
    assert.match(h.el('prompt').value,/日落/);
    assert.equal(h.posts.length+h.pixelRequests.length+h.appliedLayers.length,0);
    assert.equal(h.el('photo-preset').value,'landscape-sunset');
  }finally{await h.close();}
});

test('an independent candidate promotes its existing new-document action and never writes into the source',async()=>{
  const h=await panel(360);
  try{
    await h.wait();
    const writes:number[]=[],host=h.ps as any;
    host.constants.NewDocumentMode={RGB:'RGB'};host.constants.DocumentFill={TRANSPARENT:'transparent'};
    host.app.createDocument=async()=>({id:911,createLayer:async()=>({id:12})});
    host.imaging.putPixels=async({documentID}:{documentID:number})=>{writes.push(documentID);};
    const open=h.el('new-document');
    h.click('tab-t2i');h.el('prompt').value='a blue sphere';h.el('resolution').value='32';
    h.click('generate');await h.wait();h.click('nav-results');
    assert.equal(h.el('apply').disabled,true);
    assert.equal(h.el('apply').style.display,'none');
    assert.equal(open.parentElement.id,'result-action');
    assert.ok(open.classList.contains('primary'));
    assert.equal(open.disabled,false);
    assert.deepEqual(writes,[]);
    h.click('new-document');await h.wait();
    assert.deepEqual(writes,[911]);
    assert.equal(h.appliedLayers.length,0);
    assert.equal(h.posts.length,1);
    h.click('back-to-editor');h.click('tab-local');h.click('generate');await h.wait();h.click('nav-results');
    assert.equal(open,h.el('new-document'));
    assert.equal(open.parentElement.id,'result-secondary');
    assert.ok(!open.classList.contains('primary'));
    assert.equal(h.el('apply').style.display,'block');
    assert.equal(h.el('apply').disabled,false);
    assert.deepEqual(writes,[911]);
    assert.deepEqual(h.errors,[]);
  }finally{await h.close();}
});

test('theme text, active choices, primary action and focus accents keep contrast across Photoshop themes',async()=>{
  const css=await readFile('plugin/style.css','utf8');
  const themes=Array.from(css.matchAll(/body\s*\{([^}]*--bg:[^}]*)\}/g),m=>
    Object.fromEntries(Array.from(m[1].matchAll(/--([\w-]+):#([0-9a-f]{6})/g),entry=>[entry[1],entry[2]])));
  assert.equal(themes.length,2);
  const luminance=(code:string)=>{
    const [r,g,b]=code.match(/../g)!.map(channel=>parseInt(channel,16)/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4);
    return .2126*r+.7152*g+.0722*b;
  };
  for(const theme of themes){
    const colors={...themes[0],...theme,white:'ffffff'} as Record<string,string>;
    for(const [item,bg,min] of [['text','bg',4.5],['muted','surface',4.5],['active','selected',4.5],
      ['warning','bg',4.5],['error','alert-bg',4.5],['white','primary',4.5],['white','primary-hover',4.5],
      ['focus','bg',4.5],['brand','surface',3]] as const){
      const a=luminance(colors[item]),b=luminance(colors[bg]);
      assert.ok((Math.max(a,b)+.05)/(Math.min(a,b)+.05)>=min,item+' on '+bg+' ('+colors.bg+')');
    }
  }
});
