import {t} from '../localization/i18n';
import type {Workspace} from '../generation/intent';
import {taskModes} from './photo-presets';

type ElementById=(id:string)=>HTMLElement;
interface LayoutState{
  en:boolean;
  mode:string;
  results:number;
  subject:boolean;
  hasReference:boolean;
  protectedArea:boolean;
  protectionOpen:boolean;
}
const splitAt=680;
const compactModes:Record<string,string>={
  edit:'局部修改',remove:'移除',background:'换背景',reference:'角色参考',
  effect:'素材',relight:'重塑光影',blend:'融合光影'
};
const narrowModes:Record<string,string>={edit:'局部',background:'背景',reference:'角色'};
const choices=['presets','edges','reference'] as const;
type Tool=typeof choices[number];
const toolLabels:Record<Tool,[string,string]>={
  presets:['预设','人像与风光预设'],edges:['边缘','边缘融合'],reference:['参考图','参考图（可选）']
};

function text(node:HTMLElement,value:string){
  if(node.textContent!==value)node.textContent=value;
}
function attribute(node:HTMLElement,name:string,value:string){
  if(node.getAttribute(name)!==value)node.setAttribute(name,value);
}
function buttonLabel(node:HTMLElement,full:string,shown=full){
  text(node,shown);
  attribute(node,'aria-label',full);
  attribute(node,'title',full);
}
function pressed(button:HTMLElement,active:boolean){
  attribute(button,'aria-pressed',String(active));
}

function describeTool(node:HTMLElement,key:Tool,hasReference:boolean,open:boolean,compact:boolean){
  const [label,title]=toolLabels[key];
  const attached=key==='reference'&&hasReference;
  const name=t(attached?'已选参考图':title);
  const short=key==='reference'&&compact?'参考':label;
  buttonLabel(node,name,t(attached?'已选参考':short)+(open?' ▾':' ▸'));
  attribute(node,'aria-expanded',String(open));
}

/** The existing native inputs remain the only source of submitted values.
 * Keep a stable button for each choice so resizing, language changes and
 * progress updates never replace the focused control or the prompt. */
