import { CreditService } from '../../../packages/application/src/credit-service.js';
import {exportPortableBackup} from '../../../packages/infrastructure/sqlite/src/portable-recovery.js';
import {internalPortableExport} from '../../../packages/contracts/src/portable-recovery.js';
import { defaultTerminalSessionHours } from '../../../packages/domain/src/terminal-session.js';
import { readdir,readFile } from 'node:fs/promises';
import { dirname,join } from 'node:path';
import { RecoveryService } from '../../../packages/application/src/recovery.js';
import { sqliteRecoveryPort } from '../../../packages/infrastructure/sqlite/src/recovery.js';
import { recoveryCommands,RecoveryResponse } from '../../../packages/contracts/src/recovery.js';
import { Value } from 'typebox/value';
import { createGetLocalDiagnostics } from '../../../packages/application/src/get-local-diagnostics.js';
import { LocalCommandSchema } from '../../../packages/contracts/src/system.js';
import { errorResponse, withinPayloadLimits } from '../../../packages/contracts/src/common.js';
import type { LocalDiagnostics } from '../../../packages/contracts/src/ipc.js';
import { loadLocalConfig } from '../../../packages/infrastructure/runtime/src/config.js';
import { createLogger, reportBootFailure } from '../../../packages/infrastructure/runtime/src/logger.js';
import { assertSupportedRuntime, systemClock } from '../../../packages/infrastructure/runtime/src/system.js';
import { installShutdown } from '../../../packages/infrastructure/runtime/src/shutdown.js';
import { openSqliteRuntime } from '../../../packages/infrastructure/sqlite/src/runtime-diagnostics.js';
import { openLocalPersistence, SqliteStore } from '../../../packages/infrastructure/sqlite/src/store.js';
import { LocalAuthService, type LocalIdentityCache } from '../../../packages/application/src/local-auth.js';
import { ApplicationError } from '../../../packages/application/src/application-error.js';
import { PersistenceError } from '../../../packages/application/src/persistence.js';
import { authIpcCommands, AuthIpcResponse } from '../../../packages/contracts/src/auth.js';
import { normalizeLoginKey } from '../../../packages/contracts/src/common.js';
import { sqliteAuthCache } from '../../../packages/infrastructure/sqlite/src/auth-cache.js';
import { windowsSecretProtector } from '../../../packages/infrastructure/native/src/dpapi.js';
import { identityGateway } from '../../../packages/infrastructure/security/src/identity-gateway.js';
import { createAuthCrypto, generateAuthKeys } from '../../../packages/infrastructure/security/src/crypto.js';
import { CatalogService } from '../../../packages/application/src/catalog-service.js';
import { StockService } from '../../../packages/application/src/stock-service.js';
import { CashService } from '../../../packages/application/src/cash-service.js';
import { SalesService } from '../../../packages/application/src/sales-service.js';
import { ReversalService } from '../../../packages/application/src/reversal-service.js';
import { ClosureService } from '../../../packages/application/src/closure-service.js';
import { ReminderService } from '../../../packages/application/src/reminder-service.js';
import { sqliteBusinessUnitOfWork } from '../../../packages/infrastructure/sqlite/src/business.js';
import { businessHash } from '../../../packages/infrastructure/persistence/src/business-repository.js';
import { uuidGenerator } from '../../../packages/infrastructure/runtime/src/system.js';
import { businessIpcCommands, BusinessIpcResponse, businessEnvelope } from '../../../packages/contracts/src/catalog-stock.js';
import { executeBusiness } from './business.js';
import { LocalSyncService } from '../../../packages/application/src/local-sync-service.js';
import { sqliteLocalSyncUnitOfWork } from '../../../packages/infrastructure/sqlite/src/local-sync.js';
import { localSyncCommands, LocalSyncResponse } from '../../../packages/contracts/src/local-sync.js';
import { SyncEnvelope, SyncReceipt } from '../../../packages/contracts/src/sync.js';
import { syncEnvelopeHash } from '../../../packages/infrastructure/security/src/sync-validation.js';
import { SyncCoordinator } from '../../../packages/application/src/sync-coordinator.js';
import { LocalSyncResolutionService } from '../../../packages/application/src/local-sync-resolution.js';
import { sqliteCoordinatorUnitOfWork } from '../../../packages/infrastructure/sqlite/src/sync-replica.js';
import { syncGateway,syncHttpClient } from '../../../packages/infrastructure/security/src/sync-gateway.js';
import { ResolutionResponse } from '../../../packages/contracts/src/sync-resolutions.js';
import type { ResolutionResult } from '../../../packages/application/src/sync-resolution-ports.js';
import { syncLoop } from '../../../packages/infrastructure/runtime/src/sync-loop.js';
import {LocalCashRanking} from '../../../packages/application/src/local-cash-ranking.js';
import {CashRankingResponse,type CashRankingData} from '../../../packages/contracts/src/cash-analytics.js';
import { ReadService } from '../../../packages/application/src/read-service.js';
import { sqliteReadUnitOfWork } from '../../../packages/infrastructure/sqlite/src/reads.js';
import { readCommands,QueryResponse } from '../../../packages/contracts/src/reads.js';

