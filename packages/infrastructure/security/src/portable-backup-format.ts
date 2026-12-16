import {createCipheriv,createDecipheriv,randomBytes,scrypt,createHash} from 'node:crypto';
import {open,rename,unlink,stat,readFile} from 'node:fs/promises';
import {gzipSync,gunzipSync} from 'node:zlib';
import {ApplicationError} from '../../../application/src/application-error.js';
import type {PortableBackupPayload} from '../../../application/src/portable-recovery.js';

const magic=Buffer.from('VPXBK001');
const derive=(password:string,salt:Buffer)=>new Promise<Buffer>((resolve,reject)=>scrypt(password,salt,32,{N:32768,r:8,p:1,maxmem:64*1024*1024},(error,key)=>error?reject(error):resolve(key)));
export const portableBackupLimits={file:512*1024*1024,plain:384*1024*1024,database:256*1024*1024} as const;
export function portableFailure(code:string,message='Não foi possível validar a cópia. Confira o arquivo e a senha.'):never {
  throw new ApplicationError(code,message,'content');
}
export function validateBackupPassword(password:string){
  if(typeof password!=='string'||password.length<12||password.length>128)portableFailure('BACKUP_PASSWORD_INVALID','Use uma senha de recuperação com 12 a 128 caracteres.');
}
export function validatePortablePayload(value:unknown):asserts value is PortableBackupPayload {
  const v=value as PortableBackupPayload;
  const uuid=(s:unknown)=>typeof s==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(s);
  if(!v||v.format!==1||!v.manifest||!uuid(v.manifest.copy_id)||!Number.isFinite(Date.parse(v.manifest.created_at))||typeof v.manifest.app_version!=='string'||!v.manifest.summary||!uuid(v.manifest.summary.store_id)||!uuid(v.manifest.summary.device_id)||!/^\d+$/.test(v.manifest.summary.local_seq)||!v.manifest.summary.sequence_valid)portableFailure('BACKUP_MANIFEST_INVALID');
  let origin:URL;try{origin=new URL(v.manifest.origin);}catch{portableFailure('BACKUP_ORIGIN_INVALID');}
  if(origin.origin!==v.manifest.origin||origin.protocol!=='https:'&&!(origin.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(origin.hostname)))portableFailure('BACKUP_ORIGIN_INVALID');
  if(typeof v.database!=='string'||v.database.length>Math.ceil(portableBackupLimits.database/3)*4||!v.database.length||!/^[A-Za-z0-9+/]+={0,2}$/.test(v.database))portableFailure('BACKUP_DATABASE_INVALID');
  const database=Buffer.from(v.database,'base64');
  if(database.length>portableBackupLimits.database||database.toString('base64')!==v.database||database.subarray(0,16).toString()!=='SQLite format 3\0'||createHash('sha256').update(database).digest('hex')!==v.manifest.database_sha256)portableFailure('BACKUP_CHECKSUM_MISMATCH');
  if(!v.secrets?.device||v.secrets.device.store_id!==v.manifest.summary.store_id||v.secrets.device.device_id!==v.manifest.summary.device_id||typeof v.secrets.device.device_credential!=='string'||v.secrets.device.device_credential.length<32||typeof v.secrets.device.grant_public_key!=='string'||!Array.isArray(v.secrets.proofs)||v.secrets.proofs.length>100000||v.secrets.proofs.some(p=>!uuid(p.id)||typeof p.authorization!=='string'||p.authorization.length>16384))portableFailure('BACKUP_PROOFS_INVALID');
  if(!Array.isArray(v.receipts)||v.receipts.length>100000||v.receipts.some(r=>!r||typeof r.name!=='string'||!/^[a-f0-9-]{36}\.json$/.test(r.name)||typeof r.content!=='string'||r.content.length>65536))portableFailure('BACKUP_RECEIPTS_INVALID');
}

