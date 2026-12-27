import type {JobRecord} from '../generation/jobs';
import type {Raster} from '../imaging/image';
import {t} from '../localization/i18n';

export const comparisonViews=['source','split','candidate'] as const;
type View=typeof comparisonViews[number];
type Target={job:JobRecord;image:Raster};

/** Exactly one lazily loaded preview, owned by the displayed candidate.
 * The divider changes clipping only. No canvas reads, re-encoding or apply state. */
export class ResultComparison{
  private target?:Target;
  private view:View='candidate';
  private url?:string;
  private pending?:Promise<string>;
  private revision=0;
  private failed=false;
  constructor(private el:(id:string)=>HTMLElement){}
  get retainedBytes(){return (this.url?.length??0)*2;}
  get comparing(){return this.view!=='candidate';}
  get canUseCandidate(){return this.view==='candidate'||this.view==='split'&&!!this.url;}

  private bind(candidate?:Target):void{
    if(this.target===candidate)return;
    this.revision++;
    this.target=candidate;
    this.view='candidate';
    this.pending=undefined;
    this.url=undefined;
    this.failed=false;
    this.el('comparison-source').removeAttribute('src');
    (this.el('comparison-divider') as HTMLInputElement).value='50';
  }

  async select(view:View,load:()=>Promise<string>,repaint:()=>void){
    if(!this.target)return;
    const revision=++this.revision;
    this.view=view;this.failed=false;
    if(view==='candidate'||this.url){
      // Keep the in-flight request reusable, then release its reference if
      // the user has already gone back to the candidate.
      if(this.pending){
        const work=this.pending;
        const release=()=>{if(this.revision===revision&&this.pending===work)this.pending=undefined;};
        void work.then(release,release);
      }
      repaint();return;
    }
    this.pending??=load();
    repaint();
    try{
      const url=await this.pending;
      if(revision!==this.revision)return;
      this.url=url;this.el('comparison-source').setAttribute('src',url);
    }catch{
      if(revision!==this.revision)return;
      this.failed=true;this.view='candidate';
    }finally{
      if(revision===this.revision){this.pending=undefined;repaint();}
    }
  }

  moveDivider(){
    const divider=this.el('comparison-divider') as HTMLInputElement;
    const amount=this.view==='split'?Math.max(5,Math.min(95,Number(divider.value)||50)):100;
    this.el('comparison-mask').style.width=amount+'%';
    this.el('comparison-source').style.width=(10000/amount)+'%';
    this.el('comparison-line').style.left=amount+'%';
    divider.setAttribute('aria-valuetext',t('原图占 {0}%',amount));
  }

  render(candidate:Target|undefined,busy:boolean){
    const job=candidate?.job;
    this.bind(job?.snapshot&&(job.params as any)?.outputKind==='edit'&&!job.blend&&!job.relight?candidate:undefined);
    const visible=!!this.target,loading=this.comparing&&!this.url,split=this.view==='split'&&!loading;
    this.el('comparison-controls').style.display=visible?'block':'none';
    this.el('comparison-controls').setAttribute('aria-busy',String(loading));
    for(const view of comparisonViews){
      const button=this.el('compare-'+view) as HTMLButtonElement;
      button.disabled=!visible||busy;
      button.setAttribute('aria-pressed',String(this.view===view));
    }
    this.el('comparison-mask').style.display=this.comparing&&this.url?'block':'none';
    this.el('comparison-line').style.display=split?'block':'none';
    this.el('comparison-slider').style.display=split?'flex':'none';
    (this.el('comparison-divider') as HTMLInputElement).disabled=busy||!split;
    this.el('comparison-divider').setAttribute('aria-label',t('分屏位置'));
    this.el('comparison-source').setAttribute('alt',t('捕获时的原图'));
    this.el('comparison-note').textContent=this.failed?t('原图缺失、已改变或超出预览预算，仍可另存候选。'):
      loading?t('正在核对已保存的原图…'):this.view==='source'?t('捕获时的原图。切回候选后可应用或另存。'):
      split?t('左侧为原图，右侧为候选工作图。回填时再使用保存的蒙版。'):'';
    this.el('comparison-note').style.display=this.comparing||this.failed?'block':'none';
    if(this.comparing)this.moveDivider();
  }
}
