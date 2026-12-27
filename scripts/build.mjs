import {assembleRuntime,writeRuntime} from './runtime-build.mjs';

const root=process.cwd();
const runtime=await assembleRuntime(root);
await writeRuntime(root,runtime);
console.log('Built dist/plugin and dist/gateway',runtime.receipt.buildId);
