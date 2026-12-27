import test from 'node:test';
import assert from 'node:assert/strict';
import {convertDepth,decodePng,expandPixels,maskRaster,resize,resizeEditMask,rasterMax,type Raster} from '../src/imaging/image';
import {rangePreview} from '../src/features/editing/range-preview';
import {displayPreview} from '../src/app/panel-view';
import {readSelectionPlane,mask16} from '../src/imaging/selection-plane';

function pixels(width:number,height:number,bits:8|16):Raster{
  const rgba=bits===16?new Uint16Array(width*height*4):new Uint8Array(width*height*4);
  let state=79321;
  for(let i=0;i<rgba.length;i++){
    state=Math.imul(1664525,state)+1013904223>>>0;
    rgba[i]=i%4===3&&(i<20||i%11===0)?0:state>>>10;
  }
  return {width,height,rgba};
}

// Scalar reference using the previous ordered straight-alpha interpolation.
function reference(image:Raster,width:number,height:number){
  const {rgba, width:sw,height:sh}=image;
  if(width===sw&&height===sh)return rgba.slice();
  const out=rgba instanceof Uint16Array?new Uint16Array(width*height*4):new Uint8Array(width*height*4);
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
    const sx=Math.max(0,Math.min(sw-1,(x+.5)*sw/width-.5));
    const sy=Math.max(0,Math.min(sh-1,(y+.5)*sh/height-.5));
    const l=Math.floor(sx),u=Math.floor(sy),r=Math.min(sw-1,l+1),b=Math.min(sh-1,u+1);
    const dx=sx-l,dy=sy-u,index=[u*sw+l,u*sw+r,b*sw+l,b*sw+r];
    const w=[(1-dx)*(1-dy),dx*(1-dy),(1-dx)*dy,dx*dy];
    const alpha=index.reduce((s,p,k)=>s+rgba[p*4+3]*w[k],0);
    const at=(y*width+x)*4;
    out[at+3]=Math.round(alpha);
    if(alpha)for(let c=0;c<3;c++){
      const sum=index.reduce((s,p,k)=>s+rgba[p*4+c]*rgba[p*4+3]*w[k],0);
      out[at+c]=Math.round(sum/alpha);
    }
  }
  return out;
}

for(const bits of [8,16] as const)test(bits+' bit resize, guides and sampled overlays match the full-size reference without mutation',async()=>{
  for(const [w,h,tw,th] of [[1,1,7,5],[1,9,4,6],[23,1,9,3],[3,4,3,4],[17,11,4,5],[7,9,21,36],[33,32,22,17]]){
    const image=pixels(w,h,bits),saved=image.rgba.slice();
    const edit=Uint8Array.from({length:w*h},(_,i)=>i*53),protection=edit.slice().reverse();
    const resized=resize(image,tw,th),expected=reference(image,tw,th);
    assert.deepEqual(resized.rgba,expected);
    assert.notEqual(resized.rgba.buffer,image.rgba.buffer);
    assert.deepEqual(maskRaster(resizeEditMask(edit,w,h,tw,th),tw,th).rgba,reference(maskRaster(edit,w,h),tw,th));
    const scale=255/rasterMax(image);
    assert.deepEqual(convertDepth(image,8).rgba,Uint8Array.from(image.rgba,v=>Math.round(v*scale)));
    const original=rangePreview(image,edit,protection);
    for(const longest of [1,3,8,17,256]){
      const rendered=rangePreview(image,edit,protection,longest);
      const factor=Math.min(1,longest/Math.max(w,h));
      assert.deepEqual(rendered.rgba,reference(original,Math.max(1,Math.round(w*factor)),Math.max(1,Math.round(h*factor))));
    }
    await displayPreview(image,Math.max(w,h));assert.deepEqual(image.rgba,saved);
    assert.deepEqual(mask16(edit),Uint16Array.from(edit,v=>v*257));
  }
});

test('chunked preview base64 round-trips multi-chunk PNGs and cannot mutate straight alpha',async()=>{
  const input=pixels(168,130,8),saved=input.rgba.slice();
  const url=await displayPreview(input);
  const bytes=Buffer.from(url.split(',')[1],'base64');
  assert.ok(bytes.length>12288*2);
  const display=decodePng(new Uint8Array(bytes));
  assert.equal(display.width,input.width);assert.equal(display.height,input.height);
  assert.deepEqual(input.rgba,saved);
});

test('cropped Photoshop selection levels match opaque gray RGBA interpolation without RGBA allocations',()=>{
  const native=new Uint8Array([0,128,255,254,64,9]);
  for(const level of [0,1,2]){
    for(const input of [native,mask16(native),Float32Array.from(native,v=>v/255)]){
      const depth=input.BYTES_PER_ELEMENT*8;
      const actual={left:2,top:1,right:5,bottom:3};
      for(const bounds of [{left:1,top:0,right:13,bottom:6},{left:3,top:1,right:8,bottom:4},actual]){
        const expected=expandPixels(maskRaster(native,3,2),actual,bounds,level);
        const result=readSelectionPlane(input,depth,3,2,actual,bounds,level);
        assert.deepEqual(result,expected.rgba.filter((_,i)=>i%4===0));
      }
    }
  }
  const b={left:0,top:0,right:3,bottom:2};
  assert.throws(()=>readSelectionPlane(native,8,4,2,b,b,0));
  assert.throws(()=>readSelectionPlane(native,8,3,2,b,b,-1));
  assert.throws(()=>readSelectionPlane(new Float32Array(6).fill(NaN),32,3,2,b,b,0));
});
