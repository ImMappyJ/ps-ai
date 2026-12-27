import {performance} from 'node:perf_hooks';
import {createHash} from 'node:crypto';
import {convertDepth,resize,maskRaster,resizeEditMask,type Raster} from '../src/imaging/image';
import {readSelectionPlane,mask16} from '../src/imaging/selection-plane';
import {rangePreview} from '../src/features/editing/range-preview';

// Synthetic data only. Compare digests before interpreting the median times.
// Keep the host idle and use the same machine, Node version and iteration count.
const width=2048,height=1536,pixels=width*height;
const source:Raster={width,height,rgba:new Uint16Array(pixels*4)};
const edit=new Uint8Array(pixels),protection=new Uint8Array(pixels);
for(let i=0;i<pixels;i++){
  edit[i]=(i*17)&255;protection[i]=(i*37)&255;
  for(let c=0;c<4;c++)source.rgba[i*4+c]=(i*(37+c*2)+73*c)&65535;
}
const results:Record<string,unknown>={};
const bounds={left:0,top:0,right:width,bottom:height};
function measure(label:string,render:()=>Pick<Raster,'rgba'>){
  render();
  let digest='';
  const samples:number[]=[];
  for(let i=0;i<5;i++){
    const start=performance.now(),image=render();
    samples.push(performance.now()-start);
    const hash=createHash('sha256').update(image.rgba).digest('hex');
    if(i&&digest!==hash)throw new Error('Nondeterministic image');
    digest=hash;
  }
  results[label]={medianMs:Number(samples.sort((a,b)=>a-b)[2].toFixed(2)),sha256:digest};
}
measure('depth',()=>convertDepth(source,8));
measure('resize',()=>resize(source,1152,864));
measure('guide',()=>maskRaster(resizeEditMask(edit,width,height,1152,864),1152,864));
measure('range',()=>rangePreview(source,edit,protection,240));
measure('selection',()=>({rgba:readSelectionPlane(edit,8,width,height,bounds,bounds,0)}));
measure('mask16',()=>({rgba:mask16(edit)}));
console.log(JSON.stringify({node:process.version,width,height,depth:16,iterations:5,results},null,2));
