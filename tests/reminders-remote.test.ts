import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RowDataPacket } from 'mysql2/promise';
import { Value } from 'typebox/value';
import { ApplicationError } from '../packages/application/src/application-error.js';
import type { BusinessContext } from '../packages/application/src/business-ports.js';
import { ReminderService } from '../packages/application/src/reminder-service.js';
import { CatalogService } from '../packages/application/src/catalog-service.js';
import { DownloadService } from '../packages/application/src/download-service.js';
import { SyncService } from '../packages/application/src/sync-service.js';
import type { SyncEnvelope, SyncTransaction } from '../packages/application/src/sync-ports.js';
import { ReminderState } from '../packages/contracts/src/reminders.js';
import { permissions } from '../packages/domain/src/authorization.js';
import { MysqlStore } from '../packages/infrastructure/mysql/src/store.js';
import { atomicSyncPublication } from '../packages/infrastructure/mysql/src/sync.js';
import { businessHash, businessRepository, type BusinessSql } from '../packages/infrastructure/persistence/src/business-repository.js';
import { publicationRepository } from '../packages/infrastructure/persistence/src/publication-repository.js';
import { syncRepository } from '../packages/infrastructure/persistence/src/sync-repository.js';
import { loadAuthDatabaseOptions } from '../packages/infrastructure/runtime/src/auth-config.js';
import { syncEnvelopeHash, syncHashValue, validateSyncPayload } from '../packages/infrastructure/security/src/sync-validation.js';
import { sqliteBusinessUnitOfWork } from '../packages/infrastructure/sqlite/src/business.js';
import { SqliteStore } from '../packages/infrastructure/sqlite/src/store.js';
import { sqliteCoordinatorUnitOfWork } from '../packages/infrastructure/sqlite/src/sync-replica.js';

