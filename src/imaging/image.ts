import UPNG from 'upng-js';
import {validatePngColor,ColorContractError} from './color';
import {checkedPixelPng} from './png-decode';
import {encodeRgba16} from './png16';
import {checkDocumentSize} from './budget';

export interface Bounds { left:number; top:number; right:number; bottom:number }
export interface Raster { width:number; height:number; rgba:Uint8Array|Uint16Array }
export function rasterDepth(image:Raster):8|16 {return image.rgba instanceof Uint16Array?16:8;}
export function rasterMax(image:Raster):255|65535 {return rasterDepth(image)===16?65535:255;}
export function pixelArray(image:Raster,length:number):Uint8Array|Uint16Array {return rasterDepth(image)===16?new Uint16Array(length):new Uint8Array(length);}
export function convertDepth(image:Raster,depth:8|16):Raster {
  if(depth===rasterDepth(image))return {...image,rgba:image.rgba.slice()};
  const scale=(depth===16?65535:255)/rasterMax(image),input=image.rgba;
  const rgba=depth===16?new Uint16Array(input.length):new Uint8Array(input.length);
  for(let i=0;i<input.length;i++)rgba[i]=Math.round(input[i]*scale);
  return {...image,rgba};
}
export const MAX_PIXELS=16_000_000;
export function checkSize(width:number,height:number):void {
  if(!Number.isInteger(width)||!Number.isInteger(height)||width<1||height<1||width*height>MAX_PIXELS) throw new Error('区域须为有效尺寸且不超过 1600 万像素');
}
export function effectiveMask(m:Uint8Array,p?:Uint8Array):Uint8Array {
  if(p&&p.length!==m.length) throw new Error('保护区尺寸与编辑区不同');
  if(!p)return m.slice();
  const out=new Uint8Array(m.length);
  for(let i=0;i<m.length;i++)out[i]=Math.round(m[i]*(255-p[i])/255);
  return out;
}
export function makeMapping(bounds:Bounds,resolution:number):{bounds:Bounds;width:number;height:number} {
  const w=bounds.right-bounds.left,h=bounds.bottom-bounds.top;checkDocumentSize(w,h);
  if(!Number.isInteger(resolution)||resolution<32||resolution>2048||resolution%32) throw new Error('分辨率须为 32 的倍数，范围 32–2048');
  const ratio=w/h;
  const width=Math.max(32,Math.round(Math.sqrt(resolution*resolution*ratio)/32)*32);
  const height=Math.max(32,Math.round(Math.sqrt(resolution*resolution/ratio)/32)*32);
  checkSize(width,height);return {bounds:{...bounds},width,height};
}
function buffer(bytes:Uint8Array):ArrayBuffer {return new Uint8Array(bytes).buffer;}
export function encodePng(image:Raster):Uint8Array {
  checkSize(image.width,image.height);
  if(image.rgba.length!==image.width*image.height*4) throw new Error('RGBA 缓冲区尺寸错误');
  if(image.rgba instanceof Uint16Array)return encodeRgba16(image.width,image.height,image.rgba);
  // UPNG's undocumented final flag avoids palette conversion and retains straight RGBA.
  const encode=UPNG.encode as unknown as (...args:unknown[])=>ArrayBuffer;
  return new Uint8Array(encode([buffer(image.rgba)],image.width,image.height,0,undefined,true));
}
export function decodePng(bytes:Uint8Array,options:{allowUntagged?:boolean}={}):Raster {
  try {
  const sig=[137,80,78,71,13,10,26,10];
  if(bytes.length<33||sig.some((x,i)=>bytes[i]!==x)) throw new Error('需要有效 PNG 图片');
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);checkSize(view.getUint32(16),view.getUint32(20));
  if(![8,16].includes(bytes[24])) throw new Error('仅支持 RGB / RGBA 8/16-bit PNG');
  validatePngColor(bytes,options.allowUntagged);
  const checked=checkedPixelPng(bytes),image=UPNG.decode(buffer(checked.bytes));
  if(image.frames.length>1) throw new Error('不支持动画 PNG');
  if(bytes[24]===16){
    const channels=bytes[25]===6?4:3,raw=new Uint8Array(image.data),values=new DataView(raw.buffer,raw.byteOffset,raw.byteLength),rgba=new Uint16Array(image.width*image.height*4);
    for(let p=0;p<image.width*image.height;p++){for(let c=0;c<3;c++)rgba[p*4+c]=values.getUint16((p*channels+c)*2);rgba[p*4+3]=channels===4?values.getUint16((p*channels+3)*2):65535;}
    return {width:image.width,height:image.height,rgba};
  }
  if(checked.paletteEntries!==undefined&&new Uint8Array(image.data).subarray(0,image.width*image.height).some(value=>value>=checked.paletteEntries!))throw new Error('PNG 调色板索引无效');
  return {width:image.width,height:image.height,rgba:new Uint8Array(UPNG.toRGBA8(image)[0])};
  }catch(error){if(error instanceof ColorContractError)throw error;throw new ColorContractError('invalid-output',error instanceof Error?error.message:String(error));}
}
export function decodeModelPng(bytes:Uint8Array,template:string):Raster {
  // Pinned to the tested template, deliberately independent of a future default.
  const image=decodePng(bytes,{allowUntagged:template==='qwen21-local-v2-rgba'});
  const depth=template==='qwen21-local-v3-rgba16'?16:8;
  if(rasterDepth(image)!==depth)throw new ColorContractError('invalid-output',`PNG 位深与工作流不符，需要 ${depth}-bit，原始候选已保留`);
  return image;
}
export function resize(image:Raster,width:number,height:number):Raster {
  checkSize(width,height);checkSize(image.width,image.height);
  if(image.rgba.length!==image.width*image.height*4) throw new Error('RGBA 缓冲区尺寸错误');
  if(width===image.width&&height===image.height) return {...image,rgba:image.rgba.slice()};
  const rgba=pixelArray(image,width*height*4),input=image.rgba,sw=image.width,sh=image.height;
  // No per-pixel arrays. Keep the old weight order and straight-alpha rounding
  // for both 8- and 16-bit pixels, including fully transparent neighborhoods.
  for(let y=0;y<height;y++){
    const sy=Math.max(0,Math.min(sh-1,(y+.5)*sh/height-.5));
    const y0=Math.floor(sy),dy=sy-y0,top=y0*sw*4,bottom=Math.min(sh-1,y0+1)*sw*4;
    for(let x=0;x<width;x++){
      const sx=Math.max(0,Math.min(sw-1,(x+.5)*sw/width-.5));
      const x0=Math.floor(sx),dx=sx-x0,left=x0*4,right=Math.min(sw-1,x0+1)*4;
      const a=top+left,b=top+right,c=bottom+left,d=bottom+right;
      const wa=(1-dx)*(1-dy),wb=dx*(1-dy),wc=(1-dx)*dy,wd=dx*dy;
      const aa=input[a+3],ab=input[b+3],ac=input[c+3],ad=input[d+3];
      const alpha=aa*wa+ab*wb+ac*wc+ad*wd,i=(y*width+x)*4;
      rgba[i+3]=Math.round(alpha);
      if(alpha)for(let k=0;k<3;k++){
        const value=input[a+k]*aa*wa+input[b+k]*ab*wb+input[c+k]*ac*wc+input[d+k]*ad*wd;
        rgba[i+k]=Math.round(value/alpha);
      }
    }
  }
  return {width,height,rgba};
}

