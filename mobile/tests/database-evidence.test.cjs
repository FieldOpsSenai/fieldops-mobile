const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { loadTs } = require('./load-ts.cjs');

async function setup(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const db = {
    execAsync: async (sql) => sqlite.exec(sql),
    runAsync: async (sql, ...args) => sqlite.prepare(sql).run(...args),
    getAllAsync: async (sql, ...args) => sqlite.prepare(sql).all(...args),
    withTransactionAsync: async (fn) => { sqlite.exec('BEGIN'); try { await fn(); sqlite.exec('COMMIT'); } catch (e) { sqlite.exec('ROLLBACK'); throw e; } },
  };
  const api = loadTs('src/database.ts', {
    'expo-sqlite': { openDatabaseAsync: async () => db }, 'expo-crypto': { randomUUID },
  });
  await api.initDatabase();
  await api.syncServerDataToLocalDb({
    inspecoes: [{ id: 42, status: 'EM_ANDAMENTO', usuarioId: 2 }], equipamentos: [], locais: [],
  });
  const inspection = sqlite.prepare('SELECT id FROM inspections LIMIT 1').get();
  return { api, sqlite, inspectionId: inspection.id };
}

test('migração preserva respostas, fotos e IDs locais ao vincular o snapshot', async (t) => {
  const { api, sqlite, inspectionId } = await setup(t);
  const itemId = `${inspectionId}-item-12`;
  sqlite.prepare(`INSERT INTO inspection_items (id, inspection_id, section_name, title, response_type)
    VALUES (?, ?, 'Motor', 'Pressão adequada?', 'BOOLEAN')`).run(itemId, inspectionId);
  await api.saveAnswer({ inspectionId, itemId, value: 'true' });
  await api.addEvidencePhoto({ inspectionId, itemId, fileUri: 'file:///photo.jpg' });
  await api.saveInspectionSnapshot(inspectionId, [{
    id: 701, itemOriginalId: 12, secaoTitulo: 'Motor', itemDescricao: 'Pressão adequada?',
    tipoResposta: 'BOOLEAN', ordem: 1, obrigatorio: true, evidenciaObrigatoria: true,
  }]);
  const item = await api.getInspectionItem(inspectionId, itemId);
  assert.equal(item.snapshot_item_id, 701);
  assert.equal(item.evidence_required, 1);
  assert.equal(sqlite.prepare('SELECT value FROM inspection_answers WHERE item_id = ?').get(itemId).value, 'true');
  assert.equal(sqlite.prepare('SELECT file_uri FROM evidence_photos WHERE item_id = ?').get(itemId).file_uri, 'file:///photo.jpg');
  await api.initDatabase(); // Reabrir/migrar novamente é seguro.
  assert.equal((await api.getInspectionItem(inspectionId, itemId)).snapshot_item_id, 701);
});

test('somente a foto enviada é marcada como sincronizada e a inspeção aguarda as demais', async (t) => {
  const { api, sqlite, inspectionId } = await setup(t);
  const first = await api.addEvidencePhoto({ inspectionId, fileUri: 'file:///one.jpg' });
  const second = await api.addEvidencePhoto({ inspectionId, fileUri: 'file:///two.jpg' });
  const event = (photo) => sqlite.prepare('SELECT id FROM sync_outbox WHERE entity_id = ?').get(photo.id).id;
  await api.updateOutboxStatus(event(first), 'ERROR', 'HTTP 413');
  await api.updateOutboxStatus(event(second), 'SYNCED');
  await api.markInspectionSynced(inspectionId);
  assert.equal(sqlite.prepare('SELECT sync_status FROM evidence_photos WHERE id = ?').get(first.id).sync_status, 'ERROR');
  assert.equal(sqlite.prepare('SELECT sync_status FROM evidence_photos WHERE id = ?').get(second.id).sync_status, 'SYNCED');
  assert.equal(await api.hasPendingEvidence(inspectionId), true);
  assert.equal((await api.getInspectionById(inspectionId)).sync_status, 'PENDING');
  await api.updateOutboxStatus(event(first), 'SYNCED');
  await api.markInspectionSynced(inspectionId);
  assert.equal(await api.hasPendingEvidence(inspectionId), false);
  assert.equal((await api.getInspectionById(inspectionId)).sync_status, 'SYNCED');
});

test('migra itens -snap- sem perder as fotos e respostas da versão atual', async (t) => {
  const { api, sqlite, inspectionId } = await setup(t);
  const itemId = `${inspectionId}-snap-701`;
  sqlite.prepare(`INSERT INTO inspection_items (id, inspection_id, section_name, title, response_type)
    VALUES (?, ?, 'Motor', 'Pressão adequada?', 'BOOLEAN')`).run(itemId, inspectionId);
  await api.saveAnswer({ inspectionId, itemId, value: 'true' });
  await api.addEvidencePhoto({ inspectionId, itemId, fileUri: 'file:///persisted.jpg' });
  await api.saveInspectionSnapshot(inspectionId, [{
    id: 701, itemOriginalId: 12, secaoTitulo: 'Motor', itemDescricao: 'Pressão adequada?',
    tipoResposta: 'BOOLEAN', ordem: 1, obrigatorio: true, evidenciaObrigatoria: true,
  }]);
  assert.equal((await api.getInspectionItem(inspectionId, itemId)).snapshot_item_id, 701);
  assert.equal(sqlite.prepare('SELECT count(*) as n FROM inspection_items WHERE inspection_id = ?').get(inspectionId).n, 1);
  assert.equal(sqlite.prepare('SELECT count(*) as n FROM evidence_photos WHERE item_id = ?').get(itemId).n, 1);
});

test('atualização do servidor não apaga uma foto que ainda está com erro', async (t) => {
  const { api, sqlite, inspectionId } = await setup(t);
  const photo = await api.addEvidencePhoto({ inspectionId, fileUri: 'file:///pending.jpg' });
  const eventId = sqlite.prepare('SELECT id FROM sync_outbox WHERE entity_id = ?').get(photo.id).id;
  await api.updateOutboxStatus(eventId, 'ERROR', 'HTTP 413');
  // Simula o estado inconsistente deixado por versões antigas.
  sqlite.prepare("UPDATE inspections SET status = 'COMPLETED', sync_status = 'SYNCED' WHERE id = ?").run(inspectionId);
  await api.initDatabase();
  await api.syncServerDataToLocalDb({ inspecoes: [], equipamentos: [], locais: [] });
  assert.equal(sqlite.prepare('SELECT sync_status FROM evidence_photos WHERE id = ?').get(photo.id).sync_status, 'ERROR');
  assert.equal(await api.hasPendingEvidence(inspectionId), true);
});
