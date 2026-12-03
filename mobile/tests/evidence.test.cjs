const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadTs } = require('./load-ts.cjs');

const snapshot = [{ id: 701, itemOriginalId: 12, itemDescricao: 'Pressão adequada?', secaoTitulo: 'Motor',
  tipoResposta: 'BOOLEAN', ordem: 1, obrigatorio: true, evidenciaObrigatoria: true }];
const localItem = { id: '42-item-12', inspection_id: '42', title: 'Pressão adequada?' };
const record = (event_type = 'ATTACH_EVIDENCE') => ({
  id: 'event-1', event_type, entity_id: 'photo-1',
  payload_json: JSON.stringify({ inspectionId: '42', itemId: localItem.id, fileUri: 'data:image/jpeg;base64,/9j/' }),
});

function setup(t, options = {}) {
  const calls = [];
  const db = {
    getAuthSession: async () => ({ id: '2', role: 'TECNICO', token: 'test-token' }),
    saveAuthSession: async () => {},
    getInspectionItem: async () => options.item || localItem,
    saveInspectionSnapshot: async () => {},
    hasPendingEvidence: async () => options.pending || false,
    getInspectionById: async () => ({ notes: '' }),
    getAnswersForInspection: async () => [{ item_id: localItem.id, value: 'true' }],
  };
  t.mock.method(global, 'fetch', async (url, init) => {
    calls.push({ url, init });
    if (url.startsWith('data:')) {
      if (options.unreadable) throw new Error('File missing');
      return new Response(new Uint8Array([255, 216, 255]), { headers: { 'Content-Type': 'image/jpeg' } });
    }
    if (url.endsWith('/snapshot')) return Response.json(snapshot);
    if (url.endsWith('/inspecoes/42')) return Response.json({ status: options.completed ? 'CONCLUIDA' : 'EM_ANDAMENTO' });
    if (url.endsWith('/respostas')) {
      if (init?.method === 'GET') return Response.json([{ snapshotItemId: 701, valor: 'true', observacao: null }]);
      return Response.json({ id: 1 }, { status: options.answerStatus || 200 });
    }
    if (url.endsWith('/concluir')) return Response.json({}, { status: options.completionStatus || 200 });
    if (url.endsWith('/usuarios/perfil/TECNICO')) return Response.json([{ id: 2 }]);
    if (url.endsWith('/fotos')) {
      if (options.timeout) throw Object.assign(new Error('Timeout'), { name: 'AbortError' });
      return Response.json({ id: 8 }, { status: options.status || 201 });
    }
    if (url.endsWith('/sincronizar')) return new Response('', { status: options.status || 200 });
    throw new Error(`Unexpected request ${url}`);
  });
  const api = loadTs('src/api.ts', { 'react-native': { Platform: { OS: 'web' } }, 'expo-file-system': {}, './database': db });
  return { api, calls };
}

test('foto envia bytes reais e o ID do snapshot, com timeout de 60 segundos', async (t) => {
  const { api, calls } = setup(t);
  const timers = [];
  const originalTimer = global.setTimeout;
  t.mock.method(global, 'setTimeout', (fn, ms, ...args) => { timers.push(ms); return originalTimer(fn, ms, ...args); });
  await api.sendOutboxEvent(record());
  const upload = calls.find((call) => call.url.endsWith('/fotos'));
  assert.equal(upload.init.body.get('snapshotItemId'), '701');
  assert.deepEqual(new Uint8Array(await upload.init.body.get('arquivo').arrayBuffer()), new Uint8Array([255, 216, 255]));
  assert.ok(timers.includes(60_000));
  assert.equal(upload.init.headers['Content-Type'], undefined);
});

test('foto ilegível nunca é substituída por um arquivo falso', async (t) => {
  const { api, calls } = setup(t, { unreadable: true });
  await assert.rejects(api.sendOutboxEvent(record()), /ler a foto local/);
  assert.equal(calls.some((call) => call.url.endsWith('/fotos')), false);
});

test('não associa a foto a um item de outro modelo', async (t) => {
  const { api, calls } = setup(t, { item: { ...localItem, title: 'Outra pergunta' } });
  await assert.rejects(api.sendOutboxEvent(record()), /não corresponde/);
  assert.equal(calls.some((call) => call.url.endsWith('/fotos')), false);
});

test('distingue excesso de tamanho de falha de conexão', async (t) => {
  const { api } = setup(t, { status: 413 });
  await assert.rejects(api.sendOutboxEvent(record()), /limite de upload/);
});

test('timeout mantém a foto na fila e informa o motivo', async (t) => {
  const { api } = setup(t, { timeout: true });
  await assert.rejects(api.sendOutboxEvent(record()), /60 segundos/);
});

