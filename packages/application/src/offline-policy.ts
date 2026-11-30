import type { AuthDependencies } from './auth-ports.js';
import { ApplicationError } from './application-error.js';

// Maintenance-only policy change; the public API and renderer cannot call it.
export async function changeOfflinePolicy(deps: Pick<AuthDependencies,'storeId'|'unitOfWork'|'clock'|'ids'>, seconds: number, expectedSeconds: number) {
  if (![0,604800].includes(seconds) || ![0,604800].includes(expectedSeconds)) throw new ApplicationError('INVALID_OFFLINE_POLICY','Prazo offline inválido.','content');
  return deps.unitOfWork.run(async tx => {
    const installation = await tx.auth.installation();
    if (installation.store_id !== deps.storeId || !installation.activated_at) throw new ApplicationError('OFFLINE_POLICY_SCOPE_INVALID','Instalação ativa não encontrada.','forbidden');
    if (installation.offline_ttl_seconds === seconds) return { changed: false, previous_seconds: seconds, offline_ttl_seconds: seconds };
    if (installation.offline_ttl_seconds !== expectedSeconds) throw new ApplicationError('OFFLINE_POLICY_CONFLICT','A política mudou; confira a configuração antes de tentar novamente.','conflict');
    await tx.auth.saveInstallation({ ...installation, offline_ttl_seconds: seconds });
    await tx.audit.append({ store_id: deps.storeId, device_id: deps.storeId, operation_id: deps.ids.generate(), occurred_at: deps.clock.now().toISOString(), action: `auth.offline_policy.changed.${expectedSeconds}_to_${seconds}`, authorization_origin: 'technical' });
    return { changed: true, previous_seconds: expectedSeconds, offline_ttl_seconds: seconds };
  });
}
