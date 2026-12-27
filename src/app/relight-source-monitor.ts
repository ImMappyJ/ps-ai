/** Adobe's documented action event names. Notifications only invalidate; never read pixels here. */
const SOURCE_EVENTS=['open','close','select','set','make','delete','move','canvasSize','imageSize','convertMode','crop','undoEvent'];
interface NotificationAction {
  addNotificationListener?(events:string[],callback:()=>void):Promise<void>|void;
  removeNotificationListener?(events:string[],callback:()=>void):Promise<void>|void;
}

/** Each visible view owns and releases its own coalesced subscription. */
export function observeSource(action:NotificationAction,invalidate:()=>void,report:(message:string)=>void,delay=0):()=>void {
  let disposed=false,registered=false,removed=false,timer:ReturnType<typeof setTimeout>|undefined;
  const events=[...SOURCE_EVENTS];
  const callback=()=>{
    if(disposed||timer!==undefined)return;
    timer=setTimeout(()=>{timer=undefined;if(!disposed)invalidate();},delay);
  };
  const remove=()=>{
    if(!registered||removed)return;removed=true;
    try{Promise.resolve(action.removeNotificationListener!(events,callback)).catch(()=>report('来源通知监听器清理失败；关闭并重新加载插件后重试'));}
    catch{report('来源通知监听器清理失败；关闭并重新加载插件后重试');}
  };
  if(typeof action.addNotificationListener!=='function'||typeof action.removeNotificationListener!=='function')report('宿主来源通知不可用；将于重开、重新读取、提交和应用时核对来源');
  else{
    try{Promise.resolve(action.addNotificationListener(events,callback)).then(()=>{registered=true;if(disposed)remove();},()=>{if(!disposed)report('来源通知注册失败；将于重开、重新读取、提交和应用时核对来源');});}
    catch{report('来源通知注册失败；将于重开、重新读取、提交和应用时核对来源');}
  }
  return ()=>{if(disposed)return;disposed=true;if(timer!==undefined){clearTimeout(timer);timer=undefined;}remove();};
}

export {observeSource as observeRelightSource};

/** Fallback for missing native notifications. Only arm while the applied
 * layer slider is visible. Stop on the first change, hide or page switch. */
export function watchAppliedHistory(read:()=>string|undefined,refresh:()=>void):()=>void {
  const initial=read();
  if(!initial)return ()=>{};
  let timer:ReturnType<typeof setTimeout>|undefined;
  const check=()=>{
    if(timer===undefined)return;
    if(read()!==initial){timer=undefined;refresh();return;}
    timer=setTimeout(check,750);
  };
  timer=setTimeout(check,750);
  return ()=>{if(timer!==undefined)clearTimeout(timer);timer=undefined;};
}
