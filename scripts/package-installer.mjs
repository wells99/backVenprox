import { access, readFile, mkdir, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
if(process.platform!=='win32')throw new Error('WINDOWS_REQUIRED');
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const bundle=JSON.parse(await readFile(join(root,'artifacts/desktop-latest.json'),'utf8'));
const manifest=JSON.parse(await readFile(join(bundle.directory,'distribution.json'),'utf8'));
const metadata=JSON.parse(await readFile(join(root,'package.json'),'utf8'));
// Verify every distributable file before including it in the installer.
for(const item of manifest.files){const file=resolve(bundle.directory,item.path);if(!file.startsWith(resolve(bundle.directory)+'\\'))throw new Error('PACKAGE_PATH_INVALID');const hash=createHash('sha256');for await(const chunk of createReadStream(file))hash.update(chunk);if(hash.digest('hex')!==item.sha256)throw new Error('PACKAGE_HASH_MISMATCH');}
const candidates=[process.env.ISCC_PATH,join(process.env.LOCALAPPDATA,'VenproxBuildTools/InnoSetup/ISCC.exe'),...['7','6'].map(v=>join(process.env['ProgramFiles(x86)']??'C:/Program Files (x86)',`Inno Setup ${v}/ISCC.exe`))].filter(Boolean);
let compiler;for(const file of candidates)if(await access(file).then(()=>true,()=>false)){compiler=file;break;}
if(!compiler)throw new Error('INNO_SETUP_REQUIRED: install official Inno Setup and set ISCC_PATH');
const output=join(root,'artifacts/installer',bundle.build_id);await mkdir(output,{recursive:true});
const args=['/Qp',`/DPackageDir=${bundle.directory}`,`/DBuildId=${bundle.build_id}`,`/DAppVersion=${metadata.version}`,`/DOutputDir=${output}`,join(root,'deploy/windows/Venprox.iss')];
const code=await new Promise((done,reject)=>{const child=spawn(compiler,args,{windowsHide:true,stdio:'inherit'});child.once('error',reject);child.once('exit',done);});
if(code!==0)throw new Error('INSTALLER_COMPILATION_FAILED');
const file=join(output,'Venprox-Setup.exe'),hash=createHash('sha256');for await(const chunk of createReadStream(file))hash.update(chunk);
const proof={file,build_id:bundle.build_id,sha256:hash.digest('hex'),signed:false};await writeFile(join(root,'artifacts/installer-latest.json'),JSON.stringify(proof,null,2));console.log(JSON.stringify(proof));
