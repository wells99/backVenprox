import type { RecoverySummary } from './recovery.js';
import type { PairedDevice } from './local-auth.js';

export interface PortableBackupPayload {
  format:1;
  manifest:{copy_id:string;created_at:string;app_version:string;origin:string;summary:RecoverySummary;database_sha256:string};
  database:string;
  secrets:{device:Omit<PairedDevice,'session'>;proofs:{id:string;authorization:string}[]};
  receipts:{name:string;content:string}[];
}
export interface PortableBackupInfo {
  copy_id:string;created_at:string;summary:RecoverySummary;origin:string;app_version:string;
}
export const portableBackupInfo=(value:PortableBackupPayload):PortableBackupInfo=>({
  copy_id:value.manifest.copy_id,created_at:value.manifest.created_at,summary:value.manifest.summary,
  origin:value.manifest.origin,app_version:value.manifest.app_version,
});
