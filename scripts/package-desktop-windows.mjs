import { cp,copyFile,mkdir,readFile,writeFile,readdir,stat,rename } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname,join,relative,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { assertSupportedRuntime } from '../dist/packages/infrastructure/runtime/src/system.js';
if(process.platform!=='win32'||process.arch!=='x64')throw new Error('WINDOWS_X64_REQUIRED');
// npm only warns about engines. Refuse an incompatible runtime before creating a release.
assertSupportedRuntime();
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..'),metadata=JSON.parse(await readFile(join(root,'package.json'),'utf8')),buildId=metadata.version+'-'+Date.now(),destination=join(root,'artifacts','desktop-win-x64-'+buildId),backend=join(destination,'backend');
await mkdir(backend,{recursive:true});await mkdir(join(destination,'runtime'),{recursive:true});
await copyFile(process.execPath,join(destination,'runtime','node.exe'));
await cp(join(root,'node_modules/electron/dist'),join(destination,'runtime/electron'),{recursive:true});await rename(join(destination,'runtime/electron/electron.exe'),join(destination,'runtime/electron/Venprox.exe'));await rename(join(destination,'runtime/electron/electron_wer.dll'),join(destination,'runtime/electron/Venprox_wer.dll')).catch(e=>{if(e.code!=='ENOENT')throw e;});
await cp(join(root,'assets'),join(backend,'assets'),{recursive:true});
await cp(join(root,'dist'),join(backend,'dist'),{recursive:true});await mkdir(join(backend,'apps/native'),{recursive:true});for(const file of ['preload.cjs','setup-preload.cjs','setup.html','setup.css','setup.js','recovery-preload.cjs','recovery.html','recovery.css','recovery.js'])await copyFile(join(root,'apps/native',file),join(backend,'apps/native',file));
await cp(resolve(root,'../front-Venprox/dist'),join(destination,'front-Venprox/dist'),{recursive:true});
await writeFile(join(backend,'package.json'),JSON.stringify({type:'module',private:true,version:metadata.version,dependencies:metadata.dependencies}));
const npm=join(dirname(process.execPath),'node_modules/npm/bin/npm-cli.js');let packagePaths;
try{await stat(npm);const {stdout}=await promisify(execFile)(process.execPath,[npm,'ls','--omit=dev','--all','--parseable'],{cwd:root,windowsHide:true});packagePaths=[...new Set(stdout.trim().split(/\r?\n/).filter(p=>p&&resolve(p)!==root))].map(p=>relative(root,p));}
catch(error){if(error?.code!=='ENOENT')throw error;const lock=JSON.parse(await readFile(join(root,'package-lock.json'),'utf8'));packagePaths=Object.entries(lock.packages??{}).filter(([path,metadata])=>path.startsWith('node_modules/')&&!metadata.dev&&!metadata.devOptional).map(([path])=>path);}
for(const path of packagePaths){if(!path.startsWith('node_modules\\')&&!path.startsWith('node_modules/'))throw new Error('DEPENDENCY_OUTSIDE_WORKSPACE');const source=join(root,path);if(await stat(source).then(()=>true,()=>false))await cp(source,join(backend,path),{recursive:true,filter:p=>!/(?:^|[\\/])(?:test|tests|bench|benchmarks|examples|docs|\.github)(?:[\\/]|$)/i.test(relative(source,p))});}
// Exercise the shipped executable and native bindings, using only bundled dependencies.
const probe = `import {assertSupportedRuntime} from './dist/packages/infrastructure/runtime/src/system.js';
import Database from 'better-sqlite3';import {hash,verify} from 'argon2';
assertSupportedRuntime();const db=new Database(':memory:');db.prepare('SELECT 1').get();db.close();
if(!await verify(await hash('venprox-runtime-probe'),'venprox-runtime-probe'))throw new Error('ARGON2_RUNTIME_INVALID');
console.log(JSON.stringify({node:process.version,sqlite:true,argon2:true}));`;
const {stdout:runtimeProof}=await promisify(execFile)(join(destination,'runtime/node.exe'),['--input-type=module','--eval',probe],{cwd:backend,windowsHide:true,timeout:30000});
await writeFile(join(destination,'runtime-proof.json'),JSON.stringify(JSON.parse(runtimeProof),null,2));
const app=join(destination,'runtime/electron/resources/app');await mkdir(app,{recursive:true});await writeFile(join(app,'package.json'),JSON.stringify({name:'venprox',version:metadata.version,main:'main.cjs',private:true}));
await writeFile(join(app,'main.cjs'),`const {join}=require('node:path');const {pathToFileURL}=require('node:url');const {existsSync}=require('node:fs');const root=join(__dirname,'../../../..');process.chdir(join(root,'backend'));process.env.VENPROX_NODE_PATH=join(root,'runtime/node.exe');if(process.env.VENPROX_LOCAL_ENV||process.env.VENPROX_QA_HIDDEN!=='true'){const file=process.env.VENPROX_LOCAL_ENV||join(process.env.LOCALAPPDATA,'Venprox/config/local.env');if(!existsSync(file)){if(process.env.VENPROX_LOCAL_ENV){require('electron').dialog.showErrorBox('Configuração ausente','O arquivo de configuração indicado não existe. Solicite suporte para preservar a instalação.');require('electron').app.exit(1);}else{process.env.VENPROX_NEEDS_SETUP='true';process.env.NODE_ENV='production';}}else{delete process.env.VENPROX_NEEDS_SETUP;process.loadEnvFile(file);process.env.NODE_ENV='production';}}import(pathToFileURL(join(root,'backend/dist/apps/native/src/main.js')).href);`);
await writeFile(join(destination,'Iniciar-Venprox.vbs'),'Set s = CreateObject("WScript.Shell")\r\nSet f = CreateObject("Scripting.FileSystemObject")\r\ns.Run Chr(34) & f.BuildPath(f.GetParentFolderName(WScript.ScriptFullName), "runtime\\electron\\Venprox.exe") & Chr(34), 0, False\r\n');
await cp(join(root,'deploy/windows'),join(destination,'tools'),{recursive:true});
const files=[];async function scan(directory){for(const entry of await readdir(directory,{withFileTypes:true})){const path=join(directory,entry.name);if(entry.isSymbolicLink())throw new Error('SYMLINK_IN_PACKAGE');if(entry.isDirectory())await scan(path);else{if(entry.name.startsWith('.env')||/\.(db|sqlite|pem|key)$/i.test(entry.name))throw new Error('PRIVATE_FILE_IN_PACKAGE');const hash=createHash('sha256');for await(const chunk of createReadStream(path))hash.update(chunk);files.push({path:relative(destination,path).replaceAll('\\','/'),bytes:(await stat(path)).size,sha256:hash.digest('hex')});}}}await scan(destination);
await writeFile(join(destination,'distribution.json'),JSON.stringify({format:1,build_id:buildId,node:process.version,electron:JSON.parse(await readFile(join(root,'node_modules/electron/package.json'),'utf8')).version,platform:'win32',arch:'x64',signed:false,files},null,2));
await writeFile(join(root,'artifacts/desktop-latest.json'),JSON.stringify({directory:destination,build_id:buildId}));console.log(JSON.stringify({packaged:true,directory:destination,build_id:buildId,files:files.length,credentials_embedded:false,signed:false}));
