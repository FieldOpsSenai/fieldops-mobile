import { Platform } from 'react-native';
import { File } from 'expo-file-system';
import { CriticalityLevel, OutboxRecord, User, InspectionSnapshotItem } from './types';
import { matchSnapshotItem, validateSnapshot } from './snapshot';
import {
  getAuthSession,
  saveAuthSession,
  clearAuthSession,
  getInspectionById,
  getAnswersForInspection,
  getSavedApiUrl,
  saveCustomApiUrl,
  getInspectionItem,
  saveInspectionSnapshot,
  hasPendingEvidence,
} from './database';

export const DEFAULT_API_URL =
  Platform.OS === 'web'
    ? process.env.EXPO_PUBLIC_API_URL_WEB ?? 'http://3.85.167.158:8080'
    : process.env.EXPO_PUBLIC_API_URL_MOBILE ?? 'http://3.85.167.158:8080';

export const API_URL = DEFAULT_API_URL;

let runtimeApiUrl: string = DEFAULT_API_URL;
let serverClockOffsetMs: number | null = null;

export function syncServerClockFromResponse(res: Response): void {
  try {
    const dateHeader = res.headers?.get?.('date');
    if (!dateHeader) return;
    const srvMs = Date.parse(dateHeader);
    if (!Number.isNaN(srvMs)) {
      serverClockOffsetMs = srvMs - Date.now();
    }
  } catch {}
}

export function getSyncedNow(): Date {
  if (serverClockOffsetMs != null) {
    return new Date(Date.now() + serverClockOffsetMs);
  }
  return new Date();
}

export function normalizeApiBaseUrl(raw: string): string {
  let cleaned = raw.trim();
  if (!cleaned) return DEFAULT_API_URL;
  if (!/^https?:\/\//i.test(cleaned)) {
    cleaned = `http://${cleaned}`;
  }
  cleaned = cleaned
    .replace(/\/swagger-ui\.html.*$/i, '')
    .replace(/\/swagger-ui\/.*$/i, '')
    .replace(/\/api\/v1.*$/i, '')
    .replace(/\/+$/, '');
  return cleaned || DEFAULT_API_URL;
}

export function getApiUrl(): string {
  return runtimeApiUrl;
}

export async function initApiUrl(): Promise<string> {
  try {
    const saved = await getSavedApiUrl();
    runtimeApiUrl = saved ? normalizeApiBaseUrl(saved) : DEFAULT_API_URL;
  } catch {
    runtimeApiUrl = DEFAULT_API_URL;
  }
  return runtimeApiUrl;
}

export async function updateApiUrl(customUrl: string | null): Promise<string> {
  if (!customUrl || !customUrl.trim()) {
    await saveCustomApiUrl(null);
    runtimeApiUrl = DEFAULT_API_URL;
    return runtimeApiUrl;
  }
  const normalized = normalizeApiBaseUrl(customUrl);
  await saveCustomApiUrl(normalized);
  runtimeApiUrl = normalized;
  return runtimeApiUrl;
}

let memoryAccessToken: string | null = null;
let memoryRefreshToken: string | null = null;
let memoryUser: User | null = null;

/**
 * Decodifica o payload de um JWT (base64url) sem dependências externas
 * para extrair claims como `id`, `perfil` e `exp`.
 */
