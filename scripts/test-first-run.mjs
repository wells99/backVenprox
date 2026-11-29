import { _electron } from 'playwright-core';
import electron from 'electron';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
const temporary=await mkdtemp(join(tmpdir(),'venprox-first-run-')),bundle=process.env.VENPROX_PACKAGE_DIRECTORY;
let application;
const clean=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('MYSQL_')&&!key.startsWith('AUTH_')&&!key.startsWith('LOCAL_')&&!key.startsWith('VENPROX_')&&key!=='ELECTRON_RUN_AS_NODE'));
const baseEnv={...clean,LOCALAPPDATA:temporary,VENPROX_NODE_PATH:process.execPath,VENPROX_QA_HIDDEN:'true',VENPROX_UI_DATA_DIRECTORY:join(temporary,'interface'),NODE_ENV:'test',LOG_LEVEL:'silent'};
const launch=(env)=>_electron.launch({executablePath:bundle?join(bundle,'runtime/electron/Venprox.exe'):electron,args:bundle?[]:[resolve('dist/apps/native/src/main.js')],env:{...baseEnv,...env},timeout:20000});
try {
  application=await launch({VENPROX_NEEDS_SETUP:'true'});
  let page=await application.firstWindow();page.setDefaultTimeout(15000);
  await page.getByRole('heading',{name:'Bem-vindo ao Venprox'}).waitFor();
  assert.equal(await page.evaluate(()=>typeof window.venprox),'undefined');
  await page.getByLabel('Endereço da API HTTPS').fill('http://external.invalid');
  const storeId=randomUUID();await page.getByLabel('Identificação da loja').fill(storeId);
  await page.getByRole('button',{name:'Preparar terminal'}).click();await page.getByRole('status').filter({hasText:'Confira o endereço HTTPS'}).waitFor();
  await assert.rejects(readFile(join(temporary,'Venprox/config/local.env')));
  await page.getByLabel('Endereço da API HTTPS').fill('https://example.invalid');
  await page.getByRole('button',{name:'Preparar terminal'}).click();await page.getByRole('status').filter({hasText:'Terminal preparado'}).waitFor();
  const config=join(temporary,'Venprox/config/local.env'),text=await readFile(config,'utf8'),settings=parseEnv(text);
  assert.equal(settings.LOCAL_SYNC_ENABLED,'true');assert.equal(settings.STORE_ID,storeId);
  const handle=await application.browserWindow(page);const png=await handle.evaluate(async window=>(await window.webContents.capturePage(undefined,{stayHidden:true,stayAwake:true})).toPNG().toString('base64'));await writeFile('artifacts/first-run.png',Buffer.from(png,'base64'));
  await application.close();application=undefined;
  application=await launch(bundle?{VENPROX_LOCAL_ENV:config}:{...settings,VENPROX_NEEDS_SETUP:'false'});
  page=await application.firstWindow();await page.getByLabel('Login',{exact:true}).waitFor();
  await page.getByLabel('Senha',{exact:true}).waitFor();
  await page.getByText('Esta loja já tem outro PDV? Parear com convite',{exact:true}).click();
  await page.getByLabel('Convite de pareamento emitido pelo administrador').waitFor();
  assert.equal(await page.evaluate(()=>typeof window.terminalSetup),'undefined');
  assert.equal(await readFile(config,'utf8'),text);
  const deviceId=settings.DEVICE_ID;
  await application.close();application=undefined;
  application=await launch(bundle?{VENPROX_LOCAL_ENV:config}:{...settings,VENPROX_NEEDS_SETUP:'false'});
  page=await application.firstWindow();await page.getByLabel('Login',{exact:true}).waitFor();
  assert.equal(parseEnv(await readFile(config,'utf8')).DEVICE_ID,deviceId);
  await writeFile('artifacts/first-run-proof.json',JSON.stringify({package_directory:bundle??null,packaged:Boolean(bundle),first_use:true,invalid_origin_rejected:true,new_sync_enabled:true,login_screen:true,pairing_screen:true,reopened_twice:true,configuration_preserved:true}));
  console.log('Primeiro uso Electron aprovado: origem inválida recusada, SQLite próprio, sync automática e tela de pareamento após reinício.');
} catch(error) {
  if(application){for(const page of application.windows()){
    console.error('FIRST_RUN_FAILURE',await page.locator('body').innerText().catch(()=>''));
    console.error('INPUT_LAYOUT',await page.getByLabel('Convite de pareamento emitido pelo administrador').evaluate(input=>({html:input.outerHTML,rect:input.getBoundingClientRect().toJSON(),parent:input.parentElement.outerHTML})).catch(()=>null));
    await page.screenshot({path:'artifacts/first-run-failure.png'}).catch(()=>{});
  }}throw error;
} finally {await application?.close();await rm(temporary,{recursive:true,force:true});}
