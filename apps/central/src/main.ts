import { CreditService } from '../../../packages/application/src/credit-service.js';
import { BackupStatusService } from '../../../packages/application/src/backup-status.js';
import { mysqlMaintenance } from '../../../packages/infrastructure/mysql/src/maintenance.js';
import { createCompatibilityPolicy } from '../../../packages/domain/src/compatibility.js';
import { createGetCompatibility } from '../../../packages/application/src/get-compatibility.js';
import { createLogger } from '../../../packages/infrastructure/runtime/src/logger.js';
import { backendVersion, uuidGenerator } from '../../../packages/infrastructure/runtime/src/system.js';
import { buildApi } from '../../api/src/app.js';
import { AuthService } from '../../../packages/application/src/auth-service.js';
import { MysqlStore } from '../../../packages/infrastructure/mysql/src/store.js';
import { authUnitOfWork } from '../../../packages/infrastructure/mysql/src/auth-repository.js';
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
import type { CentralStoreSettings } from '../../../packages/infrastructure/mysql/src/central-store.js';

export function createCentralStoreApi(store: MysqlStore, settings: CentralStoreSettings, environment = 'production') {
  const logger = createLogger('api', 'warn'), remoteWritesEnabled = true;
    const auth: NonNullable<Parameters<typeof buildApi>[0]['auth']> = { service: new AuthService({ unitOfWork: authUnitOfWork(store), storeId: settings.storeId,
      crypto: createAuthCrypto(settings.privateKey, settings.fingerprintKey), clock: systemClock, ids: uuidGenerator }),
      origin: settings.origin, secureCookies: settings.origin.startsWith('https:') };
    auth.backups=new BackupStatusService(settings.storeId,mysqlMaintenance(store).lastBackup,()=>systemClock.now().toISOString());
    const business={unitOfWork:mysqlBusinessUnitOfWork(store),storeId:settings.storeId,deviceId:uuidGenerator.generate(),local:false,
      clock:systemClock,ids:uuidGenerator,hash:businessHash,remoteWritesEnabled};
    auth.business={credit:new CreditService(business),catalog:new CatalogService(business),stock:new StockService(business),cash:new CashService(business)};
    const syncCrypto=createAuthCrypto(settings.privateKey,settings.fingerprintKey);
    auth.reads=new ReadService({unitOfWork:mysqlReadUnitOfWork(store),storeId:settings.storeId,local:false,clock:systemClock,timeZone:process.env.BUSINESS_TIME_ZONE??'America/Sao_Paulo',digest:syncCrypto.digest});
    const syncService=new SyncService({unitOfWork:mysqlSyncUnitOfWork(store),storeId:settings.storeId,clock:systemClock,ids:uuidGenerator,digest:syncCrypto.digest,hashEnvelope:syncEnvelopeHash,hashValue:syncHashValue,validatePayload:validateSyncPayload,verifyOriginSignature:(signature)=>syncCrypto.verifyGrant(signature,syncCrypto.publicKey()),publication:atomicSyncPublication,writesEnabled:true});
    auth.sync=syncService;
    auth.resolutions=new SyncResolutionService({...syncService.deps,unitOfWork:mysqlSyncUnitOfWork(store)});
    auth.download=new DownloadService({unitOfWork:mysqlSyncUnitOfWork(store),storeId:settings.storeId,clock:systemClock,ids:uuidGenerator,digest:syncCrypto.digest,hash:syncHashValue,bytes:(value)=>Buffer.byteLength(JSON.stringify(value))});
    auth.jobs=new JobService({unitOfWork:mysqlJobUnitOfWork(store),storeId:settings.storeId,clock:systemClock,ids:uuidGenerator,hash:businessHash});
  const app = buildApi({ auth, logger, ids: uuidGenerator, environment,
    getCompatibility: createGetCompatibility(createCompatibilityPolicy('0.1.0', [1]), backendVersion) });
  return { app, auth };
}
