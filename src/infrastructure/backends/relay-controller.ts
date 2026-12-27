import {GatewayClient} from './gateway-client';import {platformUrl,PLATFORMS,validateApiKey} from './platforms';import type {PlatformId} from './platforms';
import {t} from '../../localization/i18n';
import {DiagnosticError} from '../../diagnostics/diagnostics';
import {backendRequest,HttpError} from './http';
import {relayProof} from './relay-auth';
const FILES=['ps-ai-gateway.mjs','start-ps-ai-relay.cmd','start-ps-ai-relay.ps1'];
// UXP entry-based storage and shell only. Never import Node or pass secrets in argv.
export class RelayController {
  private token?:string;private starting?:Promise<void>;
  constructor(private uxp:any,private transport:typeof fetch=fetch){}
  private async folder(){const root=await this.uxp.storage.localFileSystem.getDataFolder();try{return await root.getEntry('relay');}catch{return root.createFolder('relay');}}
  private async readSession(){
    try{const value=JSON.parse(await(await(await this.folder()).getEntry('relay-session.json')).read());if(value.protocol!=='ps-ai-relay/1'||!/^[a-f0-9]{64}$/.test(value.token)||Object.keys(PLATFORMS).some(k=>value.ports?.[k]!==PLATFORMS[k as PlatformId].port))return;this.token=value.token;return value;}catch{return;}
  }
  private client(id:PlatformId,model:string){return new GatewayClient(platformUrl(id),model,this.transport,30000,this.token,true);}
  private async alive(id:PlatformId){
    if(!await this.readSession())return false;
    const challenge=new Uint8Array(32);
    try{crypto.getRandomValues(challenge);}
    catch{throw new Error(t('无法生成安全的本机服务验证请求，请检查 Photoshop 版本'));}
    const nonce=Array.from(challenge,byte=>byte.toString(16).padStart(2,'0')).join('');
    try{
      const body=await backendRequest({
        api:'PS-AI gateway',transport:this.transport,url:platformUrl(id)+'/psai/v1/handshake',
        init:{headers:{'X-PSAI-Challenge':nonce}},timeoutMs:1000
      });
      if(body?.provider===id&&body.proof===relayProof(this.token!,id,nonce))return true;
    }catch(error){
      if(error instanceof DiagnosticError&&(error.code==='unreachable'||error.code==='timeout'))return false;
    }
    throw new Error(t('本地服务平台身份不匹配'));
  }
  private async ensure(id:PlatformId){
    if(await this.alive(id))return;
    if(!this.starting)this.starting=(async()=>{
      const folder=await this.folder();
      if(!/^[a-z]:[\\/]/i.test(folder.nativePath??''))throw new Error(t('自动启动仅支持 Windows；其他系统请使用手动适配服务'));
      const plugin=await this.uxp.storage.localFileSystem.getPluginFolder();
      for(const name of FILES){const bytes=await(await plugin.getEntry('relay/'+name)).read({format:this.uxp.storage.formats.binary});await(await folder.createFile(name,{overwrite:true})).write(bytes,{format:this.uxp.storage.formats.binary});}
      const result=await this.uxp.shell.openPath(folder.nativePath+'\\start-ps-ai-relay.cmd',t('启动 PS-AI 本地平台适配服务，仅监听本机；需要 Node.js 24 或更高版本'));
      if(result)throw new Error(t('本地适配服务启动未获授权或失败，请重新连接'));
      for(let i=0;i<40;i++){if(await this.alive(id))return;await new Promise(r=>setTimeout(r,250));}
      throw new Error(t('本地适配服务未启动，请检查 Node.js 24、8191–8193 端口和服务锁'));
    })().finally(()=>{this.starting=undefined;});
    await this.starting;
  }
  private async configure(id:PlatformId,apiKey:string){
    // Identity is checked with our private token before sending a credential.
    const caps=await this.client(id,PLATFORMS[id].model).connect();if(caps.provider!==id)throw new Error(t('本地服务平台身份不匹配'));
    const result=await this.command(id,'configure',{apiKey});
    if(typeof result?.configured!=='boolean'||apiKey&&!result.configured)
      throw new Error(t('本地服务未接受配置，请重新连接'));
  }
  private async command(id:PlatformId,action:'configure'|'shutdown',body?:{apiKey:string}){
    try{
      return await backendRequest({
        api:'PS-AI gateway',transport:this.transport,url:platformUrl(id)+'/psai/v1/'+action,timeoutMs:5000,
        init:{method:'POST',headers:{Authorization:'Bearer '+this.token,'Content-Type':'application/json'},
          ...(body?{body:JSON.stringify(body)}:{})}
      });
    }catch(error){
      throw new Error(t(error instanceof HttpError&&error.status===409?
        '请先处理此平台的未完成任务，再更换或清除 Key':'本地服务未接受配置，请重新连接'));
    }
  }
  private keyName(id:PlatformId){return 'platform-api-key:'+id;}
  private async key(id:PlatformId):Promise<string>{try{const bytes=await this.uxp.storage.secureStorage.getItem(this.keyName(id));return Array.from(bytes as Uint8Array,b=>String.fromCharCode(b)).join('');}catch{return '';}}
  async hasKey(id:PlatformId){return !!await this.key(id);}
  async saveKey(id:PlatformId,value:string){const key=validateApiKey(value);await this.ensure(id);await this.configure(id,key);await this.uxp.storage.secureStorage.setItem(this.keyName(id),key);}
  async clearKey(id:PlatformId){await this.ensure(id);await this.configure(id,'');if(await this.hasKey(id))await this.uxp.storage.secureStorage.removeItem(this.keyName(id));}
  async connect(id:PlatformId,model:string){await this.ensure(id);const key=await this.key(id);if(key)await this.configure(id,key);const client=this.client(id,model);client.token=this.token;await client.connect();return client;}
  async stop(id:PlatformId){
    if(!await this.alive(id))return;
    if((await this.command(id,'shutdown'))?.stopping!==true)throw new Error(t('本地服务未接受配置，请重新连接'));
  }
}
