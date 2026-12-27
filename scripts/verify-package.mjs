import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {assembleRuntime,verifyRuntime} from './runtime-build.mjs';
import {verifyArchives} from './release/artifacts.mjs';
import {validateProjectVersions} from './release/policy.mjs';

export async function verifyLocalPackages({root,directory,sourceRef='main'}){
  if(!directory?.trim())throw new Error('Choose the directory containing the three archives and checksum files');
  const pkg=JSON.parse(await fs.readFile(path.join(root,'package.json'),'utf8'));
  const project=await validateProjectVersions(root,'v'+pkg.version);
  const runtime=await assembleRuntime(root);
  await verifyRuntime(root,runtime);
  const {archives,files}=await verifyArchives({root,directory,...project,sourceRef});
  return {
    schemaVersion:1,...project,sourceRef,buildId:runtime.receipt.buildId,fingerprint:runtime.receipt.fingerprint,
    archives:archives.map(({name,entries})=>{
      const {sha256,size}=files.find(file=>file.name===name);
      return {name,entries,size,sha256};
    })
  };
}

if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  const {values}=parseArgs({options:{dir:{type:'string'},json:{type:'boolean'}}});
  const report=await verifyLocalPackages({
    root:process.cwd(),directory:values.dir??process.env.PSAI_RELEASE_DIR??'release',
    sourceRef:process.env.PSAI_SOURCE_REF??'main'
  });
  if(values.json)console.log(JSON.stringify(report,null,2));
  else{
    console.log('Verified local build',report.buildId);
    for(const file of report.archives)console.log(file.sha256,file.name,'('+file.entries+' files)');
  }
}