export function parseJwtClaims(token: string): Record<string, any> | null {
  try {
    const parts = token.split('.');
    if (parts.length < 2) return null;
    const base64Url = parts[1];
    const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(
      base64.length + ((4 - (base64.length % 4)) % 4),
      '='
    );

    let jsonPayload = '';
    if (typeof atob === 'function') {
      const binary = atob(padded);
      try {
        jsonPayload = decodeURIComponent(
          binary
            .split('')
            .map((c) => '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2))
            .join('')
        );
      } catch {
        jsonPayload = binary;
      }
    } else {
      const chars =
        'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=';
      let str = '';
      for (let i = 0; i < padded.length; i += 4) {
        const enc1 = chars.indexOf(padded.charAt(i));
        const enc2 = chars.indexOf(padded.charAt(i + 1));
        const enc3 = chars.indexOf(padded.charAt(i + 2));
        const enc4 = chars.indexOf(padded.charAt(i + 3));
        const chr1 = (enc1 << 2) | (enc2 >> 4);
        const chr2 = ((enc2 & 15) << 4) | (enc3 >> 2);
        const chr3 = ((enc3 & 3) << 6) | enc4;
        str += String.fromCharCode(chr1);
        if (enc3 !== 64) str += String.fromCharCode(chr2);
        if (enc4 !== 64) str += String.fromCharCode(chr3);
      }
      jsonPayload = str;
    }

    return JSON.parse(jsonPayload);
  } catch {
    return null;
  }
}

function isTokenExpired(token: string | null): boolean {
  if (!token) return true;
  const claims = parseJwtClaims(token);
  if (!claims || typeof claims.exp !== 'number') return false;
  return claims.exp * 1000 <= Date.now() + 15000;
}

export async function setSessionTokens(user: User) {
  memoryUser = user;
  memoryAccessToken = user.token || null;
  memoryRefreshToken = user.refreshToken || null;
  await saveAuthSession(user);
}

export async function loadSessionTokens(): Promise<User | null> {
  if (memoryUser && memoryAccessToken && !isTokenExpired(memoryAccessToken)) {
    return memoryUser;
  }
  const saved = await getAuthSession();
  if (saved) {
    memoryUser = saved;
    memoryAccessToken =
      saved.token && !isTokenExpired(saved.token) ? saved.token : null;
    memoryRefreshToken = saved.refreshToken || null;
  }
  return saved;
}

export async function clearSessionTokens() {
  memoryUser = null;
  memoryAccessToken = null;
  memoryRefreshToken = null;
  await clearAuthSession();
}

async function rawLoginRequest(email: string, senha: string): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 7000);
  try {
    return await fetch(`${getApiUrl()}/api/v1/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email: email.trim(),
        senha: senha.trim(),
      }),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Autentica no backend Spring Boot: POST /api/v1/auth/login
 */
export async function loginWithApi(email: string, senha: string): Promise<User> {
  const response = await rawLoginRequest(email, senha);

  if (response.status === 401 || response.status === 403) {
    throw new Error('INVALID_CREDENTIALS');
  }

  if (!response.ok) {
    throw new Error('Não foi possível autenticar no servidor no momento.');
  }

  const data = await response.json();
  const accessToken: string = data.token;
  const refreshToken: string = data.refreshToken;
  const claims = parseJwtClaims(accessToken);

  const userId = String(data.id ?? claims?.id ?? '');
  const user: User = {
    id: userId,
    name: data.nome || claims?.nome || email.trim(),
    email: data.email || claims?.sub || email.trim(),
    role: data.perfil || claims?.perfil || 'TECNICO',
    token: accessToken,
    refreshToken,
  };

  await setSessionTokens(user);
  return user;
}

/**
 * Renova o token JWT usando o refreshToken: POST /api/v1/auth/refresh
 */
export async function refreshAccessToken(): Promise<string | null> {
  if (!memoryRefreshToken) {
    const saved = await getAuthSession();
    if (saved?.refreshToken) {
      memoryRefreshToken = saved.refreshToken;
      memoryUser = saved;
    }
  }
  if (!memoryRefreshToken) return null;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 7000);
  try {
    const response = await fetch(`${getApiUrl()}/api/v1/auth/refresh`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        refreshToken: memoryRefreshToken,
      }),
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (!response.ok) {
      return null;
    }

    const data = await response.json();
    if (data.token) {
      const claims = parseJwtClaims(data.token);
      const updatedUser: User = {
        id: String(data.id ?? claims?.id ?? memoryUser?.id ?? ''),
        name: data.nome || memoryUser?.name || '',
        email: data.email || memoryUser?.email || '',
        role: data.perfil || claims?.perfil || memoryUser?.role || 'TECNICO',
        token: data.token,
        refreshToken: data.refreshToken || memoryRefreshToken,
      };
      await setSessionTokens(updatedUser);
      return data.token;
    }
    return null;
  } catch {
    clearTimeout(timeoutId);
    return null;
  }
}

/**
 * Garante que haja um token JWT válido do usuário autenticado antes de chamar a API.
 */
async function ensureAuthenticatedSession(
  forceNewToken = false
): Promise<string | null> {
  if (!forceNewToken) {
    await loadSessionTokens();
    if (memoryAccessToken && !isTokenExpired(memoryAccessToken)) {
      return memoryAccessToken;
    }
  }

  const refreshed = await refreshAccessToken();
  if (refreshed && !isTokenExpired(refreshed)) {
    return refreshed;
  }

  return memoryAccessToken;
}

/**
 * Encerra a sessão no backend: POST /api/v1/auth/logout
 */
export async function logoutFromApi(): Promise<void> {
  await loadSessionTokens();
  try {
    if (memoryAccessToken) {
      await fetch(`${getApiUrl()}/api/v1/auth/logout`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${memoryAccessToken}`,
        },
      });
    }
  } catch {
    // Ignora erro de rede ao deslogar offline
  } finally {
    await clearSessionTokens();
  }
}

