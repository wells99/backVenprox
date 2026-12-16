import { CreditService } from '../../../packages/application/src/credit-service.js';
import { BackupStatusService } from '../../../packages/application/src/backup-status.js';
import { mysqlMaintenance } from '../../../packages/infrastructure/mysql/src/maintenance.js';
import { createCompatibilityPolicy } from '../../../packages/domain/src/compatibility.js';
import { createGetCompatibility } from '../../../packages/application/src/get-compatibility.js';
import { ConfigurationError, loadApiConfig } from '../../../packages/infrastructure/runtime/src/config.js';
import { createLogger, reportBootFailure } from '../../../packages/infrastructure/runtime/src/logger.js';
import { assertSupportedRuntime, backendVersion, uuidGenerator } from '../../../packages/infrastructure/runtime/src/system.js';
import { installShutdown } from '../../../packages/infrastructure/runtime/src/shutdown.js';
import { buildApi } from './app.js';
import { webAssets } from '../../../packages/infrastructure/runtime/src/web-assets.js';
import { assertRestrictedSql } from '../../../packages/infrastructure/mysql/src/runtime-grants.js';
import { AuthService } from '../../../packages/application/src/auth-service.js';
import { MysqlStore } from '../../../packages/infrastructure/mysql/src/store.js';
import { authUnitOfWork } from '../../../packages/infrastructure/mysql/src/auth-repository.js';
import { bootstrapStore, loadStoreBootstrap } from '../../../packages/infrastructure/mysql/src/store-bootstrap.js';
import { loadAuthConfig } from '../../../packages/infrastructure/runtime/src/auth-config.js';
import { createAuthCrypto } from '../../../packages/infrastructure/security/src/crypto.js';
import { systemClock } from '../../../packages/infrastructure/runtime/src/system.js';
import { CatalogService } from '../../../packages/application/src/catalog-service.js';
import { StockService } from '../../../packages/application/src/stock-service.js';
import { CashService } from '../../../packages/application/src/cash-service.js';
import { mysqlBusinessUnitOfWork } from '../../../packages/infrastructure/mysql/src/business.js';
import { businessHash } from '../../../packages/infrastructure/persistence/src/business-repository.js';
import { SyncService } from '../../../packages/application/src/sync-service.js';
import { atomicSyncPublication, mysqlSyncUnitOfWork } from '../../../packages/infrastructure/mysql/src/sync.js';
import { syncEnvelopeHash, syncHashValue, validateSyncPayload } from '../../../packages/infrastructure/security/src/sync-validation.js';
import { DownloadService } from '../../../packages/application/src/download-service.js';
import { JobService } from '../../../packages/application/src/job-service.js';
import { mysqlJobUnitOfWork } from '../../../packages/infrastructure/mysql/src/jobs.js';
import { SyncResolutionService } from '../../../packages/application/src/sync-resolution-service.js';
import { ReadService } from '../../../packages/application/src/read-service.js';
import { mysqlReadUnitOfWork } from '../../../packages/infrastructure/mysql/src/reads.js';

