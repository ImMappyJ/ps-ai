import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {unzipSync} from 'fflate';

const script=(name:string)=>import(pathToFileURL(path.resolve('scripts',name+'.mjs')).href);
async function fixture(run:(root:string)=>Promise<void>){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'ps-ai-local-build-'));
  try{await run(root);}finally{await fs.rm(root,{recursive:true,force:true});}
}

test('运行包指纹取自可重复构建的交付内容，回读会拒绝等长改写',async()=>fixture(async root=>{
  const {assembleRuntime,verifyRuntime}=await script('runtime-build');
  const {PLUGIN_RUNTIME_FILES}=await script('package');
  const first=await assembleRuntime(process.cwd()),second=await assembleRuntime(process.cwd());
  assert.deepEqual(first.receipt,second.receipt);
  assert.deepEqual(Object.keys(first.receipt.files).sort(),[...PLUGIN_RUNTIME_FILES].sort());
  assert.match(first.receipt.fingerprint,/^[a-f0-9]{64}$/);
  assert.ok(first.receipt.buildId.endsWith(first.receipt.fingerprint.slice(0,12)));
  for(const [file,bytes] of Object.entries<Uint8Array>(first.entries)){
    assert.equal(first.receipt.files[file],createHash('sha256').update(bytes).digest('hex'));
    const output=path.join(root,'dist/plugin',file);
    await fs.mkdir(path.dirname(output),{recursive:true});
    await fs.writeFile(output,bytes);
  }
  await verifyRuntime(root,second);
  const stale=Buffer.from(first.entries['main.js']);
  stale[0]^=1;
  await fs.writeFile(path.join(root,'dist/plugin/main.js'),stale);
  await assert.rejects(verifyRuntime(root,second),/stale or modified.*main\.js/);
}));

test('相同输入生成相同归档，插件目录中的额外 PNG 不可随包出货',async()=>fixture(async root=>{
  const {createPackage,createPortablePackage}=await script('package');
  const input=path.join(root,'input');
  await fs.mkdir(path.join(input,'icons'),{recursive:true});
  await fs.copyFile('plugin/manifest.json',path.join(input,'manifest.json'));
  for(const name of ['main.js','index.html','LICENSE','INSTALL.md','icons/plugin.png']){
    await fs.writeFile(path.join(input,name),'fixture '+name);
  }
  for(const [kind,create] of [['ccx',createPackage],['portable',createPortablePackage]] as const){
    const file=path.join(root,kind+'.zip');
    await create(input,file);
    const original=await fs.readFile(file);
    assert.equal(original.readUInt16LE(10),0);
    assert.equal(original.readUInt16LE(12),(20<<9)+(1<<5)+1); // DOS date for 2000-01-01.
    const prefix=kind==='ccx'?'':'PS-AI-FOR-ME/';
    assert.equal(Buffer.from(unzipSync(original)[prefix+'LICENSE']).toString(),'fixture LICENSE');
    await fs.utimes(path.join(input,'main.js'),1,1);
    await create(input,file);
    assert.deepEqual(await fs.readFile(file),original);
  }
  await fs.writeFile(path.join(input,'icons/obsolete.png'),'stale');
  await assert.rejects(createPackage(input,path.join(root,'extra.ccx')),/obsolete\.png/);
}));

test('默认发行目录已有文件时留存原批次并提示选择空目录',async()=>fixture(async root=>{
  await fs.mkdir(path.join(root,'release'));
  await fs.writeFile(path.join(root,'release','existing.ccx'),'old batch');
  const env={...process.env};
  delete env.PSAI_RELEASE_DIR;
  const result=spawnSync(process.execPath,[path.resolve('scripts/package.mjs')],{cwd:root,env,encoding:'utf8'});
  assert.notEqual(result.status,0);
  assert.match(result.stderr,/nonempty.*PSAI_RELEASE_DIR/);
  assert.equal(await fs.readFile(path.join(root,'release','existing.ccx'),'utf8'),'old batch');
}));

test('构建遇到指向输出目录外的旧入口时不会修改其他目录',async()=>fixture(async root=>{
  const {writeRuntime}=await script('runtime-build');
  const elsewhere=path.join(root,'other');
  await fs.mkdir(elsewhere);await fs.mkdir(path.join(root,'dist'));
  await fs.writeFile(path.join(elsewhere,'main.js'),'keep');
  await fs.symlink(elsewhere,path.join(root,'dist/plugin'),process.platform==='win32'?'junction':'dir');
  await assert.rejects(writeRuntime(root,{entries:{'main.js':Buffer.from('changed')}}),/Unsafe runtime output/);
  assert.deepEqual(await fs.readdir(elsewhere),['main.js']);
  assert.equal(await fs.readFile(path.join(elsewhere,'main.js'),'utf8'),'keep');
}));
