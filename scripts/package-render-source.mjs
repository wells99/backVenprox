import { cp, mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import { resolve, join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify, parseEnv } from 'node:util';
import { createHash } from 'node:crypto';
const backend=resolve(dirname(fileURLToPath(import.meta.url)),'..'),root=dirname(backend),build=JSON.parse(await readFile(join(backend,'artifacts/desktop-latest.json'),'utf8')).build_id;
const destination=join(backend,'artifacts','render-source-'+build+'-'+Date.now());await mkdir(destination);
for(const project of ['backVenprox','front-Venprox']) {
  const source=join(root,project),target=join(destination,project);await mkdir(target);
  const directories=project==='backVenprox'?['apps','packages','migrations']:['src','public'];
  for(const directory of directories)await cp(join(source,directory),join(target,directory),{recursive:true,filter:path=>!/(?:^|[\\/])(?:\.git|\.env[^\\/]*|node_modules|artifacts|dist)(?:[\\/]|$)/i.test(path)}).catch(error=>{if(error.code!=='ENOENT'||directory!=='public')throw error;});
  for(const name of await readdir(source))if(/^(?:index\.html|package(?:-lock)?\.json|tsconfig(?:\.[\w-]+)?\.json|vite\.config\.ts|\.node-version)$/.test(name))await cp(join(source,name),join(target,name));
}
await cp(join(root,'render.yaml'),join(destination,'render.yaml'));
await mkdir(join(destination,'backVenprox/deploy'));
await cp(join(backend,'deploy/render.env.template'),join(destination,'backVenprox/deploy/render.env.template'));
await mkdir(join(destination,'backVenprox/scripts'));
for(const script of ['probe-deployment.ts','migrate-financial.ts'])await cp(join(backend,'scripts',script),join(destination,'backVenprox/scripts',script));
await writeFile(join(destination,'.gitignore'),'.env*\nnode_modules/\ndist/\nartifacts/\n*.pem\n*.key\n*.db\n*.sqlite\n');
const privateValues=[]; // compare privately; never print credentials
for(const name of (await readdir(backend)).filter(name=>name.startsWith('.env'))) {
  if(name.endsWith('.example'))continue; // Public templates may intentionally reuse placeholder values.
  const values=Object.entries(parseEnv(await readFile(join(backend,name),'utf8'))).filter(([key,value])=>/(PASSWORD|SECRET|TOKEN|FINGERPRINT_KEY)$/.test(key)&&value.length>=12).map(([,value])=>value);
  privateValues.push(...values);
}
const files=[];async function scan(directory){for(const entry of await readdir(directory,{withFileTypes:true})){const path=join(directory,entry.name);if(entry.isDirectory())await scan(path);else{if(/\.(?:pem|key|db|sqlite)$/i.test(entry.name)||entry.name.startsWith('.env'))throw new Error('PRIVATE_FILE_IN_RENDER_SOURCE');const bytes=await readFile(path),text=bytes.toString('utf8');if(privateValues.some(value=>text.includes(value)))throw new Error('PRIVATE_VALUE_IN_RENDER_SOURCE');files.push({path:relative(destination,path).replaceAll('\\','/'),sha256:createHash('sha256').update(bytes).digest('hex')});}}}
await scan(destination);
const archive=destination+'.zip';await promisify(execFile)('tar.exe',['-a','-cf',archive,'-C',destination,'.'],{windowsHide:true});
const proof={build_id:build,directory:destination,archive,files:files.length,credentials_embedded:false,sha256:createHash('sha256').update(await readFile(archive)).digest('hex')};
await writeFile(join(backend,'artifacts/render-source-latest.json'),JSON.stringify(proof,null,2));console.log(JSON.stringify(proof));
