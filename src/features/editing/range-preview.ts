import {type Raster,checkSize,rasterMax} from '../../imaging/image';

const EDIT=[255,180,50],PROTECT=[60,160,255];

/** Paint only the pixels sampled by the thumbnail. Apply color to individual
 * source samples before interpolation so feathers keep the previous appearance. */
export function rangePreview(image:Raster,edit:Uint8Array,protection:Uint8Array,maxSide?:number):Raster {
  const {width:sw,height:sh,rgba:input}=image;
  checkSize(sw,sh);
  if(input.length!==sw*sh*4||edit.length!==sw*sh||protection.length!==edit.length)throw new Error('蒙版尺寸错误');
  const factor=maxSide===undefined?1:Math.min(1,maxSide/Math.max(sw,sh));
  const width=Math.max(1,Math.round(sw*factor)),height=Math.max(1,Math.round(sh*factor));
  checkSize(width,height);
  const rgba=new Uint8Array(width*height*4),scale=255/rasterMax(image);
  function paint(p:number,target:Uint8Array,i:number){
    const at=p*4,alpha=Math.round(input[at+3]*scale)/255;
    const gray=(Math.round(input[at]*scale)+Math.round(input[at+1]*scale)+Math.round(input[at+2]*scale))/3*alpha+64*(1-alpha);
    const amber=edit[p]/255*.65,blue=protection[p]/255*.7;
    for(let channel=0;channel<3;channel++){
      const edited=gray*(1-amber)+EDIT[channel]*amber;
      target[i+channel]=Math.round(edited*(1-blue)+PROTECT[channel]*blue);
    }
    target[i+3]=255;
  }
  if(width===sw&&height===sh){
    for(let p=0;p<edit.length;p++)paint(p,rgba,p*4);
  }else{
    const samples=new Uint8Array(16);
    for(let y=0;y<height;y++){
      const sy=Math.max(0,Math.min(sh-1,(y+.5)*sh/height-.5)),y0=Math.floor(sy),dy=sy-y0;
      const top=y0*sw,bottom=Math.min(sh-1,y0+1)*sw;
      for(let x=0;x<width;x++){
        const sx=Math.max(0,Math.min(sw-1,(x+.5)*sw/width-.5)),left=Math.floor(sx),dx=sx-left,right=Math.min(sw-1,left+1);
        paint(top+left,samples,0);paint(top+right,samples,4);paint(bottom+left,samples,8);paint(bottom+right,samples,12);
        const a=(1-dx)*(1-dy),b=dx*(1-dy),c=(1-dx)*dy,d=dx*dy,i=(y*width+x)*4;
        for(let k=0;k<3;k++){
          const value=samples[k]*255*a+samples[k+4]*255*b+samples[k+8]*255*c+samples[k+12]*255*d;
          rgba[i+k]=Math.round(value/(255*a+255*b+255*c+255*d));
        }
        rgba[i+3]=255;
      }
    }
  }
  return {width,height,rgba};
}
