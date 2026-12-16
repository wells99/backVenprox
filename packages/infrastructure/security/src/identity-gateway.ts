import { Value } from 'typebox/value';
import { defaultTerminalSessionHours } from '../../../domain/src/terminal-session.js';
import { AuthResponse, EnrollmentResponse, OfflineGrantResponse } from '../../../contracts/src/auth.js';
import type { PairedDevice, RemoteIdentityGateway } from '../../../application/src/local-auth.js';
import { ApplicationError } from '../../../application/src/application-error.js';
import type { AuthorizedContext } from '../../../domain/src/authorization.js';

export function identityGateway(origin: string, storeId?: string): RemoteIdentityGateway {
  const url = new URL(origin);
  if (url.origin !== origin || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname)))) throw new Error('INVALID_IDENTITY_ORIGIN');
  async function request(path: string, body: object, headers: Record<string,string> = {}, timeoutMs = 30000) {
    let response: Response;
    try {
      response = await fetch(`${origin}${path}`, { method: 'POST', headers: { 'content-type':'application/json', origin, ...(storeId?{'x-venprox-store-id':storeId}:{}), ...headers },
        body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new ApplicationError('IDENTITY_SERVER_UNAVAILABLE','Não foi possível acessar o servidor de identidade.','unavailable',true);
    }
    if ([502,503,504].includes(response.status)) throw new ApplicationError('IDENTITY_SERVER_UNAVAILABLE','Servidor de identidade temporariamente indisponível.','unavailable',true);
    try {
      const text = await response.text();
      if (text.length > 65536) throw new Error();
      const data: unknown = JSON.parse(text);
      if (!response.ok) {
        const code = data && typeof data === 'object' && 'error' in data && data.error && typeof data.error === 'object' && 'code' in data.error ? String(data.error.code) : 'REMOTE_AUTH_FAILED';
        if (code === 'OFFLINE_DISABLED') throw new ApplicationError(code,'Acesso offline desativado.','conflict');
        if (['PASSWORD_CHANGE_REQUIRED','STORE_ACTIVATION_REQUIRED','INITIAL_PASSWORD_ALREADY_CHANGED'].includes(code)) throw new ApplicationError(code,code==='PASSWORD_CHANGE_REQUIRED'?'Troque a senha inicial para continuar.':code==='STORE_ACTIVATION_REQUIRED'?'Ative a loja na página web com o código recebido.':'A senha inicial já foi trocada. Entre com a senha atual.','forbidden');
        if (code === 'DEVICE_INVITATION_REQUIRED') throw new ApplicationError(code,'Esta loja já possui terminais. Solicite um convite ao administrador e pareie este computador.','forbidden');
        if (code === 'DEVICE_RECOVERY_REQUIRED') throw new ApplicationError(code,'Este terminal já foi registrado. Consulte o administrador antes de recuperar o pareamento.','conflict');
        if (code === 'PERMISSION_DENIED') throw new ApplicationError(code,'Somente um administrador pode preparar o primeiro terminal.','forbidden');
        throw new ApplicationError(response.status === 401 ? 'INVALID_CREDENTIALS' : 'REMOTE_AUTH_FAILED','Não foi possível autorizar o acesso online.',response.status === 401 ? 'unauthenticated' : response.status === 429 ? 'rate_limited' : 'forbidden');
      }
      return { data, response };
    } catch (error) {
      if (error instanceof ApplicationError) throw error;
      throw new ApplicationError('REMOTE_CONTRACT_INVALID','Resposta de autenticação inválida.','unavailable');
    }
  }
  return {
    changeInitialPassword: async(login,password,newPassword)=>{await request('/api/v1/auth/initial-password',{login,password,new_password:newPassword});return {ok:true};},
    enroll: async (token, deviceId) => {
      const result = await request('/api/v1/devices/enroll',{ invitation_token: token, device_id: deviceId });
      if (!Value.Check(EnrollmentResponse,result.data)) throw new ApplicationError('REMOTE_CONTRACT_INVALID','Resposta de pareamento inválida.','unavailable');
      return { ...result.data.data, offline_enabled: false };
    },
    login: async (login, password, device, deviceId,sessionHours=defaultTerminalSessionHours) => {
      const result = await request('/api/v1/auth/login',{login,password,session_hours:sessionHours,...(device?{}:{device_id:deviceId})});
      if (!Value.Check(AuthResponse,result.data)) throw new ApplicationError('REMOTE_CONTRACT_INVALID','Resposta de autenticação inválida.','unavailable');
      const cookies = result.response.headers.getSetCookie().map((cookie) => cookie.split(';')[0]!).join('; ');
      if (!cookies.includes('venprox_access=') || !cookies.includes('venprox_refresh=')) throw new ApplicationError('REMOTE_CONTRACT_INVALID','Sessão inválida.','unavailable');
      const enrolled=result.data.data.device;
      const base=device??(enrolled?{...enrolled,offline_enabled:false}:undefined);
      if(!base)throw new ApplicationError('REMOTE_CONTRACT_INVALID','O servidor não pareou o primeiro terminal.','unavailable');
      const paired: PairedDevice = { ...base, session: { cookies, csrf: result.data.data.csrf_token }, offline_enabled: false };
      let authorization: string | undefined;
      let offlineRenewalUnavailable=false;
      try {
        const grant = await request('/api/v1/auth/offline-grant',{}, {cookie:cookies,'x-csrf-token':paired.session!.csrf,'x-device-credential':paired.device_credential},30000);
        if (!Value.Check(OfflineGrantResponse,grant.data)) throw new ApplicationError('REMOTE_CONTRACT_INVALID','Autorização offline inválida.','unavailable');
        authorization = grant.data.data.authorization;
        paired.offline_enabled = true;
      } catch (error) {
        if (!(error instanceof ApplicationError) || !['OFFLINE_DISABLED','IDENTITY_SERVER_UNAVAILABLE'].includes(error.code)) throw error;
        offlineRenewalUnavailable=error.code==='IDENTITY_SERVER_UNAVAILABLE';
        // The authenticated online session remains usable; no stale verifier is renewed.
      }
      return { context: result.data.data.context as AuthorizedContext, device: paired, ...(authorization ? { authorization } : {}),...(offlineRenewalUnavailable?{offlineRenewalUnavailable:true}:{}) };
    },
    logout: async (device) => { if (device.session) await request('/api/v1/auth/logout',{}, {cookie:device.session.cookies,'x-csrf-token':device.session.csrf}); },
  };
}