export class EditorControls{
  private compact=false;
  private smallOptions=false;
  get compactOptions(){return this.smallOptions;}
  private expanded=false;
  private outputPreference?:boolean;
  private previewOpen=true;
  private infoOpen=false;
  private reviewOpen=false;
  private helpOpen=false;
  private scrollRequest=0;
  private readonly modes=new Map<string,HTMLButtonElement>();
  private readonly quantities:HTMLButtonElement[]=[];
  constructor(private el:ElementById,selectMode:(value:string)=>void,quantityChanged:()=>void){
    const button=(parent:string,id:string,run:()=>void)=>{
      const node=document.createElement('button');
      node.id=id;
      node.addEventListener('click',()=>{if(!node.disabled)run();});
      el(parent).appendChild(node);
      return node;
    };
    for(const [workspace,list] of Object.entries(taskModes)){
      if(list.length===1)continue;
      for(const [mode] of list){
        const option=button('task-modes','mode-'+mode,()=>{
          if(el('tab-'+workspace).getAttribute('aria-pressed')==='true')selectMode(mode);
        });
        this.modes.set(mode,option);
      }
    }
    const count=el('count') as HTMLInputElement;
    for(let n=1;n<=4;n++){
      const option=button('quantity-options','quantity-'+n,()=>{
        if(count.disabled)return;
        count.value=String(n);
        quantityChanged();
      });
      option.textContent=String(n);
      this.quantities.push(option);
    }
    el('mode-field').style.display='none';
    count.style.display='none';
    el('toggle-generation').addEventListener('click',()=>{
      const open=el('toggle-generation').getAttribute('aria-expanded')!=='true';
      this.setOutputOpen(open);
      if(open)this.revealSection('toggle-generation','generation-body');
    });
    el('review-inputs').addEventListener('click',()=>{
      this.reviewOpen=!this.reviewOpen;
      this.renderDelivery();
    });
    el('toggle-mode-help').addEventListener('click',()=>{
      this.helpOpen=!this.helpOpen;
      this.renderHelp(el('editor-main').getAttribute('data-mode')!);
      if(this.helpOpen)this.revealSection('toggle-mode-help','mode-help');
    });
    el('expand-prompt').addEventListener('click',()=>this.expand(!this.expanded));
    el('prompt').addEventListener('keydown',event=>{
      if(event.key!=='Escape'||event.isComposing||event.keyCode===229||!this.expanded)return;
      event.preventDefault();event.stopPropagation();this.expand(false);
    });
    el('toggle-preview').addEventListener('click',()=>{
      this.previewOpen=!this.previewOpen;this.renderPreview();
      if(this.previewOpen)this.revealSection('toggle-preview','preview-block');
    });
    el('toggle-source-info').addEventListener('click',()=>{
      this.infoOpen=!this.infoOpen;this.renderPreview();
      if(this.infoOpen)this.revealSection('toggle-source-info','source-details');
    });
  }
  private expand(value:boolean){
    if((this.el('prompt') as HTMLInputElement).disabled)return;
    this.expanded=value;
    this.renderPrompt();
    this.reveal('prompt');
  }
  reveal(id:string){
    this.el(id).focus?.();
    this.revealSection(id,id);
  }
  /** An opened UXP fold can still report zero height after the first frame.
   * Bound the retries and yield to another action or a manual scroll. */
  revealSection(start:string,end:string){
    const page=this.el('view-create'),first=this.el(start),last=this.el(end);
    const request=++this.scrollRequest,initial=page.scrollTop||0;
    const reveal=(remaining:number)=>{
      if(request!==this.scrollRequest||(page.scrollTop||0)!==initial)return;
      if([page,first,last].some(node=>node.style.display==='none'))return;
      const a=first.getBoundingClientRect?.(),b=last.getBoundingClientRect?.(),view=page.getBoundingClientRect?.();
      if(!a||!b||!view)return;
      if(!a.height||!b.height||!view.height){
        if(remaining)setTimeout(()=>reveal(remaining-1),60);
        return;
      }
      const top=a.top-view.top-6,bottom=b.bottom-view.bottom+6;
      const delta=top<0?top:Math.min(top,Math.max(0,bottom));
      if(delta)page.scrollTop=Math.max(0,initial+delta);
    };
    setTimeout(()=>reveal(2),40);
  }
  private renderDelivery(){
    const button=this.el('review-inputs');
    text(button,t(this.reviewOpen?'收起':'详情'));
    button.setAttribute('aria-label',t(this.reviewOpen?'收起发送详情':'发送详情'));
    button.setAttribute('aria-expanded',String(this.reviewOpen));
    this.el('submission-info').style.display=this.reviewOpen?'block':'none';
  }
  private renderHelp(mode:string){
    const button=this.el('toggle-mode-help'),optional=mode==='background'||mode==='blend';
    button.style.display=optional?'block':'none';
    button.setAttribute('aria-expanded',String(optional&&this.helpOpen));
    text(button,t(this.helpOpen?'收起说明':'模式说明'));
    this.el('mode-help').style.display=mode==='remove'||optional&&this.helpOpen?'block':'none';
  }
  private renderPrompt(){
    const toggle=this.el('expand-prompt') as HTMLButtonElement;
    toggle.disabled=(this.el('prompt') as HTMLInputElement).disabled;
    toggle.setAttribute('aria-expanded',String(this.expanded));
    toggle.setAttribute('aria-label',t(this.expanded?'收起描述框':'展开描述框'));
    text(toggle,t(this.expanded?'收起':'展开'));
    this.el('prompt-group').setAttribute('data-expanded',String(this.expanded));
  }
  renderPreview(){
    const captured=this.el('selection-previews').style.display==='flex';
    if(!captured){this.previewOpen=true;this.infoOpen=false;}
    const preview=this.el('toggle-preview'),info=this.el('toggle-source-info');
    preview.style.display=info.style.display=captured?'block':'none';
    preview.setAttribute('aria-expanded',String(this.previewOpen));
    info.setAttribute('aria-expanded',String(this.infoOpen));
    const action=this.previewOpen?'收起预览':'显示预览',sizes=this.infoOpen?'收起尺寸':'图像尺寸';
    preview.setAttribute('aria-label',t(action));
    info.setAttribute('aria-label',t(sizes));
    text(preview,t(this.compact?(this.previewOpen?'收起':'展开'):action));
    text(info,t(this.compact?'尺寸':sizes));
    this.el('preview-block').style.display=captured&&this.previewOpen?'block':'none';
    // Keep stale-source and failure messages visible when there is no preview.
    this.el('source-details').style.display=!captured||this.infoOpen?'block':'none';
  }
  renderQuantity(){
    const input=this.el('count') as HTMLInputElement;
    this.quantities.forEach((button,index)=>{
      if(button.disabled!==input.disabled)button.disabled=input.disabled;
      pressed(button,input.value===String(index+1));
    });
  }
  setOutputOpen(open:boolean){
    this.outputPreference=open;
    this.renderOutput(open);
  }
  private renderOutput(open:boolean){
    const toggle=this.el('toggle-generation');
    text(toggle,t(open?'收起设置':'更多设置')+(open?' ▾':' ▸'));
    toggle.setAttribute('aria-expanded',String(open));
    this.el('generation-body').style.display=open?'block':'none';
    this.el('generation-summary').style.display=open?'none':'block';
  }
  /** A wide panel has a narrower editor column. Spectrum reserves internal
   * button padding even when the DOM reports no horizontal overflow. */
  resize(state:LayoutState){
    const {en,results,mode,subject,protectedArea,protectionOpen}=state;
    const width=this.el('panel-shell').clientWidth||window.innerWidth||1000;
    const narrow=width<390,wide=width>=splitAt;
    const column=this.el('editor-main').clientWidth||(wide?width*.57:width);
    const compact=narrow||column<335;
    const shortActions=column<(en?640:465);
    this.smallOptions=(this.el('editor-options').clientWidth||(wide?width*.38:width))<390;
    this.renderOutput(this.outputPreference??wide);
    const label=(id:string,full:string,shown=full)=>buttonLabel(this.el(id),full,shown);
    const count=results?' · '+results:'';
    label('nav-results',t('结果')+count,t('结果')+(narrow&&en?'':count));
    label('nav-settings',t('设置'),narrow&&en?'Setup':t('设置'));
    label('tab-local',t('照片修图'),compact&&en?'Photo':t('照片修图'));
    label('tab-cosplay',t('光影与素材'),compact?(en?'Studio':'光影素材'):t('光影与素材'));
    label('tab-t2i',t('生图'),compact&&en?'Generate':t('生图'));
    const capture=t(subject?'读取主体并预览活动范围':mode==='blend'?'读取当前图片与选区':'预览选区');
    const preview=t(subject?'读取主体':mode==='blend'?'读取选区':en?'选区预览':'预览选区');
    label('capture',capture,shortActions?preview:capture);
    const layer=t('图层透明度替换选区'),restore=t('恢复上次选区并重新读取');
    label('layer-selection',layer,shortActions?t('图层转选区'):layer);
    const shortRestore=en?(column<360?'Restore':'Restore selection'):'恢复上次选区';
    label('restore-selection',restore,shortActions?shortRestore:restore);
    const protect=t(protectedArea?'已设保护区':'保护区');
    label('toggle-protection',protect,en&&column<390?t(protectedArea?'已设':'设保护'):protect+(protectionOpen?' ▾':' ▸'));
    if(compact===this.compact)return;
    this.compact=compact;
    for(const [id,node] of this.modes)text(node,this.modeLabel(id));
    this.renderTools(state.hasReference);
    this.renderPreview();
  }
  private modeLabel(id:string){
    const key=this.compact&&narrowModes[id]||compactModes[id];
    return key?t(key):id;
  }
  render(workspace:Workspace,mode:string,locked:boolean,hasReference:boolean){
    for(const [name,list] of Object.entries(taskModes)){
      const active=workspace===name;
      pressed(this.el('tab-'+name),active);
      for(const [id,label] of list){
        const node=this.modes.get(id);
        if(!node)continue;
        node.style.display=active?'block':'none';
        node.disabled=locked||!active;
        buttonLabel(node,t(label),this.modeLabel(id));
        pressed(node,active&&mode===id);
      }
    }
    this.el('task-modes').style.display=taskModes[workspace].length>1?'flex':'none';
    this.el('task-modes').setAttribute('aria-label',t('任务模式'));
    this.el('task-picker').setAttribute('aria-label',t('选择任务'));
    const main=this.el('editor-main');
    if(main.getAttribute('data-mode')!==mode)this.helpOpen=false;
    main.setAttribute('data-mode',mode);
    this.renderDelivery();
    this.renderHelp(mode);
    this.el('source-preview').setAttribute('alt',t('捕获时的来源图'));
    this.el('subject-preview').setAttribute('alt',t('主体参照'));
    this.el('mask-preview').setAttribute('alt',t('有效范围预览'));
    this.el('detail-preview').setAttribute('alt',t('候选预览'));
    this.el('comparison-source').setAttribute('alt',t('捕获时的来源图'));
    this.renderTools(hasReference);
    this.renderQuantity();this.renderPrompt();this.renderPreview();
  }
  private renderTools(hasReference:boolean){
    for(const tool of choices){
      const control=this.el('toggle-'+tool);
      const open=control.getAttribute('aria-expanded')==='true';
      describeTool(control,tool,hasReference,open,this.compact);
    }
    this.el('toggle-reference').setAttribute('data-attached',String(hasReference));
  }
  /** Keep editors mounted when opening another tool. */
  showTool(name:Tool,open:boolean,hasReference:boolean){
    for(const key of choices){
      if(key!==name&&!open)continue;
      const show=key===name&&open;
      describeTool(this.el('toggle-'+key),key,hasReference,show,this.compact);
      this.el(key+'-body').style.display=show?'block':'none';
    }
  }
}

export function editTool(name:string):name is Tool{
  return choices.some(tool=>name===tool);
}