test('conclusão aguarda fotos pendentes sem enviar respostas parciais', async (t) => {
  const { api, calls } = setup(t, { pending: true });
  await assert.rejects(api.sendOutboxEvent(record('COMPLETE_INSPECTION')), /aguarda o envio/);
  assert.equal(calls.length, 0);
});

test('conclusão rejeitada preserva a fila e não usa o lote como fallback', async (t) => {
  const { api, calls } = setup(t, { completionStatus: 400 });
  await assert.rejects(api.sendOutboxEvent(record('COMPLETE_INSPECTION')), /HTTP 400/);
  const completion = calls.filter((call) => call.url.endsWith('/sincronizar'));
  assert.equal(completion.length, 0);
  const answer = calls.find((call) => call.url.endsWith('/respostas') && call.init?.method === 'PUT');
  assert.equal(JSON.parse(answer.init.body).snapshotItemId, 701);
  assert.equal(calls.some((call) => call.init?.method === 'PATCH'), false);
});

test('valida snapshot e recusa vínculos ambíguos ou inventados', () => {
  const { validateSnapshot, matchSnapshotItem } = loadTs('src/snapshot.ts');
  assert.throws(() => validateSnapshot({}), /inválido/);
  assert.throws(() => validateSnapshot([snapshot[0], snapshot[0]]), /inválido/);
  assert.equal(matchSnapshotItem({ ...localItem, id: 'seed-item-12' }, snapshot), undefined);
  assert.equal(matchSnapshotItem(localItem, [snapshot[0], { ...snapshot[0], id: 702 }]), undefined);
  assert.equal(matchSnapshotItem({ ...localItem, snapshot_item_id: 701 }, snapshot).id, 701);
  assert.equal(matchSnapshotItem({ ...localItem, id: '42-snap-701' }, snapshot).id, 701);
  assert.equal(matchSnapshotItem({ ...localItem, id: '99-snap-701' }, snapshot), undefined);
});

test('resposta rejeitada impede a conclusão e permanece para nova tentativa', async (t) => {
  const { api, calls } = setup(t, { answerStatus: 400 });
  await assert.rejects(api.sendOutboxEvent(record('COMPLETE_INSPECTION')), /HTTP 400/);
  assert.equal(calls.some((call) => call.url.endsWith('/concluir')), false);
});

test('conclusão confirma respostas e pendências antes de registrar metadados', async (t) => {
  const { api, calls } = setup(t);
  await api.sendOutboxEvent(record('COMPLETE_INSPECTION'));
  const writes = calls.filter((call) => ['PUT', 'POST'].includes(call.init?.method));
  assert.deepEqual(writes.map((call) => new URL(call.url).pathname), [
    '/api/v1/inspecoes/42/respostas', '/api/v1/inspecoes/42/concluir', '/api/v1/sincronizacao/sincronizar',
  ]);
  assert.deepEqual(JSON.parse(writes[2].init.body).respostas, []);
});

test('retentativa reconhece conclusão confirmada sem reabrir ou alterar a inspeção', async (t) => {
  const { api, calls } = setup(t, { completed: true });
  await api.sendOutboxEvent(record('COMPLETE_INSPECTION'));
  assert.equal(calls.some((call) => ['PUT', 'POST', 'PATCH'].includes(call.init?.method)), false);
});

test('erro 400 ao salvar resposta não é tratado como sincronização bem-sucedida', async (t) => {
  const { api } = setup(t, { answerStatus: 400 });
  const event = record('SAVE_ANSWER');
  event.payload_json = JSON.stringify({ inspectionId: '42', itemId: localItem.id, value: 'true' });
  await assert.rejects(api.sendOutboxEvent(event), /HTTP 400/);
});

test('resposta já entregue só é reconhecida se o servidor confirmou os mesmos dados', async (t) => {
  const { api } = setup(t, { answerStatus: 409, completed: true });
  const event = record('SAVE_ANSWER');
  event.payload_json = JSON.stringify({ inspectionId: '42', itemId: localItem.id, value: 'true' });
  assert.equal((await api.sendOutboxEvent(event)).success, true);
  event.payload_json = JSON.stringify({ inspectionId: '42', itemId: localItem.id, value: 'false' });
  await assert.rejects(api.sendOutboxEvent(event), /HTTP 409/);
});

test('reenvia uma segunda foto mesmo se já houver outra evidência no item', async (t) => {
  const { api, calls } = setup(t);
  await api.sendOutboxEvent({ ...record(), attempts: 2 });
  assert.equal(calls.filter((call) => call.url.endsWith('/fotos') && call.init?.method === 'POST').length, 1);
});
