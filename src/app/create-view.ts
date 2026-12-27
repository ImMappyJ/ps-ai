import type {TaskPlan,InputRole} from '../generation/task-plan';
import type {DocumentContext} from '../infrastructure/photoshop/document-context';
import type {BackendSettings} from '../infrastructure/config/profile';
import {t} from '../localization/i18n';

export interface CreateState {
  plan:TaskPlan;
  compact:boolean;
  busy:boolean;
  pending:boolean;
  connected:boolean;
  dirty:boolean;
  sourceReady:boolean;
  hasPrompt:boolean;
  reference:boolean;
  restriction?:string;
  destination:string;
  count:string;
  resolution:string;
  depth:8|16;
  connection?:BackendSettings;
  platformName:string;
}

function nextStep(state:CreateState){
  const {busy,pending,connected,dirty,sourceReady,hasPrompt,reference,plan,restriction}=state;
  if(busy)return 'busy';
  if(pending)return 'pending';
  if(dirty||!connected)return 'connection';
  if(restriction)return 'incompatible';
  if(plan.mode==='relight')return 'relight';
  if(plan.target!=='none'&&!sourceReady)return 'source';
  if(plan.mode==='reference'&&!reference||plan.kind==='t2i'&&reference)return 'reference';
  if(!['remove','blend'].includes(plan.mode)&&!hasPrompt)return 'prompt';
  return 'ready';
}

const roleLabels:Record<InputRole,string>={
  source:'来源图',guide:'范围图',subject:'主体参照',placement:'放置图',reference:'参考图'
};
function disclosure(state:CreateState){
  const {connection,plan}=state;
  if(!connection||state.dirty)return {summary:t('连接设置待确认'),detail:t('后端配置已改变，请先保存并检查连接'),remote:false};
  const gateway=connection.backend==='gateway';
  const local=/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(connection.baseUrl);
  const service=gateway?connection.platform?state.platformName:t('平台适配服务'):local?t('本机 ComfyUI'):t('远程 ComfyUI');
  const target=connection.platform?service:connection.baseUrl;
  const roles=plan.roles.map(role=>t(role==='source'?(plan.sendScope==='document'?'整张画布':'选区及周边'):roleLabels[role]));
  const inputs=roles.length?roles.join(' + '):t('仅文字');
  const summary=service+' · '+inputs;
  const detail=[
    t('接收方 {0}',target),
    roles.length?t('每个候选发送提示词和 {0} 张图，图像为 sRGB 8 位。',roles.length):
      t(plan.target==='selection'?'选区只用于本地回填，不上传画布。':'不读取或上传画布。'),
    ...(gateway?[t('平台可能按候选计费。停止后续候选不会撤回已发送的请求。')]:[]),
    ...(!connection.platform?[t('请使用可信的直连地址。Photoshop 可能在插件检查响应前跟随重定向。')]:[]),
    ...(!local&&connection.baseUrl.startsWith('http:')?[t('远程 HTTP 未加密，请确认网络和接收方可信。')]:[])
  ].join('\n');
  return {summary,detail,remote:gateway||!local};
}

function documentSummary(info:DocumentContext,plan:TaskPlan):string{
  switch(info.state){
    case 'empty':return t('请先打开 Photoshop 文档');
    case 'unavailable':return t('当前无法读取文档信息，请重新预览');
    case 'unsupported':return t('请使用 RGB 或灰度 8/16 位副本');
    case 'oversize':return t('文档超过 4500 万像素或单边 30000 像素');
    case 'quick-mask':return t('请先退出快速蒙版模式');
    case 'ready':{
      const bounds=info.selection;
      const scope=plan.target==='document'?t('整张图像'):bounds?
        t('选区 {0}×{1}',bounds.right-bounds.left,bounds.bottom-bounds.top):t('尚无选区');
      return [info.width+'×'+info.height,(info.mode==='RGB'?'RGB':t('灰度'))+' '+info.depth+'-bit',scope].join(' · ');
    }
  }
}

/** The panel only presents the plan. No pixel reads or backend probes. */
export class CreateView{
  constructor(private el:(id:string)=>HTMLElement){}
  private text(id:string,value:string):void{
    const node=this.el(id);
    if(node.textContent!==value)node.textContent=value;
  }
  renderDocument(info:DocumentContext,plan:TaskPlan,busy:boolean):void{
    this.text('document-context',documentSummary(info,plan));
    const button=this.el('layer-selection') as HTMLButtonElement;
    button.disabled=busy||info.state!=='ready'||!info.layerSelection;
    button.style.display=plan.target==='document'||plan.target==='none'?'none':'block';
    this.el('document-context').setAttribute('data-state',info.state==='ready'&&!info.selection&&plan.target!=='document'?'no-selection':info.state);
  }
  render(state:CreateState):void{
    const step=nextStep(state);
    const copy:Record<typeof step,[string,string,string]>={
      busy:['正在处理当前操作','可切换页面查看信息；生成任务的取消操作始终位于底部。','正在处理…'],
      pending:['先处理未确认任务','按原任务 ID 恢复或取消，避免重复提交。','处理未确认任务'],
      connection:[state.dirty?'保存并检查连接':'先检查服务连接','进入设置连接已有服务。检查连接不会生成图片。','打开连接设置'],
      incompatible:['请检查模型能力',state.restriction??'此平台模型不支持当前模式','打开连接设置'],
      relight:['选择范围并布置光照','打开工作台读取来源，调整光照后再明确生成。','打开布光工作台'],
      source:['先确认来源与范围','在 Photoshop 建立选区，再读取预览；生成前仍会重新捕获。','预览选区'],
      reference:state.plan.kind==='t2i'?['文字生图不使用参考图','请展开参考图并清除已载入的图片。','查看参考图']:
        ['添加角色参考图','选择参考图片，再描述希望借用的外观或服装。','选择图片'],
      prompt:['描述希望发生的变化','说明要改变什么，以及需要保留的形状与细节。','填写描述'],
      ready:['已准备好生成','检查范围和参数后，点击底部生成按钮。结果将在单独页面比较。','查看生成设置']
    };
    const [title,help,action]=copy[step];
    this.el('workflow-guide').setAttribute('data-step',step);
    const short:Record<typeof step,string>={
      busy:'正在处理…',pending:'恢复任务',connection:'连接设置',incompatible:'检查模型',relight:'布光',
      source:'预览',reference:'参考图',prompt:'填写描述',ready:'生成设置'
    };
    this.text('workflow-title',t(title));this.text('workflow-help',t(help));
    this.text('workflow-next',t(state.compact?short[step]:action));
    this.el('workflow-next').setAttribute('aria-label',t(action));
    (this.el('workflow-next') as HTMLButtonElement).disabled=state.busy;
    const {summary,detail,remote}=disclosure(state);
    this.text('send-summary',summary);this.text('submission-info',detail);
    this.el('send-summary').setAttribute('data-remote',String(remote));
    this.text('generation-summary',t('{0} 个候选 · {1}px · {2} 位 · {3}',state.count,state.resolution,state.depth,
      t(state.destination==='document'?'新文档':state.plan.target==='document'?'整张图像':'来源选区')));
  }
}
