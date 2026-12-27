import {Raster,Bounds,checkSize,resize,expandPixels,pixelArray,rasterMax,rasterDepth,convertDepth} from './image';

function valid(image:Raster){checkSize(image.width,image.height);if(image.rgba.length!==image.width*image.height*4)throw new Error('RGBA 缓冲区尺寸错误');}
function backgroundMasks(source:Raster,subjectMask:Uint8Array,protectionMask?:Uint8Array):void {
  valid(source);const pixels=source.width*source.height;
  if(subjectMask.length!==pixels||(protectionMask&&protectionMask.length!==pixels))throw new Error('背景合成蒙版尺寸不匹配');
}
export function backgroundEditMask(source:Raster,subjectMask:Uint8Array,protectionMask?:Uint8Array):Uint8Array {
  backgroundMasks(source,subjectMask,protectionMask);const max=rasterMax(source);
  // Partial source alpha needs a full-cover reconstructed patch; multiplying an
  // inverted selection by source alpha leaves holes after NORMAL source-over.
  const mask=new Uint8Array(subjectMask.length);
  for(let p=0;p<mask.length;p++){
    const allowed=255-(protectionMask?.[p]??0);
    mask[p]=source.rgba[p*4+3]<max?allowed:Math.round((255-subjectMask[p])*allowed/255);
  }
  return mask;
}
export function prepareBackgroundCandidate(image:Raster,source:Raster,subjectMask:Uint8Array,protectionMask?:Uint8Array):Raster {
  valid(image);backgroundMasks(source,subjectMask,protectionMask);
  // Geometry and the subject matte belong to the native capture, never the
  // smaller model canvas. Keep the model output depth and only round at output.
  const result=resize(image,source.width,source.height),max=rasterMax(result),sourceMax=rasterMax(source);
  for(let p=0;p<subjectMask.length;p++){
    const i=p*4,alpha=source.rgba[i+3]/sourceMax;
    if(alpha<1){
      // A selection loaded from layer transparency already contains alpha.
      // Intersect coverage with min(S,A), rather than multiplying it twice.
      const subject=Math.min(subjectMask[p]/255,alpha);
      for(let c=0;c<3;c++)result.rgba[i+c]=Math.round(source.rgba[i+c]/sourceMax*max*subject+result.rgba[i+c]*(1-subject));
    }
    // Background/scene candidates represent opaque environments. The caller
    // assesses raw model alpha before this reconstruction and retains raw output.
    // Protection is applied once by backgroundEditMask, not baked into RGB too.
    result.rgba[i+3]=max;
  }
  return result;
}
export function alphaBounds(image:Raster):Bounds|undefined {
  valid(image);let left=image.width,top=image.height,right=0,bottom=0;
  for(let y=0;y<image.height;y++)for(let x=0;x<image.width;x++)if(image.rgba[(y*image.width+x)*4+3]>=16*rasterMax(image)/255){left=Math.min(left,x);top=Math.min(top,y);right=Math.max(right,x+1);bottom=Math.max(bottom,y+1);}
  return right>left&&bottom>top?{left,top,right,bottom}:undefined;
}
export function retainSourceAlpha(image:Raster,source:Raster):Raster {
  valid(image);valid(source);if(image.width!==source.width||image.height!==source.height)throw new Error('透明轮廓尺寸不匹配');
  source=convertDepth(source,rasterDepth(image));const rgba=pixelArray(image,image.rgba.length);
  for(let i=0;i<rgba.length;i+=4){const alpha=source.rgba[i+3],coverage=alpha?Math.min(1,image.rgba[i+3]/alpha):0;rgba[i+3]=alpha;
    for(let c=0;c<3;c++)rgba[i+c]=alpha?Math.round(image.rgba[i+c]*coverage+source.rgba[i+c]*(1-coverage)):0;
  }
  return {width:image.width,height:image.height,rgba};
}
function alignTransparent(image:Raster,source:Raster):Raster {
  if(!image.rgba.some((v,i)=>i%4===3&&v<16*rasterMax(image)/255)||!source.rgba.some((v,i)=>i%4===3&&v<16*rasterMax(source)/255))return image;
  const from=alphaBounds(image),to=alphaBounds(source);if(!from||!to)return image;
  const w=from.right-from.left,h=from.bottom-from.top,tw=to.right-to.left,th=to.bottom-to.top;
  // Extremely different silhouettes are not reliable anchors; leave them for manual review.
  if(w<2||h<2||tw/w<.25||tw/w>4||th/h<.25||th/h>4)return image;
  const full={left:0,top:0,right:image.width,bottom:image.height};
  const crop=expandPixels(image,full,from);
  return expandPixels(resize(crop,tw,th),to,full);
}
function matchContext(image:Raster,source:Raster,mask:Uint8Array):Raster {
  if(mask.length!==image.width*image.height)throw new Error('颜色匹配蒙版尺寸不匹配');
  const hist=Array.from({length:3},()=>new Uint32Array(97));let count=0;
  source=convertDepth(source,rasterDepth(image));const scale=rasterMax(image)/255;
  const stride=Math.max(1,Math.ceil(mask.length/100000));
  for(let p=0;p<mask.length;p+=stride){const i=p*4;if(mask[p]!==0||source.rgba[i+3]<224*scale||image.rgba[i+3]<224*scale)continue;
    const delta=[0,1,2].map(c=>Math.round((source.rgba[i+c]-image.rgba[i+c])/scale));if(delta.some(v=>Math.abs(v)>48))continue;
    delta.forEach((v,c)=>hist[c][v+48]++);count++;
  }
  if(count<64)return image;
  const bias=hist.map(bins=>{let n=0;for(let j=0;j<bins.length;j++){n+=bins[j];if(n>=Math.ceil(count/2))return j-48;}return 0;});
  if(bias.some(v=>Math.abs(v)>32))return image;
  const rgba=image.rgba.slice();for(let i=0;i<rgba.length;i+=4)if(rgba[i+3])for(let c=0;c<3;c++)rgba[i+c]=Math.min(rasterMax(image),Math.max(0,rgba[i+c]+bias[c]*scale));
  return {...image,rgba};
}
export interface EditOptions {preserveAlpha:boolean;align:boolean;matchColor?:boolean;mask?:Uint8Array}
/** Keep generated alpha until the native strip knows the actual source coverage. */
export function prepareEditModel(image:Raster,source:Raster,options:EditOptions):Raster {
  valid(image);valid(source);const modelSource=resize(source,image.width,image.height);
  let result=options.preserveAlpha&&options.align?alignTransparent(image,modelSource):image;
  if(options.matchColor&&options.mask)result=matchContext(result,modelSource,options.mask);
  return {...result,rgba:result.rgba.slice()};
}
export function prepareEditCandidate(image:Raster,source:Raster,options:EditOptions):Raster {
  const result=prepareEditModel(image,source,options);
  return options.preserveAlpha?retainSourceAlpha(result,resize(source,image.width,image.height)):result;
}