// Explicit opt-in: all remote writes stay in one transaction and are rolled back.
test('contas a pagar: SQLite → MySQL, replay, recorrência e snapshot; rollback remoto', {
  skip: process.env.REMINDERS_REMOTE_TEST !== 'true', timeout: 90000,
}, async () => {
  assert.ok(process.env.STORE_ID);
  const directory = await mkdtemp(join(tmpdir(), 'venprox-reminders-remote-'));
  const identity = { store_id: process.env.STORE_ID, device_id: randomUUID() };
  const local = SqliteStore.open(join(directory, 'terminal.db'), identity, true);
  const receiverIdentity = { store_id: identity.store_id, device_id: randomUUID() };
  const receiver = SqliteStore.open(join(directory, 'receiver.db'), receiverIdentity, true);
  const remote = await MysqlStore.connect(loadAuthDatabaseOptions(process.env), { store_id: identity.store_id });
  const at = new Date(), clock = { now: () => at }, userId = randomUUID(), sessionId = randomUUID();
  const context: BusinessContext = { ...identity, user_id: userId, permissions, permissions_version: 1,
    authorization_origin: 'online', authorization_id: sessionId, authorized_at: at.toISOString(),
    expires_at: new Date(at.getTime() + 86400000).toISOString() };
  const credential = randomUUID(), digest = syncHashValue, ruleId = randomUUID();
  const rollback = new ApplicationError('QA_ROLLBACK', 'Rollback da prova.', 'unavailable');
  const ruleInput = { mode: 'create' as const, scope: 'future' as const, rule_id: ruleId,
    description: 'QA contas a pagar', amount_cents: 12345, due_at: '2026-12-31T10:00',
    frequency: 'monthly' as const, interval: 1, at: '2026-11-28T10:00' };
  let eventCount = 0, snapshotVerified = false;
  try {
    await local.migrate(); await local.provisionIdentity();
    await receiver.migrate(); await receiver.provisionIdentity();
    const reminders = new ReminderService({ unitOfWork: sqliteBusinessUnitOfWork(local), storeId: identity.store_id,
      deviceId: identity.device_id, local: true, remoteWritesEnabled: false, clock, ids: { generate: randomUUID }, hash: businessHash });
    const intention = randomUUID(), created = await reminders.save(context, intention, ruleInput);
    assert.deepEqual(await reminders.save(context, intention, ruleInput), created);
    const edited = await reminders.save(context, randomUUID(), { ...ruleInput, mode: 'edit',
      occurrence_id: created.occurrence.id, expected_version: 1, expected_rule_version: 1, description: 'QA conta editada' });
    const postponed = await reminders.save(context, randomUUID(), { ...ruleInput, mode: 'postpone', scope: 'occurrence',
      occurrence_id: created.occurrence.id, expected_version: 2, expected_rule_version: 2,
      description: edited.occurrence.description, due_at: '2027-01-02T10:00' });
    const resolved = await reminders.resolve(context, randomUUID(), postponed.occurrence.id, 3, 2, '2027-01-02T10:00');
    assert.equal(resolved.next?.due_at, '2027-01-31T10:00');
    await reminders.stop(context, randomUUID(), ruleId, 2);
    const catalog=new CatalogService(reminders.deps),terminal=(await catalog.settings(context)).terminal!;
    await catalog.changeTerminalSettings(context,randomUUID(),terminal.version,false,24);
    const localState = await reminders.list(context);
    assert.ok(Value.Check(ReminderState, localState));
    const rows = local.database.prepare('SELECT * FROM operation_outbox ORDER BY device_seq').all() as {
      operation_id: string; device_seq: number; event_type: string; occurred_at: string; payload: string; authorization_context: string;
    }[];
    const events: SyncEnvelope[] = rows.map(row => {
      const event: SyncEnvelope = { protocol_version: 1, payload_version: 1, ...identity,
        operation_id: row.operation_id, device_seq: String(row.device_seq), type: row.event_type,
        occurred_at_device: row.occurred_at, payload: JSON.parse(row.payload),
        origin_authorization: { context: JSON.parse(row.authorization_context), signature: null }, dependencies: [], payload_hash: '' };
      event.payload_hash = syncEnvelopeHash(event); return event;
    });
    assert.equal(events.length, 6);
    const uow = remote.unitOfWork((connection, core, active) => {
      const sql: BusinessSql = { active, forUpdate: ' FOR UPDATE',
        all: async (query, values = []) => { active(); return (await connection.query<RowDataPacket[]>(query.endsWith(' FOR UPDATE') ? query : `${query} FOR UPDATE`, values))[0]; },
        run: async (query, values = []) => { active(); await connection.query(query, values); } };
      const publication = publicationRepository(sql, identity.store_id), business = businessRepository(sql, identity.store_id);
      return { ...core, connection, publication, business: { ...business, lockScope: () => publication.lock() }, sync: syncRepository(sql, identity.store_id) };
    });
    await assert.rejects(uow.run(async tx => {
      const role = 'qa-' + userId.slice(0, 8);
      await tx.connection.query('INSERT INTO auth_roles VALUES(?,?,?,1)', [identity.store_id, role, JSON.stringify(permissions)]);
      await tx.connection.query('INSERT INTO auth_users VALUES(?,?,?,?,?,?,1,1,1)', [userId, identity.store_id, role, 'QA rollback', 'disabled-test-password', role]);
      await tx.connection.query('INSERT INTO auth_sessions VALUES(?,?,?,?,?,?,?,?,NULL)', [sessionId, identity.store_id, userId,
        digest(randomUUID()), digest(randomUUID()), digest(randomUUID()), context.expires_at, context.expires_at]);
      await tx.connection.query('INSERT INTO auth_devices VALUES(?,?,?,?,1,1)', [identity.device_id, identity.store_id, role, digest(credential)]);
      await tx.audit.append({ operation_id: randomUUID(), ...identity, occurred_at: at.toISOString(), action: 'auth.login',
        actor_user_id: userId, permissions_version: 1, authorization_id: sessionId, authorization_origin: 'online' });
      const [beforeCash] = await tx.connection.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM cash_movements WHERE store_id=?', [identity.store_id]);
      // Production repositories and validation, with the outer transaction owning rollback.
      const sync = new SyncService({ unitOfWork: { run: async work => work(tx as SyncTransaction) }, storeId: identity.store_id,
        clock, ids: { generate: randomUUID }, digest, hashEnvelope: syncEnvelopeHash, hashValue: syncHashValue,
        validatePayload: validateSyncPayload, verifyOriginSignature: () => { throw new Error('Unexpected offline proof'); },
        publication: atomicSyncPublication, writesEnabled: true });
      const result = await sync.push(credential, events);
      assert.deepEqual(result.items.map(item => item.status), Array(6).fill('applied'));
      assert.deepEqual((await sync.push(credential, events)).items.map(item => item.status), Array(6).fill('duplicate'));
      assert.equal((await sync.deviceState(credential)).received_seq, '6');
      assert.deepEqual(await tx.business.reminder(ruleId), localState.rules[0]);
      assert.deepEqual(await tx.business.reminderOccurrences(ruleId), localState.occurrences);
      const changes = await tx.publication.changes('0', 1000);
      assert.equal(changes.filter(change => events.some(event => event.operation_id === change.operation_id)).length, 6);
      await tx.publication.lock();
      const snapshot = await tx.publication.capture('initial');
      const record = snapshot.records.find(record => record.table === 'bill_reminders' && record.value.id === ruleId);
      assert.ok(record); assert.equal(Number(record.value.interval), 1); assert.equal('interval_value' in record.value, false);
      const receiverCredential = randomUUID();
      await tx.connection.query('INSERT INTO auth_devices VALUES(?,?,?,?,1,1)', [receiverIdentity.device_id, identity.store_id, 'rx-' + userId.slice(0, 8), digest(receiverCredential)]);
      const download = new DownloadService({ unitOfWork: { run: async work => work(tx) }, storeId: identity.store_id,
        clock, ids: { generate: randomUUID }, digest, hash: syncHashValue, bytes: value => Buffer.byteLength(JSON.stringify(value)) });
      const manifest = await download.createSnapshot(receiverCredential, 'initial');
      const replica = sqliteCoordinatorUnitOfWork(receiver);
      await replica.run(async tx => { await tx.sync.initialize(); await tx.replica.stage(manifest); });
      for (const page of manifest.pages) {
        const downloaded = await download.page(receiverCredential, manifest.id, page.page);
        await replica.run(tx => tx.replica.stagePage(manifest.id, downloaded));
      }
      await replica.run(tx => tx.replica.install(manifest.id));
      const received = await sqliteBusinessUnitOfWork(receiver).run(tx => tx.business.reminder(ruleId));
      assert.deepEqual(received, localState.rules[0]);
      assert.deepEqual(await sqliteBusinessUnitOfWork(receiver).run(tx => tx.business.reminderOccurrences(ruleId)), localState.occurrences);
      const receivingReminders=new ReminderService({...reminders.deps,unitOfWork:sqliteBusinessUnitOfWork(receiver),deviceId:receiverIdentity.device_id});
      const next=localState.occurrences.find(occurrence=>occurrence.status==='pending')!;
      const changed=await receivingReminders.save({...context,device_id:receiverIdentity.device_id},randomUUID(),{
        ...ruleInput,mode:'edit',scope:'occurrence',occurrence_id:next.id,expected_version:next.version,expected_rule_version:received!.version,
        due_at:next.due_at,description:'Alteração local ainda não enviada',
      });
      await replica.run(tx=>tx.replica.install(manifest.id));
      assert.deepEqual(await sqliteBusinessUnitOfWork(receiver).run(tx=>tx.business.reminderOccurrence(next.id)),changed.occurrence);
      assert.equal((receiver.database.prepare("SELECT COUNT(*) AS n FROM operation_outbox WHERE state='pending'").get() as {n:number}).n,1);
      const [afterCash] = await tx.connection.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM cash_movements WHERE store_id=?', [identity.store_id]);
      assert.equal(afterCash[0]!.n, beforeCash[0]!.n);
      eventCount = events.length; snapshotVerified = true;
      throw rollback;
    }), error => error === rollback);
    const remaining = await remote.unitOfWork(connection => connection).run(async connection => {
      const [rows] = await connection.query<RowDataPacket[]>('SELECT id FROM bill_reminders WHERE id=? UNION ALL SELECT id FROM auth_devices WHERE id=? UNION ALL SELECT id FROM auth_users WHERE id=?', [ruleId, identity.device_id, userId]);
      return rows.length;
    });
    assert.equal(remaining, 0);
    await writeFile('artifacts/reminders-remote-test-proof.json', JSON.stringify({
      tested_at: new Date().toISOString(), events_applied: eventCount, replay_without_duplicates: true,
      recurrence: true, session_24h_verified:true,terminal_session_preference_synced:true,snapshot_verified: snapshotVerified, snapshot_installed_on_new_terminal: true,snapshot_preserves_local_pending:true, cash_unchanged: true, remote_rollback_verified: true,
    }, null, 2));
  } finally { await local.close(); await receiver.close(); await remote.close(); await rm(directory, { recursive: true, force: true }); }
});
