import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadApiConfig, ConfigurationError } from '../packages/infrastructure/runtime/src/config.js';
import { loadAuthConfig } from '../packages/infrastructure/runtime/src/auth-config.js';
import { webAssets } from '../packages/infrastructure/runtime/src/web-assets.js';
import { buildApi } from '../apps/api/src/app.js';
import { createLogger } from '../packages/infrastructure/runtime/src/logger.js';
import { randomUUID } from 'node:crypto';

test('Render: porta/host, prioridade local e proxies explícitos', () => {
  assert.deepEqual([loadApiConfig({ RENDER: 'true', PORT: '10000' }).host, loadApiConfig({ PORT: '10000' }).port], ['0.0.0.0', 10000]);
  assert.equal(loadApiConfig({ API_PORT: '3334', PORT: '10000' }).port, 3334);
  assert.equal(loadApiConfig({ RENDER: 'true' }).trustProxy, false);
  assert.deepEqual(loadApiConfig({ API_TRUST_PROXY: '127.0.0.1,10.0.0.0/8' }).trustProxy, ['127.0.0.1','10.0.0.0/8']);
  for (const value of ['true', '1', '10.0.0.1/33', '::1/129']) assert.throws(() => loadApiConfig({ API_TRUST_PROXY: value }), ConfigurationError);
});

test('PEM por ambiente e TLS verificado sem imprimir credenciais', () => {
  const env = { NODE_ENV:'production', AUTH_ORIGIN:'https://example.com', STORE_ID:randomUUID(), MYSQL_HOST:'example.com', MYSQL_DATABASE:'dev', MYSQL_USER:'runtime', MYSQL_PASSWORD:'test-only', AUTH_SIGNING_KEY_PEM:'line1\\nline2', AUTH_FINGERPRINT_KEY:'test-only' };
  assert.equal(loadAuthConfig(env).privateKey, 'line1\nline2');
  assert.equal((loadAuthConfig(env).mysql.ssl as { rejectUnauthorized: boolean }).rejectUnauthorized, true);
  assert.throws(() => loadAuthConfig({ ...env, AUTH_SIGNING_KEY_FILE:'conflicting-file' }), ConfigurationError);
});

test('HTTP produção: SPA, assets, HEAD, CSP e fronteiras API/arquivos privados', async () => {
  const root = await mkdtemp(join(tmpdir(),'venprox-web-'));
  await mkdir(join(root,'public')); await mkdir(join(root,'public/assets'));
  await writeFile(join(root,'public/index.html'), '<html>Venprox</html>');
  await writeFile(join(root,'public/assets/app.js'), 'console.log(1)');
  await writeFile(join(root,'private.txt'), 'secret-canary');
  await symlink(join(root,'private.txt'),join(root,'public/leak.js')).catch(() => {});
  const assets = await webAssets(join(root,'public'));
  const app = buildApi({ logger:createLogger('api','silent'), ids:{generate:randomUUID}, getCompatibility:() => ({}) as never, environment:'production', webAssets:assets, trustProxy:['127.0.0.1'] });
  try {
    for (const url of ['/', '/vendas', '/assets/app.js']) {
      const response = await app.inject({url}); assert.equal(response.statusCode,200); assert.match(response.headers['content-security-policy']!, /frame-ancestors 'none'/);
    }
    assert.equal((await app.inject({method:'HEAD',url:'/'})).body,'');
    for (const url of ['/api/missing','/api/v1/missing','/docs/','/openapi.json','/.env','/leak.js','/%2e%2e/private.txt','/missing.js']) assert.equal((await app.inject({url})).statusCode,404,url);
    assert.equal((await app.inject({method:'POST',url:'/vendas'})).statusCode,404);
    assert.equal(await assets('/%2e%2e/private.txt'),undefined);
  } finally { await app.close(); await rm(root,{recursive:true,force:true}); }
});