/** Match resize(maskRaster(...)) exactly, without retaining native RGBA
 * copies of grayscale planes. Existing masks depend on its tie rounding. */
export function resizeEditMask(mask:Uint8Array,sw:number,sh:number,width:number,height:number):Uint8Array {
  checkSize(sw,sh);checkSize(width,height);
  if(mask.length!==sw*sh)throw new Error('蒙版尺寸错误');
  if(sw===width&&sh===height)return mask.slice();
  const out=new Uint8Array(width*height);
  for(let y=0;y<height;y++){
    const sy=Math.max(0,Math.min(sh-1,(y+.5)*sh/height-.5)),y0=Math.floor(sy),dy=sy-y0;
    const top=y0*sw,bottom=Math.min(sh-1,y0+1)*sw;
    for(let x=0;x<width;x++){
      const sx=Math.max(0,Math.min(sw-1,(x+.5)*sw/width-.5)),left=Math.floor(sx),dx=sx-left,right=Math.min(sw-1,left+1);
      const a=(1-dx)*(1-dy),b=dx*(1-dy),c=(1-dx)*dy,d=dx*dy;
      const value=mask[top+left]*255*a+mask[top+right]*255*b+mask[bottom+left]*255*c+mask[bottom+right]*255*d;
      out[y*width+x]=Math.round(value/(255*a+255*b+255*c+255*d));
    }
  }
  return out;
}
export function expandPixels(image:Raster,actual:Bounds,requested:Bounds,level=0):Raster {
  if(!Number.isInteger(level)||level<0||level>10) throw new Error('缓存层级无效');
  const scale=2**level;
  const original={left:Math.round(actual.left*scale),top:Math.round(actual.top*scale),right:Math.round(actual.right*scale),bottom:Math.round(actual.bottom*scale)};
  const width=requested.right-requested.left,height=requested.bottom-requested.top;checkSize(width,height);
  const restored=image.width===original.right-original.left&&image.height===original.bottom-original.top?image:resize(image,original.right-original.left,original.bottom-original.top);
  const rgba=pixelArray(image,width*height*4);
  for(let y=Math.max(requested.top,original.top);y<Math.min(requested.bottom,original.bottom);y++) {
    const left=Math.max(requested.left,original.left),right=Math.min(requested.right,original.right);
    if(right<=left) continue;
    const start=((y-original.top)*restored.width+left-original.left)*4;
    rgba.set(restored.rgba.subarray(start,start+(right-left)*4),((y-requested.top)*width+left-requested.left)*4);
  }
  return {width,height,rgba};
}
export function maskRaster(mask:Uint8Array,width:number,height:number):Raster {
  checkSize(width,height);if(mask.length!==width*height) throw new Error('蒙版尺寸错误');
  const rgba=new Uint8Array(mask.length*4);for(let i=0;i<mask.length;i++) {rgba[i*4]=rgba[i*4+1]=rgba[i*4+2]=mask[i];rgba[i*4+3]=255;}return {width,height,rgba};
}