/**
 * Wrapper de fetch autenticado com timeout e renovação automática de JWT
 */
export async function fetchWithAuth(
  endpoint: string,
  options: RequestInit = {},
  timeoutMs = 10000
): Promise<Response> {
  const initialToken = await ensureAuthenticatedSession(false);

  const doRequest = async (token: string | null) => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    const headers: Record<string, string> = {
      ...(options.headers as Record<string, string>),
    };

    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    try {
      const res = await fetch(`${getApiUrl()}${endpoint}`, {
        ...options,
        headers,
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
      syncServerClockFromResponse(res);
      return res;
    } catch (err) {
      clearTimeout(timeoutId);
      throw err;
    }
  };

  let response = await doRequest(initialToken);

  if (response.status === 401) {
    const freshToken = await ensureAuthenticatedSession(true);
    if (freshToken) {
      response = await doRequest(freshToken);
    }
  }

  return response;
}

/**
 * Baixa os dados reais do backend para armazenamento local no SQLite
 */
export async function fetchServerSyncData(userId?: string): Promise<{
  inspecoes: any[];
  equipamentos: any[];
  locais: any[];
  modelosPublicados: any[];
  snapshotsByInspection: Record<string, InspectionSnapshotItem[]>;
}> {
  await ensureAuthenticatedSession();
  const effectiveUserId = userId || memoryUser?.id || '';

  let inspecoes: any[] = [];
  let equipamentos: any[] = [];
  let locais: any[] = [];
  let modelosPublicados: any[] = [];
  const snapshotsByInspection: Record<string, InspectionSnapshotItem[]> = {};
  let hasServerResponse = false;

  // 1. Busca inspeções atribuídas ao técnico autenticado (DTO completo com revisaoAprovada e motivoReprovacao)
  try {
    const minhasRes = await fetchWithAuth(`/api/v1/inspecoes/minhas`, {
      method: 'GET',
    });
    if (minhasRes.ok) {
      hasServerResponse = true;
      const data = await minhasRes.json();
      if (Array.isArray(data)) {
        inspecoes = data;
      }
    }
  } catch {}

  if (inspecoes.length === 0 && /^\d+$/.test(effectiveUserId)) {
    try {
      const userRes = await fetchWithAuth(
        `/api/v1/inspecoes/usuario/${effectiveUserId}`,
        { method: 'GET' }
      );
      if (userRes.ok) {
        hasServerResponse = true;
        const data = await userRes.json();
        if (Array.isArray(data)) {
          inspecoes = data;
        }
      }
    } catch {}
  }

  // 2. Busca dados complementares (equipamentos c/ QR Code, locais e modelos publicados)
  if (/^\d+$/.test(effectiveUserId)) {
    try {
      const syncRes = await fetchWithAuth(
        `/api/v1/sincronizacao/dados/${effectiveUserId}`,
        { method: 'GET' }
      );
      if (syncRes.ok) {
        hasServerResponse = true;
        const syncData = await syncRes.json();
        if (Array.isArray(syncData.equipamentos)) {
          equipamentos = syncData.equipamentos;
        }
        if (Array.isArray(syncData.locais)) {
          locais = syncData.locais;
        }
        if (Array.isArray(syncData.modelosPublicados)) {
          modelosPublicados = syncData.modelosPublicados;
        }
        if (inspecoes.length === 0 && Array.isArray(syncData.inspecoesAtribuidas)) {
          inspecoes = syncData.inspecoesAtribuidas;
        }
      }
    } catch {}
  }

  // 3. Fallback para ADMINISTRADOR/SUPERVISOR: se não há inspeções atribuídas ao próprio usuário,
  // agrega as inspeções dos técnicos cadastrados via /api/v1/usuarios -> /api/v1/inspecoes/usuario/{id}
  const roleUpper = String(memoryUser?.role || '').toUpperCase();
  if (
    inspecoes.length === 0 &&
    (roleUpper === 'ADMINISTRADOR' || roleUpper === 'ADMIN' || roleUpper === 'SUPERVISOR')
  ) {
    try {
      const usersRes = await fetchWithAuth(`/api/v1/usuarios`, { method: 'GET' });
      if (usersRes.ok) {
        hasServerResponse = true;
        const usersData = await usersRes.json();
        const userList = Array.isArray(usersData)
          ? usersData
          : Array.isArray(usersData?.content)
          ? usersData.content
          : [];
        const seenIds = new Set<string>();
        const aggregated: any[] = [];
        for (const u of userList) {
          if (!u || u.id == null) continue;
          const uid = String(u.id);
          if (uid === effectiveUserId) continue;
          try {
            const uInspRes = await fetchWithAuth(
              `/api/v1/inspecoes/usuario/${uid}`,
              { method: 'GET' }
            );
            if (uInspRes.ok) {
              const uInspData = await uInspRes.json();
              if (Array.isArray(uInspData)) {
                for (const item of uInspData) {
                  if (item && item.id != null && !seenIds.has(String(item.id))) {
                    seenIds.add(String(item.id));
                    aggregated.push(item);
                  }
                }
              }
            }
          } catch {}
        }
        inspecoes = aggregated;
      }
    } catch {}
  }

  if (!hasServerResponse) {
    throw new Error('Não foi possível consultar as inspeções no servidor AWS.');
  }

  if (equipamentos.length === 0) {
    try {
      const eqRes = await fetchWithAuth(`/api/v1/equipamentos/todos`, { method: 'GET' });
      if (eqRes.ok) {
        const eqData = await eqRes.json();
        if (Array.isArray(eqData)) equipamentos = eqData;
        else if (Array.isArray(eqData?.content)) equipamentos = eqData.content;
      }
    } catch {}
  }

  if (locais.length === 0) {
    try {
      const locRes = await fetchWithAuth(`/api/v1/locais/todos`, { method: 'GET' });
      if (locRes.ok) {
        const locData = await locRes.json();
        if (Array.isArray(locData)) locais = locData;
        else if (Array.isArray(locData?.content)) locais = locData.content;
      }
    } catch {}
  }

  if (modelosPublicados.length === 0) {
    try {
      const modRes = await fetchWithAuth(`/api/modelos-inspecao/publicados`, { method: 'GET' });
      if (modRes.ok) {
        const modData = await modRes.json();
        if (Array.isArray(modData)) modelosPublicados = modData;
      }
    } catch {}
  }

  // 3. Baixa o snapshot imutável dos itens de checklist de cada inspeção ativa atribuída
  for (const insp of inspecoes) {
    if (!insp || insp.id == null) continue;
    const statusUpper = String(insp.status || '').trim().toUpperCase();
    const isCanceled =
      statusUpper === 'CANCELADA' ||
      statusUpper === 'CANCELED' ||
      statusUpper === 'CANCELLED';
    const isCompleted =
      insp.revisaoAprovada !== false &&
      (insp.revisaoAprovada === true ||
        statusUpper === 'CONCLUIDA' ||
        statusUpper === 'COMPLETED' ||
        statusUpper === 'SUBMITTED' ||
        statusUpper === 'UNDER_REVIEW' ||
        statusUpper === 'EM_REVISAO' ||
        statusUpper === 'APROVADA' ||
        statusUpper === 'APPROVED');
    if (isCanceled || isCompleted) {
      continue;
    }
    try {
      const snapRes = await fetchWithAuth(
        `/api/v1/inspecoes/${insp.id}/snapshot`,
        { method: 'GET' }
      );
      if (snapRes.ok) {
        const snapData = await snapRes.json();
        if (Array.isArray(snapData)) {
          snapshotsByInspection[String(insp.id)] = validateSnapshot(snapData);
        }
      }
    } catch {}
  }

  return {
    inspecoes,
    equipamentos,
    locais,
    modelosPublicados,
    snapshotsByInspection,
  };
}

function parseServerInspectionId(localInspectionId: string): number {
  const trimmed = String(localInspectionId || '').trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`ID de inspeção inválido para sincronização: ${localInspectionId}`);
  }
  return Number(trimmed);
}

