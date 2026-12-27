import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {build} from 'esbuild';
import {INSTALL_GUIDE,PLUGIN_RUNTIME_FILES} from './package.mjs';
import {gatewayBundle} from './build-gateway.mjs';
import {readBuildIdentity} from './build-identity.mjs';

const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
const hashes=entries=>Object.fromEntries(Object.keys(entries).sort().map(name=>[name,sha256(entries[name])]));

async function panelBundle(root,identity){
  const bundled=await build({
    absWorkingDir:root,entryPoints:['src/app/panel.ts'],bundle:true,write:false,
    outfile:'dist/plugin/main.js',platform:'browser',format:'iife',target:'es2020',
    external:['photoshop','uxp'],metafile:true,
    define:{'process.env.NODE_ENV':'"production"',__PSAI_BUILD_ID__:JSON.stringify(identity)}
  });
  for(const output of Object.values(bundled.metafile.outputs)){
    for(const dependency of output.imports){
      if(!dependency.external||!['photoshop','uxp'].includes(dependency.path))
        throw new Error('Unexpected UXP dependency '+dependency.path);
    }
  }
  return {bytes:bundled.outputFiles[0].contents,metafile:bundled.metafile};
}

/** Construct the same runtime in memory for building and independent read-back.
 * Fingerprint the bytes with a constant identity first to avoid a circular hash.
 * Git metadata is reported separately and never supplies the content digest. */
export async function assembleRuntime(root){
  const read=name=>fs.readFile(path.join(root,name));
  const entries={};
  for(const name of ['manifest.json','index.html','style.css'])entries[name]=await read('plugin/'+name);
  const manifest=JSON.parse(entries['manifest.json'].toString('utf8'));
  for(const [name,source,size] of [['panel-on-dark','sidebar-light',23],['panel-on-light','sidebar-dark',23],['plugin','app',48]]){
    const icon=await read(`assets/brand/icons/${source}-${size}.png`);
    entries[`icons/${name}.png`]=entries[`icons/${name}@1x.png`]=icon;
    entries[`icons/${name}@2x.png`]=await read(`assets/brand/icons/${source}-${size*2}.png`);
  }
  entries['icons/brand.png']=await read('assets/brand/icons/mark-64.png');
  entries['icons/wordmark.png']=await read('assets/brand/wordmark-on-dark.png');
  let notices=`${manifest.name} ${manifest.version}\nThird-party runtime notices\n\n`;
  for(const [label,id] of [['UPNG.js','upng-js'],['pako','pako'],['@noble/hashes','@noble/hashes']]){
    notices+=label+'\n'+(await read('node_modules/'+id+'/LICENSE')).toString('utf8')+'\n\n';
  }
  entries['THIRD_PARTY_NOTICES.txt']=Buffer.from(notices);
  entries['INSTALL.md']=Buffer.from(INSTALL_GUIDE);
  entries.LICENSE=await read('LICENSE');
  for(const name of ['start-ps-ai-relay.cmd','start-ps-ai-relay.ps1'])entries['relay/'+name]=await read('scripts/relay/'+name);
  entries['relay/ps-ai-gateway.mjs']=await gatewayBundle(root);
  entries['main.js']=(await panelBundle(root,'PS-AI runtime v1')).bytes;
  if(JSON.stringify(Object.keys(entries).sort())!==JSON.stringify([...PLUGIN_RUNTIME_FILES].sort()))
    throw new Error('Built runtime and package allowlist diverged');
  const fingerprint=sha256(JSON.stringify(hashes(entries)));
  const buildId=readBuildIdentity(root)+' · '+fingerprint.slice(0,12);
  const {bytes,metafile}=await panelBundle(root,buildId);
  entries['main.js']=bytes;
  const receipt={schemaVersion:1,buildId,fingerprint,files:hashes(entries)};
  return {entries,metafile,receipt};
}

export async function verifyRuntime(root,expected){
  for(const [name,bytes] of Object.entries(expected.entries)){
    const file=path.join(root,'dist/plugin',name);
    const stat=await fs.lstat(file);
    if(!stat.isFile()||stat.isSymbolicLink()||stat.size!==bytes.byteLength||!(await fs.readFile(file)).equals(bytes))
      throw new Error('Build is stale or modified at dist/plugin/'+name);
  }
}

const outputFolders=['dist','dist/plugin','dist/plugin/icons','dist/plugin/relay','dist/gateway','artifacts'];

async function ensureOutputDirectory(root,relative){
  const directory=path.join(root,relative);
  try{await fs.mkdir(directory);}
  catch(error){if(error.code!=='EEXIST')throw error;}
  const stat=await fs.lstat(directory);
  if(!stat.isDirectory()||stat.isSymbolicLink())throw new Error('Unsafe runtime output '+relative);
}

async function checkOutputFile(root,relative){
  try{
    const stat=await fs.lstat(path.join(root,relative));
    if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1)throw new Error('Unsafe runtime output '+relative);
  }catch(error){if(error.code!=='ENOENT')throw error;}
}

/** Check ancestors in order. In particular, a stale Windows junction in
 * dist/plugin must not redirect writes or old icon cleanup to an installation. */
export async function writeRuntime(root,runtime){
  for(const folder of outputFolders)await ensureOutputDirectory(root,folder);
  const output=new Map();
  for(const [name,bytes] of Object.entries(runtime.entries)){
    if(!PLUGIN_RUNTIME_FILES.includes(name))throw new Error('Unexpected runtime entry '+name);
    output.set('dist/plugin/'+name,bytes);
  }
  for(const name of ['relay/ps-ai-gateway.mjs','THIRD_PARTY_NOTICES.txt','LICENSE'])
    output.set('dist/gateway/'+path.basename(name),runtime.entries[name]);
  output.set('artifacts/build-metafile.json',JSON.stringify(runtime.metafile,null,2));
  output.set('artifacts/build-runtime.json',JSON.stringify(runtime.receipt,null,2)+'\n');
  const retired=['panel.png','panel@1x.png','panel@2x.png'].map(name=>'dist/plugin/icons/'+name);
  for(const name of [...output.keys(),...retired])await checkOutputFile(root,name);
  for(const name of retired)await fs.rm(path.join(root,name),{force:true});
  for(const [name,bytes] of output)await fs.writeFile(path.join(root,name),bytes);
  await verifyRuntime(root,runtime);
}