async function startLocalService(){
  const supervised=typeof process.send==='function';
  let interrupted=supervised&&!process.connected;
  const disconnected=()=>{interrupted=true;};
  const earlyMessage=(value:unknown)=>{if(value&&typeof value==='object'&&'type'in value&&value.type==='shutdown')interrupted=true;};
  process.once('disconnect',disconnected);process.on('message',earlyMessage);
  let opened:{close:()=>void|Promise<void>}|undefined;
try {
  if(interrupted)return;
  assertSupportedRuntime();
  const config = loadLocalConfig(process.env);
  const logger = createLogger('local-service', config.logLevel);
  const sqlite = config.databasePath === ':memory:' ? openSqliteRuntime(config.databasePath)
    : await openLocalPersistence(config.databasePath, config.identity!);
  opened=sqlite;
  if(interrupted||supervised&&!process.connected){await sqlite.close();return;}
  const recovery='store'in sqlite&&sqlite.store instanceof SqliteStore?new RecoveryService(sqliteRecoveryPort(sqlite.store,process.env.LOCAL_BACKUP_DIRECTORY??join(dirname(config.databasePath),'backups'),process.env.RECOVERY_KEY_FILE,process.env.LOCAL_RECOVERY_DIRECTORY??join(dirname(config.databasePath),'recovery')),config.identity!.store_id,config.identity!.device_id,()=>systemClock.now().toISOString()):undefined;
  const getDiagnostics = createGetLocalDiagnostics(sqlite.repository, systemClock);
  let localAuth: LocalAuthService | undefined;
  let cache:LocalIdentityCache|undefined;
  const network=new AbortController();
  const localSync='store'in sqlite&&sqlite.store instanceof SqliteStore?new LocalSyncService({unitOfWork:sqliteLocalSyncUnitOfWork(sqlite.store),storeId:config.identity!.store_id,deviceId:config.identity!.device_id,clock:systemClock,ids:uuidGenerator,hashEnvelope:syncEnvelopeHash,validateEnvelope:(value)=>Value.Check(SyncEnvelope,value),validateReceipt:(value)=>Value.Check(SyncReceipt,value),random:Math.random}):undefined;
  await localSync?.initialize();
  const business='store' in sqlite&&sqlite.store instanceof SqliteStore?{unitOfWork:sqliteBusinessUnitOfWork(sqlite.store),
    storeId:config.identity!.store_id,deviceId:config.identity!.device_id,local:true,clock:systemClock,ids:uuidGenerator,hash:businessHash,remoteWritesEnabled:false}:undefined;
  const catalog=business?new CatalogService(business):undefined,stock=business?new StockService(business):undefined;
  const cash=business?new CashService(business):undefined;
  const sales=business?new SalesService(business,async()=>String((await localAuth?.deviceStatus())?.code??'')):undefined;
  const reversal=business?new ReversalService(business):undefined,closure=business?new ClosureService(business):undefined;
  const credit=business?new CreditService(business,async()=>String((await localAuth?.deviceStatus())?.code??'')):undefined;
  const reminders=business?new ReminderService(business):undefined;
  const reads='store'in sqlite&&sqlite.store instanceof SqliteStore?new ReadService({unitOfWork:sqliteReadUnitOfWork(sqlite.store),storeId:config.identity!.store_id,deviceId:config.identity!.device_id,local:true,clock:systemClock}):undefined;
  if ('store' in sqlite && sqlite.store instanceof SqliteStore && process.env.AUTH_API_ORIGIN) {
    const ephemeral = generateAuthKeys();
    cache=sqliteAuthCache(sqlite.store, windowsSecretProtector(`venprox-auth-v1:${config.identity!.store_id}:${config.identity!.device_id}`));
    localAuth = new LocalAuthService({ storeId: config.identity!.store_id, deviceId: config.identity!.device_id,
      cache,
      gateway: identityGateway(process.env.AUTH_API_ORIGIN,config.identity!.store_id), crypto: createAuthCrypto(ephemeral.privateKey,ephemeral.fingerprintKey), clock: systemClock,
      sessionHours:async()=>{const terminal=await business!.unitOfWork.run(tx=>tx.business.terminalSettings(config.identity!.device_id));return terminal.session_hours??defaultTerminalSessionHours;} });
  }
  const coordinator=localSync&&cache&&process.env.AUTH_API_ORIGIN&&'store'in sqlite&&sqlite.store instanceof SqliteStore?new SyncCoordinator({...localSync.deps,schemaVersion:sqlite.store.status().schema_version,unitOfWork:sqliteCoordinatorUnitOfWork(sqlite.store),gateway:syncGateway(process.env.AUTH_API_ORIGIN,network.signal,config.identity!.store_id),device:()=>cache!.device(),proof:(id)=>cache!.proof!(id)}):undefined;
  const request=process.env.AUTH_API_ORIGIN?syncHttpClient(process.env.AUTH_API_ORIGIN,network.signal,config.identity!.store_id):undefined;
  const ranking=config.identity?new LocalCashRanking(config.identity!.store_id,config.identity!.device_id,systemClock,async()=>{
    const device=await cache?.device();if(!device?.session||!request)throw new ApplicationError('RANKING_LOGIN_REQUIRED','Entre online para consultar o ranking.','unavailable');
    const result=await request('/api/v1/reports/cash-ranking',device,CashRankingResponse,undefined,true);
    const data=result.data as {ranking:CashRankingData|null};if(!data.ranking)throw new ApplicationError('RANKING_UNAVAILABLE','Ranking indisponível.','unavailable');return data.ranking;
  }):undefined;
  const resolutions=coordinator&&request?new LocalSyncResolutionService(coordinator,async(device,id,command)=>(await request('/api/v1/admin/sync-resolutions',device,ResolutionResponse,command,true,{'idempotency-key':id})).data as ResolutionResult):undefined;
  if(coordinator)await coordinator.deps.unitOfWork.run((tx)=>tx.replica.state(config.syncEnabled?'starting':'disabled',null,systemClock.now().toISOString(),config.syncEnabled));
  const synchronization=config.syncEnabled&&coordinator?syncLoop(()=>coordinator.cycle(),config.syncPollMs,()=>logger.warn({event:'sync_cycle_unavailable'},'Ciclo de sincronização interrompido; pendências preservadas.')):undefined;
  const wakeAfterWrite=new Set(['credit.record','cash.open','cash.registerSupply','cash.registerWithdrawal','cash.close','sales.complete','sales.reverse','products.proposeCreate','products.proposeUpdate','categories.proposeCreate','categories.proposeUpdate','customers.createMinimal','customers.proposeUpdate','reminders.save','reminders.resolve','reminders.stop','settings.change','settings.changeTerminal','stock.registerEntry','stock.adjustCount','stock.rebuildProjection']);
  const backupDirectory=process.env.LOCAL_BACKUP_DIRECTORY??join(dirname(config.databasePath),'backups');
  const backups=process.env.RECOVERY_KEY_FILE&&recovery?syncLoop(async()=>{let last=0;const entries=await readdir(backupDirectory).catch(()=>[] as string[]);for(const id of entries){if(!/^[a-f0-9-]{36}$/.test(id))continue;try{const m=JSON.parse(await readFile(join(backupDirectory,id,'manifest.json'),'utf8')) as {descriptor:{created_at:string}};last=Math.max(last,Date.parse(m.descriptor.created_at)||0);}catch{/* Incomplete copies do not prove a backup. */}}if(Date.now()-last>=config.backupIntervalHours*3600000)await recovery.port.prepare();},60000,()=>logger.warn({event:'backup_unavailable'},'Backup diário não confirmado; confira a configuração e o destino externo.')):undefined;
  // Mantém o processo dedicado vivo também na execução manual, sem abrir porta TCP.
  const keepAlive = setInterval(() => {}, 60_000);
  const shutdown = installShutdown({
    logger,
    timeoutMs: config.shutdownTimeoutMs,
    close: async () => {
      clearInterval(keepAlive);
      process.off('message', onMessage);
      network.abort();
      await backups?.stop();
      await synchronization?.stop();
      await coordinator?.exclusive(async()=>{});
      await sqlite.close();
      if (process.connected) process.disconnect();
    },
  });
  const reply=(value:object)=>{
    if(process.connected)process.send?.(value,error=>{if(error)void shutdown('parent_channel_closed');});
  };
  let portableExporting=false;
  async function onMessage(message: unknown) {
    if(withinPayloadLimits(message)&&Value.Check(internalPortableExport,message)){
      if(portableExporting){reply({type:'error',...errorResponse('BACKUP_BUSY','Já existe uma cópia em preparação.',message.request_id)});return;}
      portableExporting=true;
      try{
        if(!localAuth||!('store'in sqlite)||!(sqlite.store instanceof SqliteStore)||!process.env.AUTH_API_ORIGIN)throw new ApplicationError('RECOVERY_NOT_CONFIGURED','Recuperação não configurada.','unavailable');
        const {context}=await localAuth.getContext();
        if(!context.permissions.includes('recovery.manage')||!context.permissions.includes('users.manage'))throw new ApplicationError('PERMISSION_DENIED','Permissão administrativa necessária.','forbidden');
        const store=sqlite.store,work=()=>exportPortableBackup({store,file:message.file,password:message.password,origin:process.env.AUTH_API_ORIGIN!,protector:windowsSecretProtector(`venprox-auth-v1:${config.identity!.store_id}:${config.identity!.device_id}`),receipts:join(dirname(config.databasePath),'receipt-jobs')});
        const data=await (coordinator?coordinator.exclusive(work):work());
        reply({type:'recovery.result',data,meta:{request_id:message.request_id}});
      }catch(error){reply({type:'error',...errorResponse(error instanceof ApplicationError?error.code:'BACKUP_EXPORT_FAILED',error instanceof ApplicationError?error.message:'Não foi possível salvar a cópia. Os dados atuais foram preservados.',message.request_id)});}finally{portableExporting=false;}return;
    }
    if(withinPayloadLimits(message)&&Value.Check(recoveryCommands,message)){
      try{if(!localAuth||!recovery)throw new ApplicationError('RECOVERY_NOT_CONFIGURED','Manutenção não configurada.','unavailable');const {context}=await localAuth.getContext();
        const data=message.type==='recovery.inspect'?await recovery.inspect(context):message.type==='recovery.prepareCopy'?await recovery.prepareCopy(context):message.type==='recovery.validateCopy'?await recovery.validateCopy(context,message.copy_id):await recovery.getReport(context,message.copy_id);
        const result={type:'recovery.result',data,meta:{request_id:message.request_id}};if(!Value.Check(RecoveryResponse,result))throw new Error('INVALID_RECOVERY_OUTPUT');reply(result);
      }catch(error){const response=error instanceof ApplicationError?errorResponse(error.code,error.message,message.request_id,[],error.retryable):errorResponse('RECOVERY_UNAVAILABLE','Cópia não liberada; preserve os arquivos e consulte suporte.',message.request_id);reply({type:'error',...response});}return;
    }
    if(withinPayloadLimits(message)&&Value.Check(readCommands,message)){
      try{if(!localAuth||!reads)throw new ApplicationError('QUERY_NOT_CONFIGURED','Consultas não configuradas.','unavailable');const {context}=await localAuth.getContext();
        const data=message.type==='query.cashRanking'?await ranking!.get(context):message.type==='query.cashSummary'?await reads.cashSummary(context,message.id):message.type==='query.sales'?await reads.sales(context,message.query):message.type==='query.sale'?await reads.sale(context,message.id):message.type==='query.reversals'?await reads.reversals(context,message.id):message.type==='query.closure'?await reads.closure(context,message.id):message.type==='query.reportEvents'?await reads.events(context,message.query):await reads.summary(context,message.query);
        const result={type:'query.result',data,meta:{request_id:message.request_id}};if(!Value.Check(QueryResponse,result))throw new Error('INVALID_QUERY_OUTPUT');reply(result);
      }catch(error){const response=error instanceof ApplicationError?errorResponse(error.code,error.message,message.request_id,[],error.retryable):errorResponse('QUERY_UNAVAILABLE','Consulta indisponível; os dados anteriores foram preservados.',message.request_id);reply({type:'error',...response});}return;
    }
    if(withinPayloadLimits(message)&&Value.Check(localSyncCommands,message)){
      try{
        if(!localAuth||!localSync)throw new ApplicationError('SYNC_NOT_CONFIGURED','Sincronização local não configurada.','unavailable');
        const {context}=await localAuth.getContext();
        let data:unknown;
        if(message.type==='sync.submitResolution'){
          if(!resolutions)throw new ApplicationError('SYNC_NOT_CONFIGURED','Sincronização local não configurada.','unavailable');
          const {type:_type,request_id:_request,intention_id,...command}=message;data=await resolutions.submit(context,intention_id,command);synchronization?.wake();
        }else data=message.type==='sync.getStatus'?await localSync.getStatus(context):message.type==='sync.requestRetry'?await localSync.requestRetry(context):await localSync.listConflicts(context);
        if(message.type==='sync.requestRetry'){if(synchronization)synchronization.wake();else if(coordinator)void coordinator.requestCycle().catch(()=>logger.warn({event:'manual_sync_unavailable'},'Envio manual não confirmado; pendências preservadas.'));}
        const result={type:'sync.result',data,meta:{request_id:message.request_id}};
        if(!Value.Check(LocalSyncResponse,result))throw new Error('INVALID_SYNC_IPC_OUTPUT');
        reply(result);
      }catch(error){
        const response=error instanceof ApplicationError?errorResponse(error.code,error.message,message.request_id,[],error.retryable)
          :error instanceof PersistenceError?errorResponse(error.code,'Não foi possível ler a fila local; preserve os dados e confira o diagnóstico.',message.request_id,[],error.retryable)
          :errorResponse('LOCAL_SYNC_UNAVAILABLE','Não foi possível ler a fila local; preserve os dados e confira o diagnóstico.',message.request_id);
        reply({type:'error',...response});
      }return;
    }
    if(withinPayloadLimits(message)&&Value.Check(businessIpcCommands,message)){
      try{
        if(!localAuth||!catalog||!stock)throw new ApplicationError('BUSINESS_NOT_CONFIGURED','Operação local não configurada.','unavailable');
        const {context}=await localAuth.getContext();
        const data=await executeBusiness(message,context,catalog,stock,cash,sales,reversal,closure,reminders,credit);
        if(wakeAfterWrite.has(message.type))synchronization?.wake();
        const result=businessEnvelope(data,message.request_id);
        if(!Value.Check(BusinessIpcResponse,result))throw new Error('INVALID_IPC_OUTPUT');
        reply(result);
      }catch(error){
        const response=error instanceof ApplicationError?errorResponse(error.code,error.message,message.request_id,[],error.retryable,error.conflict)
          :error instanceof PersistenceError?errorResponse(error.code,'Não foi possível gravar ou consultar os dados locais. Preserve a intenção e confira o resultado antes de tentar novamente.',message.request_id,[],error.retryable)
          :errorResponse('BUSINESS_UNAVAILABLE','Não foi possível concluir a operação local.',message.request_id);
        reply({type:'error',...response});
      }return;
    }
    if (withinPayloadLimits(message) && Value.Check(authIpcCommands,message)) {
      try {
        if (!localAuth) throw new ApplicationError('AUTH_NOT_CONFIGURED','Identidade local não configurada.','unavailable');
        let data: unknown;
        switch (message.type) {
          case 'auth.changeInitialPassword': data=await localAuth.changeInitialPassword(normalizeLoginKey(message.login),message.password,message.new_password);break;
          case 'device.enroll': data = await localAuth.enroll(message.invitation_token); break;
          case 'device.getStatus': data = await localAuth.deviceStatus(); break;
          case 'auth.loginOnline': data = await localAuth.loginOnline(normalizeLoginKey(message.login),message.password); break;
          case 'auth.loginOffline': data = await localAuth.loginOffline(normalizeLoginKey(message.login),message.password); break;
          case 'auth.getContext': data = await localAuth.getContext(); break;
          case 'auth.logout': data = await localAuth.logout(); break;
        }
        const result = { type: 'auth.result', data, meta: { request_id: message.request_id } };
        if (!Value.Check(AuthIpcResponse,result)) throw new Error('INVALID_IPC_OUTPUT');
        if(message.type==='device.enroll'||message.type==='auth.loginOnline')synchronization?.wake();
        reply(result);
      } catch (error) {
        const response = error instanceof ApplicationError ? errorResponse(error.code,error.message,message.request_id,[],error.retryable)
          : errorResponse('IDENTITY_UNAVAILABLE','Não foi possível concluir o comando de identidade.',message.request_id);
        reply({ type: 'error', ...response });
      }
      return;
    }
    if (!withinPayloadLimits(message) || !Value.Check(LocalCommandSchema, message)) {
      logger.warn({ event: 'invalid_ipc_command' }, 'Comando IPC inválido.');
      reply({ type: 'error', ...errorResponse('INVALID_COMMAND', 'Comando IPC inválido.', 'invalid-ipc') });
      return;
    }
    if (message.type === 'shutdown') {
      void shutdown('ipc');
      return;
    }
    const result: LocalDiagnostics = { type: 'diagnostics', meta: { request_id: message.request_id }, data: getDiagnostics() };
    reply(result);
  }
  if(interrupted||supervised&&!process.connected){await shutdown('interrupted_during_startup');return;}
  process.on('message', onMessage);
  logger.info({ event: 'ready', ...getDiagnostics() }, 'Serviço local iniciado sem dependência de rede.');
  reply({ type: 'ready', service: 'local-service' });
} catch (error) {
  await opened?.close();
  reportBootFailure('local-service', error);
  if (process.connected) {
    const code=error instanceof PersistenceError||error instanceof ApplicationError?error.code:error instanceof Error&&error.name==='ConfigurationError'?'INVALID_CONFIGURATION':'LOCAL_STARTUP_FAILED';
    await new Promise<void>(done=>process.send?.({type:'startup.failed',code},()=>{if(process.connected)process.disconnect();done();}));
  }
}finally{process.off('disconnect',disconnected);process.off('message',earlyMessage);}
}
void startLocalService();
