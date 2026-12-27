import {checkSize,resizeEditMask,type Bounds} from './image';

/** Photoshop full-range 16-bit grayscale is [0,65535], including feather edges. */
export function mask16(mask:Uint8Array):Uint16Array{
  const plane=new Uint16Array(mask.length);
  for(let i=0;i<mask.length;i++)plane[i]=mask[i]*257;
  return plane;
}

/** Native small regions can be cropped or returned at a Photoshop cache level.
 * Normalize to the saved gray grid without expanding a one-channel plane to RGBA. */
export function readSelectionPlane(values:ArrayLike<number>,depth:number,width:number,height:number,
  actual:Bounds,requested:Bounds,level:number):Uint8Array{
  checkSize(width,height);
  if(values.length!==width*height||![8,16,32].includes(depth))throw new Error('选区没有返回可用的灰度数据');
  if(!Number.isInteger(level)||level<0||level>10)throw new Error('缓存层级无效');
  const scale=2**level,left=Math.round(actual.left*scale),top=Math.round(actual.top*scale);
  const right=Math.round(actual.right*scale),bottom=Math.round(actual.bottom*scale);
  const w=requested.right-requested.left,h=requested.bottom-requested.top;
  checkSize(w,h);checkSize(right-left,bottom-top);
  const max=depth===16?65535:depth===32?1:255;
  let samples:Uint8Array=new Uint8Array(width*height);
  if(depth===8&&Object.prototype.toString.call(values)==='[object Uint8Array]')samples.set(values);
  else for(let i=0;i<samples.length;i++){
    if(!Number.isFinite(values[i]))throw new Error('选区没有返回可用的灰度数据');
    samples[i]=Math.round(Math.max(0,Math.min(1,values[i]/max))*255);
  }
  if(width!==right-left||height!==bottom-top)
    samples=resizeEditMask(samples,width,height,right-left,bottom-top);
  if(left===requested.left&&top===requested.top&&right===requested.right&&bottom===requested.bottom)return samples;
  const plane=new Uint8Array(w*h);
  const from=Math.max(left,requested.left),to=Math.min(right,requested.right);
  if(from>=to)return plane;
  for(let y=Math.max(top,requested.top);y<Math.min(bottom,requested.bottom);y++){
    const start=(y-top)*(right-left)+from-left;
    plane.set(samples.subarray(start,start+to-from),(y-requested.top)*w+from-requested.left);
  }
  return plane;
}
