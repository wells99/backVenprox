import type { AuthorizedContext } from '../../domain/src/authorization.js';
import type { Clock } from './ports.js';
import type { AuthCrypto } from './auth-ports.js';
import { ApplicationError } from './application-error.js';
import { defaultTerminalSessionHours } from '../../domain/src/terminal-session.js';

export interface PairedDevice { device_id: string; store_id: string; code: string; device_credential: string; grant_public_key: string; offline_enabled?: boolean; session?: { cookies: string; csrf: string } }
export interface LocalGrant { user_id: string; login_key: string; password_hash: string; authorization: string }
export interface LocalIdentityCache {
  device(): Promise<PairedDevice | undefined>; saveDevice(value: PairedDevice): Promise<void>;
  grant(login: string): Promise<LocalGrant | undefined>; saveGrant(value: LocalGrant, at: string): Promise<void>;
  removeGrant(login: string, userId?: string): Promise<void>;
  reserveAttempt(login: string, at: string): Promise<void>; seen(login: string, at: string): Promise<void>;
  lastSeen(login: string): Promise<string | undefined>;
  proof?(authorizationId:string):Promise<string|undefined>;
}
export interface RemoteIdentityGateway {
  changeInitialPassword?(login:string,password:string,newPassword:string):Promise<{ok:true}>;
  enroll(token: string, deviceId: string): Promise<PairedDevice>;
  login(login: string, password: string, device: PairedDevice | undefined, deviceId: string, sessionHours?:number): Promise<{ context: AuthorizedContext; device: PairedDevice; authorization?: string; offlineRenewalUnavailable?: boolean }>;
  logout(device: PairedDevice): Promise<void>;
}
export class LocalAuthService {
  private current: { context: AuthorizedContext; login: string; sessionExpiresAt: string } | undefined;
  private readonly dummyHash: Promise<string>;
  constructor(private readonly options: { storeId: string; deviceId: string; cache: LocalIdentityCache; gateway: RemoteIdentityGateway;
    crypto: Pick<AuthCrypto,'hashPassword'|'verifyPassword'|'verifyGrant'>; clock: Clock; sessionHours?:()=>Promise<number> }) { this.dummyHash = options.crypto.hashPassword('offline-dummy-not-an-account'); }
  private now() { return this.options.clock.now().toISOString(); }
  async changeInitialPassword(login:string,password:string,newPassword:string) {
    if(!this.options.gateway.changeInitialPassword)throw new ApplicationError('IDENTITY_SERVER_UNAVAILABLE','Atualize o servidor para trocar a senha inicial.','unavailable');
    return this.options.gateway.changeInitialPassword(login,password,newPassword);
  }
  private async sessionHours() {
    const hours = await this.options.sessionHours?.() ?? defaultTerminalSessionHours;
    if (!Number.isInteger(hours) || hours < 1 || hours > 24) throw new ApplicationError('INVALID_SESSION_DURATION','Escolha de 1 a 24 horas.','content');
    return hours;
  }
  private scope(device: PairedDevice) {
    if (device.store_id !== this.options.storeId || device.device_id !== this.options.deviceId) throw new ApplicationError('DEVICE_SCOPE_MISMATCH', 'Terminal pertence a outra instalação.', 'forbidden');
  }
  private async paired() {
    const device = await this.options.cache.device();
    if (!device) throw new ApplicationError('DEVICE_NOT_PAIRED', 'Terminal ainda não pareado.', 'unauthenticated');
    this.scope(device); return device;
  }
  async enroll(invitation: string) {
    if (await this.options.cache.device()) throw new ApplicationError('DEVICE_ALREADY_PAIRED', 'Terminal já pareado.', 'conflict');
    const device = await this.options.gateway.enroll(invitation, this.options.deviceId); this.scope(device);
    await this.options.cache.saveDevice(device);
    return this.deviceStatus();
  }
  async deviceStatus() {
    const device = await this.options.cache.device();
    if (device) this.scope(device);
    let offlineExpiresAt: string | undefined;
    if (device?.offline_enabled && this.current) {
      const grant = await this.options.cache.grant(this.current.login);
      if (grant) {
        const context = this.options.crypto.verifyGrant(grant.authorization, device.grant_public_key);
        if (context.user_id === this.current.context.user_id && context.store_id === this.options.storeId && context.device_id === this.options.deviceId && context.expires_at > this.now()) offlineExpiresAt = context.expires_at;
      }
    }
    return { paired: Boolean(device), device_id: this.options.deviceId, store_id: this.options.storeId,
      ...(device ? { code: device.code } : {}), offline_enabled: device?.offline_enabled ?? false,
      ...(offlineExpiresAt ? { offline_expires_at: offlineExpiresAt } : {}) };
  }
  async loginOnline(login: string, password: string) {
    this.current = undefined;
    const device = await this.options.cache.device();
    if(device)this.scope(device);
    const sessionHours = await this.sessionHours();
    let result: Awaited<ReturnType<RemoteIdentityGateway['login']>>;
    try { result = await this.options.gateway.login(login, password, device, this.options.deviceId,sessionHours); }
    catch (error) {
      if (error instanceof ApplicationError && ['INVALID_CREDENTIALS','PERMISSION_DENIED'].includes(error.code)) await this.options.cache.removeGrant(login);
      throw error;
    }
    this.scope(result.device);
    if (result.context.store_id !== this.options.storeId) throw new ApplicationError('AUTH_SCOPE_MISMATCH', 'Escopo inválido.', 'forbidden');
    if (!result.authorization && result.offlineRenewalUnavailable && device?.offline_enabled) {
      const previous=await this.options.cache.grant(login);
      if(previous){
        let authorized:AuthorizedContext|undefined;
        try{authorized=this.options.crypto.verifyGrant(previous.authorization,result.device.grant_public_key);}catch{ /* Invalid evidence cannot be retained. */ }
        if(authorized&&authorized.store_id===this.options.storeId&&authorized.device_id===this.options.deviceId&&authorized.user_id===result.context.user_id&&authorized.permissions_version===result.context.permissions_version&&authorized.authorized_at<=this.now()&&authorized.expires_at>this.now()&&JSON.stringify([...authorized.permissions].sort())===JSON.stringify([...result.context.permissions].sort())&&await this.options.crypto.verifyPassword(previous.password_hash,password)){
          await this.options.cache.saveDevice({...result.device,offline_enabled:true});
          await this.options.cache.seen(login,this.now());
          this.current={context:{...result.context,device_id:this.options.deviceId},login,sessionExpiresAt:result.context.expires_at};
          return {context:this.current.context,session_expires_at:this.current.sessionExpiresAt};
        }
      }
    }
    await this.options.cache.saveDevice({ ...result.device, offline_enabled: false });
    await this.options.cache.removeGrant(login, result.context.user_id);
    if (result.authorization) {
      const context = this.options.crypto.verifyGrant(result.authorization, result.device.grant_public_key);
      if (context.user_id !== result.context.user_id || context.store_id !== this.options.storeId || context.device_id !== this.options.deviceId || context.expires_at <= this.now() || context.permissions_version !== result.context.permissions_version || JSON.stringify([...context.permissions].sort()) !== JSON.stringify([...result.context.permissions].sort())) throw new ApplicationError('OFFLINE_AUTHORIZATION_INVALID', 'Autorização inválida.', 'forbidden');
      await this.options.cache.saveGrant({ user_id: context.user_id, login_key: login, password_hash: await this.options.crypto.hashPassword(password), authorization: result.authorization }, this.now());
    }
    await this.options.cache.saveDevice(result.device);
    this.current = { context: { ...result.context, device_id: this.options.deviceId }, login, sessionExpiresAt: result.context.expires_at };
    return { context: this.current.context, session_expires_at: this.current.sessionExpiresAt };
  }
  async loginOffline(login: string, password: string) {
    this.current = undefined;
    const device = await this.paired();
    if (!device.offline_enabled) throw new ApplicationError('OFFLINE_DISABLED','Acesso offline ainda não habilitado para esta loja.','conflict');
    await this.options.cache.reserveAttempt(login, this.now());
    const grant = await this.options.cache.grant(login);
    const verified = await this.options.crypto.verifyPassword(grant?.password_hash ?? await this.dummyHash, password);
    if (!grant || !verified) throw new ApplicationError('INVALID_OFFLINE_CREDENTIALS', 'Acesso offline não autorizado para este usuário.', 'unauthenticated');
    const context = this.options.crypto.verifyGrant(grant.authorization, device.grant_public_key);
    const seen = await this.options.cache.lastSeen(login);
    if (seen && this.now() < seen || context.authorized_at > this.now()) throw new ApplicationError('CLOCK_ROLLBACK_DETECTED', 'Confira o relógio do terminal antes de continuar.', 'forbidden');
    if (context.store_id !== this.options.storeId || context.device_id !== this.options.deviceId || context.user_id !== grant.user_id || context.expires_at <= this.now()) throw new ApplicationError('OFFLINE_AUTHORIZATION_EXPIRED', 'É necessário renovar a autorização online.', 'unauthenticated');
    const sessionHours = await this.sessionHours();
    const sessionExpiresAt = new Date(Math.min(Date.parse(context.expires_at), this.options.clock.now().getTime() + sessionHours * 3600000)).toISOString();
    await this.options.cache.seen(login, this.now());
    // Keep the signed grant intact for historical synchronization; the local session has its own shorter deadline.
    this.current = { context, login, sessionExpiresAt }; return { context, session_expires_at: sessionExpiresAt };
  }
  async getContext() {
    if (this.current?.context.authorization_origin === 'offline' && this.current.context.expires_at <= this.now()) throw new ApplicationError('OFFLINE_AUTHORIZATION_EXPIRED','É necessário renovar a autorização online.','unauthenticated');
    if (!this.current || this.current.sessionExpiresAt <= this.now() || this.current.context.expires_at <= this.now()) throw new ApplicationError('AUTHENTICATION_REQUIRED', 'Autenticação necessária.', 'unauthenticated');
    const seen = await this.options.cache.lastSeen(this.current.login);
    if (seen && this.now() < seen) throw new ApplicationError('CLOCK_ROLLBACK_DETECTED', 'Confira o relógio do terminal.', 'forbidden');
    if (this.current.context.authorization_origin === 'offline') await this.options.cache.seen(this.current.login, this.now());
    return { context: this.current.context, session_expires_at: this.current.sessionExpiresAt };
  }
  async logout() {
    this.current = undefined;
    const device = await this.options.cache.device();
    if (device?.session) {
      const { session: _session, ...paired } = device;
      await this.options.cache.saveDevice(paired);
      void this.options.gateway.logout(device).catch(()=>{ /* A saída local já foi concluída; a sessão remota conserva seu prazo absoluto. */ });
    }
    return { ok: true as const };
  }
}
