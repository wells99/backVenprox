import { cp, mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import { resolve, join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify, parseEnv } from 'node:util';
import { createHash } from 'node:crypto';
const backend=resolve(dirname(fileURLToPath(import.meta.url)),'..'),root=dirname(backend);
const newStore=process.argv.includes('--new-store');
const build=process.argv.includes('--source-only')?JSON.parse(await readFile(join(backend,'package.json'),'utf8')).version+'-'+Date.now():JSON.parse(await readFile(join(backend,'artifacts/desktop-latest.json'),'utf8')).build_id;
const destination=join(backend,'artifacts','render-source-'+build+'-'+Date.now());await mkdir(destination);
for(const project of ['backVenprox','front-Venprox']) {
  const source=join(root,project),target=join(destination,project);await mkdir(target);
  const directories=project==='backVenprox'?['apps','packages','migrations']:['src','public'];
  for(const directory of directories)await cp(join(source,directory),join(target,directory),{recursive:true,filter:path=>!/(?:^|[\\/])(?:\.git|\.env[^\\/]*|node_modules|artifacts|dist)(?:[\\/]|$)/i.test(path)}).catch(error=>{if(error.code!=='ENOENT'||directory!=='public')throw error;});
  for(const name of await readdir(source))if(/^(?:index\.html|package(?:-lock)?\.json|tsconfig(?:\.[\w-]+)?\.json|vite\.config\.ts|\.node-version)$/.test(name))await cp(join(source,name),join(target,name));
}
await cp(join(root,'render.yaml'),join(destination,'render.yaml'));
if(newStore){
  const manifest=join(destination,'backVenprox/package.json'),metadata=JSON.parse(await readFile(manifest,'utf8'));
  metadata.scripts=Object.fromEntries(Object.entries(metadata.scripts).filter(([name])=>['build','typecheck','start:api','start:render'].includes(name)));
  await writeFile(manifest,JSON.stringify(metadata,null,2)+'\n');
  const blueprint=join(destination,'render.yaml');await writeFile(blueprint,(await readFile(blueprint,'utf8')).replace('name: venprox-homologacao','name: venprox-loja'));
}
await mkdir(join(destination,'backVenprox/deploy'));
await cp(join(backend,'deploy/render.env.template'),join(destination,'backVenprox/deploy/render.env.template'));
await mkdir(join(destination,'backVenprox/scripts'));
for(const script of ['probe-deployment.ts','migrate-financial.ts','dev-desktop.mjs'])await cp(join(backend,'scripts',script),join(destination,'backVenprox/scripts',script));
await writeFile(join(destination,'DEPLOY-RENDER.txt'),`Venprox: pagamentos de fiado como vendas, categorias e interface — schema 19

1. Atualize o repositório usado pela Render com o conteúdo deste ZIP. Mantenha render.yaml, backVenprox/ e front-Venprox/ na raiz.
2. Preserve as variáveis de ambiente, identidade da loja, chaves e credenciais existentes.
3. Mantenha o Build Command anterior:
   npm --prefix front-Venprox ci --include=dev && npm --prefix front-Venprox run build && npm --prefix backVenprox ci --include=dev && npm --prefix backVenprox run build
4. Mantenha o Start Command anterior:
   cd backVenprox && npm run start:render
5. Faça o deploy manual. Na configuração atual (REQUIRE_RESTRICTED_SQL=false), a API confere a identidade da loja, cria uma cópia antes da alteração e executa as migrações pendentes do MySQL remoto ANTES de abrir a porta HTTP. Não é necessário executar migração manual nem usar pre-deploy.
6. A atualização preserva clientes, vendas, movimentos de caixa, usuários, senhas, chaves e a política offline. Não executa setup e não cria outro administrador. Nas reinicializações seguintes, migrações já aplicadas são apenas conferidas.
7. A conta SQL configurada deve permitir CREATE, ALTER, DROP e INDEX, além de DML. MYSQL_AUTO_MIGRATE=false desativa a atualização automática; REQUIRE_RESTRICTED_SQL=true mantém a política de migração separada. Não combine MYSQL_AUTO_MIGRATE=true com REQUIRE_RESTRICTED_SQL=true.
8. Confira nos logs: database_prepare, database_ready com schema_version 19 e ready. Falhas de persistência agora mostram código seguro específico, sem SQL ou credenciais.
9. Publique este backend antes de distribuir o novo EXE: pagamentos com caixa usam o evento credit.recorded.v2. A versão recebe também os eventos antigos credit.recorded.v1, sem recontar pagamentos anteriores. Não há nova migração além do schema 19.
10. A criação de categorias no terminal usa category.created.v1; o filtro é aplicado no backend antes da paginação.
11. Use código de terminal com schema 19 para sincronizar Fiado. No desenvolvimento: npm run desktop:dev em backVenprox.

Este ZIP não contém .env, credenciais, bancos, node_modules ou instalador Windows. Não executa deploy nem altera o banco remoto durante sua preparação.
`);
await writeFile(join(destination,'.gitignore'),'.env*\nnode_modules/\ndist/\nartifacts/\n*.pem\n*.key\n*.db\n*.sqlite\n');
const privateValues=[]; // compare privately; never print credentials
if(newStore){
  await cp(join(root,'docs/GUIA-PAINEL-E-DUAS-LOJAS.md'),join(destination,'GUIA-IMPLANTACAO.md'));
  await writeFile(join(destination,'DEPLOY-RENDER.txt'),`Venprox — backend de loja independente\n\n1. Use este código em um repositório privado, mantendo backVenprox/ e front-Venprox/ na raiz.\n2. Consulte GUIA-IMPLANTACAO.md. Gere o ID e código no seu Painel, que não acompanha este pacote.\n3. Importe a configuração exportada pela central, complete um banco MySQL exclusivo e faça deploy.\n4. Ative pela web; entre com admin/admin e troque a senha.\n5. Desative STORE_BOOTSTRAP_ENABLED e remova o token temporário após conferir a implantação.\n\nEste pacote não contém o Painel, gerador administrativo de IDs/códigos, arquivos privados ou dados da homologação.\n`);
}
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