function mapCriticalityToApi(
  level?: CriticalityLevel | null
): 'BAIXA' | 'MEDIA' | 'ALTA' | 'CRITICA' {
  switch (level) {
    case 'LOW':
      return 'BAIXA';
    case 'HIGH':
      return 'ALTA';
    case 'CRITICAL':
      return 'CRITICA';
    case 'MEDIUM':
    default:
      return 'MEDIA';
  }
}

async function fetchInspectionSnapshot(inspectionId: number): Promise<InspectionSnapshotItem[]> {
  const response = await fetchWithAuth(`/api/v1/inspecoes/${inspectionId}/snapshot`);
  if (!response.ok) throw new Error('Não foi possível consultar os itens desta inspeção. Tente sincronizar novamente.');
  return validateSnapshot(await response.json());
}

async function resolveSnapshotItemId(
  inspectionId: string, itemId: string, snapshot: InspectionSnapshotItem[]
): Promise<number> {
  const item = await getInspectionItem(inspectionId, itemId);
  const match = item && matchSnapshotItem(item, snapshot);
  if (!match) {
    throw new Error('O item local não corresponde ao checklist desta inspeção. Os dados foram mantidos para correção.');
  }
  return match.id;
}

/** Envia um evento preservando falhas na fila para nova tentativa. */
export async function sendOutboxEvent(
  record: OutboxRecord
): Promise<{ success: boolean; data?: any }> {
  try {
    const payload = JSON.parse(record.payload_json);

    // 1. INÍCIO DE INSPEÇÃO -> Confirma QR Code (se lido) + PATCH /api/v1/inspecoes/{id}/status
    if (record.event_type === 'START_INSPECTION') {
      const localInspId = payload.inspectionId || record.entity_id;
      const serverInspId = parseServerInspectionId(localInspId);

      if (payload.scannedQrCode) {
        try {
          await fetchWithAuth(
            `/api/v1/inspecoes/${serverInspId}/confirmar-equipamento`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ codigoQr: String(payload.scannedQrCode) }),
            }
          );
        } catch {}
      }

      const gpsNote =
        payload.latitude && payload.longitude
          ? `Iniciada em campo (GPS: ${Number(payload.latitude).toFixed(5)}, ${Number(
              payload.longitude
            ).toFixed(5)})`
          : 'Iniciada em campo via aplicativo mobile';

      const response = await fetchWithAuth(
        `/api/v1/inspecoes/${serverInspId}/status`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            status: 'EM_ANDAMENTO',
            observacoes: gpsNote,
          }),
        }
      );

      if (!response.ok && response.status !== 409 && response.status !== 400) {
        const errBody = await response.json().catch(() => null);
        const serverMsg = errBody?.mensagem || errBody?.message;

        try {
          const checkRes = await fetchWithAuth(`/api/v1/inspecoes/${serverInspId}`, {
            method: 'GET',
          });
          if (checkRes.status === 404) {
            return { success: true, data: { skipped: true, reason: 'not_found' } };
          }
          if (checkRes.ok) {
            const current = await checkRes.json().catch(() => null);
            const currentStatus = String(current?.status || '').trim().toUpperCase();
            if (
              currentStatus === 'EM_ANDAMENTO' ||
              currentStatus === 'CONCLUIDA' ||
              currentStatus === 'EM_REVISAO' ||
              currentStatus === 'APROVADA' ||
              currentStatus === 'CANCELADA'
            ) {
              return { success: true, data: current };
            }
          }
        } catch {}

        throw new Error(
          serverMsg || 'Não foi possível registrar o início da inspeção no servidor.'
        );
      }

      const data = await response.json().catch(() => ({}));
      return { success: true, data };
    }

    // 2. SALVAR RESPOSTA INDIVIDUAL -> PUT /api/v1/inspecoes/{id}/respostas (+ NaoConformidade se aplicável)
    if (record.event_type === 'SAVE_ANSWER') {
      const localInspId = payload.inspectionId || record.entity_id;
      const serverInspId = parseServerInspectionId(localInspId);
      const snapshot = await fetchInspectionSnapshot(serverInspId);
      const snapshotItemId = await resolveSnapshotItemId(localInspId, payload.itemId, snapshot);

      const saveRes = await fetchWithAuth(
        `/api/v1/inspecoes/${serverInspId}/respostas`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            snapshotItemId,
            valor: String(payload.value ?? ''),
            observacao: payload.observation ? String(payload.observation) : null,
          }),
        }
      );

      let savedAnswer = saveRes.ok ? await saveRes.json().catch(() => null) : null;
      if (!saveRes.ok) {
        // Uma retentativa pode encontrar a inspeção já concluída. Confirma os dados
        // gravados antes de considerar esse evento entregue.
        if (saveRes.status === 400 || saveRes.status === 409) {
          const currentRes = await fetchWithAuth(`/api/v1/inspecoes/${serverInspId}`, { method: 'GET' });
          const current = currentRes.ok ? await currentRes.json() : null;
          if (current?.status === 'CONCLUIDA' && current.revisaoAprovada !== false) {
            const answersRes = await fetchWithAuth(`/api/v1/inspecoes/${serverInspId}/respostas`, { method: 'GET' });
            const answers = answersRes.ok ? await answersRes.json() : null;
            if (Array.isArray(answers)) savedAnswer = answers.find((answer) =>
              answer.snapshotItemId === snapshotItemId && answer.valor === String(payload.value ?? '') &&
              (answer.observacao || null) === (payload.observation ? String(payload.observation) : null));
          }
        }
        if (!savedAnswer) throw new Error(`Não foi possível sincronizar a resposta (HTTP ${saveRes.status}). O envio permanece na fila.`);
      }

      if (payload.isNonConform) {
        try {
          const ncListRes = await fetchWithAuth(
            `/api/v1/nao-conformidades/inspecao/${serverInspId}`,
            { method: 'GET' }
          );
          const existingNcs: any[] = ncListRes.ok ? await ncListRes.json() : [];
          const descricaoNc = (
            payload.observation || 'Não conformidade identificada durante a inspeção.'
          ).trim();

          const alreadyExists = existingNcs.some(
            (nc) =>
              (savedAnswer?.id != null && nc.resposta?.id === savedAnswer.id) ||
              (nc.descricao && nc.descricao.trim() === descricaoNc)
          );

          if (!alreadyExists) {
            await fetchWithAuth(`/api/v1/nao-conformidades`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                criticidade: mapCriticalityToApi(payload.criticality),
                descricao: descricaoNc,
                inspecaoId: serverInspId,
                respostaId: savedAnswer?.id ?? null,
              }),
            });
          }
        } catch {}
      }

      return { success: true, data: savedAnswer };
    }

    // 3. UPLOAD DE EVIDÊNCIA FOTOGRÁFICA -> POST /api/v1/inspecoes/{inspecaoId}/fotos?snapshotItemId=...
    if (record.event_type === 'ATTACH_EVIDENCE') {
      const localInspId = payload.inspectionId || record.entity_id;
      const serverInspId = parseServerInspectionId(localInspId);
      const fileUri: string = payload.fileUri || '';
      if (!fileUri) throw new Error('A foto local não foi encontrada. Capture a evidência novamente.');
      const snapshot = await fetchInspectionSnapshot(serverInspId);
      const snapshotItemId = payload.itemId
        ? await resolveSnapshotItemId(localInspId, payload.itemId, snapshot)
        : null;
      await saveInspectionSnapshot(localInspId, snapshot);

      const filename = `evidencia_${record.entity_id}.jpg`;

      const formData = new FormData();
      if (snapshotItemId != null) formData.append('snapshotItemId', String(snapshotItemId));

      if (Platform.OS === 'web' || fileUri.startsWith('data:')) {
        try {
          const blobRes = await fetch(fileUri);
          if (!blobRes.ok) throw new Error('Foto local indisponível');
          const blob = await blobRes.blob();
          if (!blob.size || !blob.type.startsWith('image/')) throw new Error('Foto inválida');
          if (blob.size > 10 * 1024 * 1024) throw new Error('A foto excede 10 MB. Capture uma nova foto.');
          formData.append('arquivo', blob, filename);
        } catch (error) {
          throw new Error(`Não foi possível ler a foto local. ${error instanceof Error ? error.message : 'Capture a evidência novamente.'}`);
        }
      } else {
        const localFile = new File(fileUri);
        if (!localFile.exists) {
          throw new Error('Arquivo da foto não encontrado no dispositivo.');
        }
        if (localFile.size > 10 * 1024 * 1024) throw new Error('A foto excede 10 MB. Capture uma nova foto.');
        // No Expo SDK 58 (expo/fetch convertFormData), partes de arquivo precisam expor bytes() ou Blob
        formData.append(
          'arquivo',
          {
            name: filename,
            type: localFile.type || 'image/jpeg',
            bytes: () => localFile.bytes(),
          } as any
        );
      }

      const response = await fetchWithAuth(`/api/v1/inspecoes/${serverInspId}/fotos`, {
        method: 'POST',
        body: formData,
      }, 60_000).catch((error) => {
        if (error.name === 'AbortError') {
          throw new Error('O envio da foto excedeu 60 segundos. A foto permanece na fila para nova tentativa.');
        }
        throw error;
      });

      if (!response.ok) {
        if (response.status === 413) throw new Error('A foto excede o limite de upload do servidor. Reduza a foto e tente novamente.');
        throw new Error(`Não foi possível enviar a foto de evidência (HTTP ${response.status}). O envio permanece na fila.`);
      }

      const data = await response.json().catch(() => ({}));
      return { success: true, data };
    }

    // 4. CONCLUSÃO DE INSPEÇÃO -> Upsert respostas + POST /concluir + POST /sincronizacao/sincronizar (idempotente)
    if (record.event_type === 'COMPLETE_INSPECTION') {
      const localInspId = payload.inspectionId || record.entity_id;
      if (await hasPendingEvidence(localInspId)) {
        throw new Error('A conclusão aguarda o envio das fotos de evidência. Tente sincronizar novamente.');
      }
      const serverInspId = parseServerInspectionId(localInspId);
      const localInspection = await getInspectionById(localInspId);
      const answers = await getAnswersForInspection(localInspId);

      const snapshot = await fetchInspectionSnapshot(serverInspId);
      const respostas = await Promise.all(answers.map(async (answer) => ({
        snapshotItemId: await resolveSnapshotItemId(localInspId, answer.item_id, snapshot),
        valor: String(answer.value ?? ''),
        observacao: answer.observation ? String(answer.observation) : null,
      })));
      if (!snapshot.length || snapshot.some((item) => item.obrigatorio &&
        !respostas.some((answer) => answer.snapshotItemId === item.id && answer.valor.trim()))) {
        throw new Error('O checklist está incompleto. Confira os itens obrigatórios antes de concluir.');
      }
      // A resposta de /concluir pode ter se perdido depois de o servidor concluir.
      const currentRes = await fetchWithAuth(`/api/v1/inspecoes/${serverInspId}`, { method: 'GET' });
      if (!currentRes.ok) throw new Error('Não foi possível conferir o estado da inspeção. Tente novamente.');
      const current = await currentRes.json();
      if (current.status === 'CONCLUIDA' && current.revisaoAprovada !== false) {
        const savedRes = await fetchWithAuth(`/api/v1/inspecoes/${serverInspId}/respostas`, { method: 'GET' });
        const saved = savedRes.ok ? await savedRes.json() : null;
        if (Array.isArray(saved) && respostas.every((answer) => saved.some((stored) =>
          stored.snapshotItemId === answer.snapshotItemId && stored.valor === answer.valor &&
          (stored.observacao || null) === answer.observacao))) {
          return { success: true };
        }
        throw new Error('A inspeção está concluída, mas as respostas locais não foram confirmadas no servidor.');
      }
      // Reenvio por PUT preserva a resposta existente e não cria duplicatas.
      for (const answer of respostas) {
        const saved = await fetchWithAuth(`/api/v1/inspecoes/${serverInspId}/respostas`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(answer),
        });
        if (!saved.ok) throw new Error(`Não foi possível salvar a resposta (HTTP ${saved.status}). O envio permanece na fila.`);
      }

      // Valida pendências e limpa eventual reprovação anterior no servidor
      const concluirRes = await fetchWithAuth(
        `/api/v1/inspecoes/${serverInspId}/concluir`,
        { method: 'POST' }
      );

      if (!concluirRes.ok) {
        const errBody = await concluirRes.json().catch(() => null);
        const serverMsg = errBody?.mensagem || errBody?.message;
        throw new Error(serverMsg || `Não foi possível concluir a inspeção (HTTP ${concluirRes.status}). O envio permanece na fila.`);
      }

      const userSession = await loadSessionTokens();
      const tecnicoId = /^\d+$/.test(String(userSession?.id || ''))
        ? Number(userSession!.id)
        : Number(localInspection?.assigned_tech_id || 0);

      const rawDate = payload.completedAt || new Date().toISOString();
      const dataDispositivo = rawDate.slice(0, 19);

      const gpsSuffix =
        payload.latitude && payload.longitude
          ? ` (GPS conclusão: ${Number(payload.latitude).toFixed(5)}, ${Number(
              payload.longitude
            ).toFixed(5)})`
          : '';

      const observacoesGerais = `${
        localInspection?.notes || 'Inspeção concluída via aplicativo mobile.'
      }${gpsSuffix}`.slice(0, 250);

      // Registra dataDispositivo e chave de idempotência sem duplicar respostas (respostas já salvas via PUT)
      const syncRes = await fetchWithAuth(`/api/v1/sincronizacao/sincronizar`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Idempotency-Key': record.id,
        },
        body: JSON.stringify({
          inspecaoId: serverInspId,
          tecnicoId,
          dataDispositivo,
          observacoesGerais,
          respostas: [],
        }),
      });

      if (!syncRes.ok) {
        throw new Error(`Não foi possível registrar a conclusão (HTTP ${syncRes.status}). O envio permanece na fila.`);
      }
      return { success: true };
    }

    return { success: true };
  } catch (error: any) {
    if (
      error.name === 'AbortError' ||
      error.message?.includes('Network') ||
      error.message?.includes('Failed to fetch')
    ) {
      console.log(
        `[API OFFLINE] Evento ${record.id} mantido na fila local: ${error.message}`
      );
      throw new Error(
        'Sem conexão com o servidor. O item permanece na fila local.'
      );
    }
    throw error;
  }
}