async function decode(bytes:Buffer,password:string):Promise<PortableBackupPayload>{
  validateBackupPassword(password);
  if(bytes.length<48||bytes.length>portableBackupLimits.file||!bytes.subarray(0,8).equals(magic))portableFailure('BACKUP_FORMAT_UNSUPPORTED');
  const length=bytes.readUInt32BE(8);
  if(length<32||length>2048||12+length+16>=bytes.length)portableFailure('BACKUP_TRUNCATED');
  let header:{format:number;algorithm:string;kdf:string;salt:string;iv:string};
  try{header=JSON.parse(bytes.subarray(12,12+length).toString()) as typeof header;}catch{portableFailure('BACKUP_HEADER_INVALID');}
  if(header.format!==1||header.algorithm!=='aes-256-gcm'||header.kdf!=='scrypt-N32768-r8-p1'||typeof header.salt!=='string'||typeof header.iv!=='string'||!/^[A-Za-z0-9+/]{22}==$/.test(header.salt)||!/^[A-Za-z0-9+/]{16}$/.test(header.iv))portableFailure('BACKUP_HEADER_INVALID');
  const key=await derive(password,Buffer.from(header.salt,'base64'));
  let compressed:Buffer|undefined,plain:Buffer|undefined;
  try{
    const cipher=createDecipheriv('aes-256-gcm',key,Buffer.from(header.iv,'base64'));
    cipher.setAAD(bytes.subarray(0,12+length));cipher.setAuthTag(bytes.subarray(-16));
    try{compressed=Buffer.concat([cipher.update(bytes.subarray(12+length,-16)),cipher.final()]);}catch{portableFailure('BACKUP_AUTHENTICATION_FAILED');}
    try{plain=gunzipSync(compressed,{maxOutputLength:portableBackupLimits.plain});}catch{portableFailure('BACKUP_CONTENT_INVALID');}
    let value:unknown;try{value=JSON.parse(plain.toString());}catch{portableFailure('BACKUP_CONTENT_INVALID');}
    validatePortablePayload(value);return value;
  }finally{key.fill(0);compressed?.fill(0);plain?.fill(0);}
}
export async function readPortableBackup(file:string,password:string){
  const details=await stat(file);if(!details.isFile()||details.size>portableBackupLimits.file)portableFailure('BACKUP_FILE_LIMIT');
  return decode(await readFile(file),password);
}
export async function writePortableBackup(file:string,password:string,payload:PortableBackupPayload){
  validateBackupPassword(password);validatePortablePayload(payload);
  if(!file.toLowerCase().endsWith('.venproxbackup'))portableFailure('BACKUP_EXTENSION_INVALID');
  const plain=Buffer.from(JSON.stringify(payload));if(plain.length>portableBackupLimits.plain)portableFailure('BACKUP_FILE_LIMIT');
  const salt=randomBytes(16),iv=randomBytes(12),header=Buffer.from(JSON.stringify({format:1,algorithm:'aes-256-gcm',kdf:'scrypt-N32768-r8-p1',salt:salt.toString('base64'),iv:iv.toString('base64')}));
  const prefix=Buffer.alloc(12);magic.copy(prefix);prefix.writeUInt32BE(header.length,8);
  const aad=Buffer.concat([prefix,header]),key=await derive(password,salt);
  const temporary=file+'.'+randomBytes(12).toString('hex')+'.partial';
  let compressed:Buffer|undefined;
  try{
    compressed=gzipSync(plain);const cipher=createCipheriv('aes-256-gcm',key,iv);cipher.setAAD(aad);
    const bytes=Buffer.concat([aad,cipher.update(compressed),cipher.final(),cipher.getAuthTag()]);
    if(bytes.length>portableBackupLimits.file)portableFailure('BACKUP_FILE_LIMIT');
    const handle=await open(temporary,'wx',0o600);try{await handle.writeFile(bytes);await handle.sync();}finally{await handle.close();}
    // Authentication and content are checked before the selected file is published.
    await readPortableBackup(temporary,password);
    await rename(temporary,file);
  }finally{key.fill(0);plain.fill(0);compressed?.fill(0);await unlink(temporary).catch(()=>{});}
}