try {
  assertSupportedRuntime();
  const config = loadApiConfig(process.env);
  const assets = config.webDistDir ? await webAssets(config.webDistDir) : undefined;
  const logger = createLogger('api', config.logLevel);
  let authStore: MysqlStore | undefined;
  let auth: Parameters<typeof buildApi>[0]['auth'];
  // Gate reversível de privilégio mínimo: false permite a conta SQL única
  // desta homologação; true valida os grants no boot. Nunca altera grants.
  if(process.env.AUTH_ENABLED!==undefined && !['true','false'].includes(process.env.AUTH_ENABLED))throw new ConfigurationError('AUTH_ENABLED');
  if(process.env.REQUIRE_RESTRICTED_SQL!==undefined && !['true','false'].includes(process.env.REQUIRE_RESTRICTED_SQL))throw new ConfigurationError('REQUIRE_RESTRICTED_SQL');
  if(process.env.MYSQL_AUTO_MIGRATE!==undefined && !['true','false'].includes(process.env.MYSQL_AUTO_MIGRATE))throw new ConfigurationError('MYSQL_AUTO_MIGRATE');
  if(process.env.REQUIRE_RESTRICTED_SQL==='true'&&process.env.MYSQL_AUTO_MIGRATE==='true')throw new ConfigurationError('MYSQL_AUTO_MIGRATE');
  if(process.env.REQUIRE_RESTRICTED_SQL==='true'&&process.env.AUTH_ENABLED!=='true')throw new ConfigurationError('AUTH_ENABLED');
  if (process.env.AUTH_ENABLED === 'true') {
    const settings = loadAuthConfig(process.env);
    const bootstrap = loadStoreBootstrap(process.env);
    if(process.env.REQUIRE_RESTRICTED_SQL==='true')await assertRestrictedSql(settings.mysql);
    const remoteWritesEnabled=true;
    authStore = await MysqlStore.connect(settings.mysql, { store_id: settings.storeId });
    try {
      if(bootstrap)await bootstrapStore(authStore,settings.mysql,bootstrap,createAuthCrypto(settings.privateKey,settings.fingerprintKey));
      const autoMigrate=process.env.MYSQL_AUTO_MIGRATE!=='false'&&process.env.REQUIRE_RESTRICTED_SQL!=='true';
      logger.info({event:'database_prepare',automatic_migration:autoMigrate},'Conferindo o banco MySQL da loja.');
      const database=await authStore.prepareExisting(autoMigrate);
      logger.info({event:'database_ready',schema_version:database.schema_version},'Banco MySQL pronto.');
      await authUnitOfWork(authStore).run(async () => {});
    }
    catch (error) { await authStore.close(); throw error; }
    auth = { service: new AuthService({ unitOfWork: authUnitOfWork(authStore), storeId: settings.storeId,
      crypto: createAuthCrypto(settings.privateKey, settings.fingerprintKey), clock: systemClock, ids: uuidGenerator }),
      origin: settings.origin, secureCookies: settings.secureCookies };
    auth.backups=new BackupStatusService(settings.storeId,mysqlMaintenance(authStore).lastBackup,()=>systemClock.now().toISOString());
    const business={unitOfWork:mysqlBusinessUnitOfWork(authStore),storeId:settings.storeId,deviceId:uuidGenerator.generate(),local:false,
      clock:systemClock,ids:uuidGenerator,hash:businessHash,remoteWritesEnabled};
    auth.business={credit:new CreditService(business),catalog:new CatalogService(business),stock:new StockService(business),cash:new CashService(business)};
    const syncCrypto=createAuthCrypto(settings.privateKey,settings.fingerprintKey);
    auth.reads=new ReadService({unitOfWork:mysqlReadUnitOfWork(authStore),storeId:settings.storeId,local:false,clock:systemClock,timeZone:process.env.BUSINESS_TIME_ZONE??'America/Sao_Paulo',digest:syncCrypto.digest});
    const syncService=new SyncService({unitOfWork:mysqlSyncUnitOfWork(authStore),storeId:settings.storeId,clock:systemClock,ids:uuidGenerator,digest:syncCrypto.digest,hashEnvelope:syncEnvelopeHash,hashValue:syncHashValue,validatePayload:validateSyncPayload,verifyOriginSignature:(signature)=>syncCrypto.verifyGrant(signature,syncCrypto.publicKey()),publication:atomicSyncPublication,writesEnabled:true});
    auth.sync=syncService;
    auth.resolutions=new SyncResolutionService({...syncService.deps,unitOfWork:mysqlSyncUnitOfWork(authStore)});
    auth.download=new DownloadService({unitOfWork:mysqlSyncUnitOfWork(authStore),storeId:settings.storeId,clock:systemClock,ids:uuidGenerator,digest:syncCrypto.digest,hash:syncHashValue,bytes:(value)=>Buffer.byteLength(JSON.stringify(value))});
    auth.jobs=new JobService({unitOfWork:mysqlJobUnitOfWork(authStore),storeId:settings.storeId,clock:systemClock,ids:uuidGenerator,hash:businessHash});
  }
  const app = buildApi({
    trustProxy: config.trustProxy,
    ...(assets ? { webAssets: assets } : {}),
    ...(auth ? { auth } : {}),
    environment: config.nodeEnv,
    logger,
    ids: uuidGenerator,
    getCompatibility: createGetCompatibility(createCompatibilityPolicy('0.1.0', [1]), backendVersion),
  });
  try {
    const address = await app.listen({ host: config.host, port: config.port });
    installShutdown({ logger, timeoutMs: config.shutdownTimeoutMs, close: async () => { await app.close(); await authStore?.close(); } });
    logger.info({ event: 'ready', address }, 'API iniciada.');
    if (process.send) process.send({ type: 'ready', service: 'api', address });
  } catch (error) {
    await app.close();
    await authStore?.close();
    throw error;
  }
} catch (error) {
  reportBootFailure('api', error);
  if (process.connected) process.disconnect();
}
