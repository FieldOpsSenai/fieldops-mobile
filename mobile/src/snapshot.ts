import type { InspectionItem, InspectionSnapshotItem } from './types';

export function validateSnapshot(value: unknown): InspectionSnapshotItem[] {
  if (!Array.isArray(value) || value.some((item) =>
    !Number.isSafeInteger(item?.id) || item.id <= 0 ||
    !Number.isSafeInteger(item.itemOriginalId) || item.itemOriginalId <= 0 ||
    typeof item.itemDescricao !== 'string' || typeof item.tipoResposta !== 'string'
  ) || new Set(value.map((item) => item.id)).size !== value.length) {
    throw new Error('O checklist retornado pelo servidor é inválido.');
  }
  return value;
}

export function matchSnapshotItem(
  item: InspectionItem,
  snapshot: InspectionSnapshotItem[]
): InspectionSnapshotItem | undefined {
  if (item.snapshot_item_id != null) {
    return snapshot.find((entry) => entry.id === item.snapshot_item_id);
  }
  // A versão anterior já usava o ID do snapshot no sufixo -snap-.
  for (const prefix of [`${item.inspection_id}-snap-`, `${item.inspection_id}-snapshot-`]) {
    if (item.id.startsWith(prefix)) {
      const suffix = item.id.slice(prefix.length);
      return /^\d+$/.test(suffix) ? snapshot.find((entry) => entry.id === Number(suffix)) : undefined;
    }
  }
  // Migra somente o formato antigo conhecido, com a mesma pergunta. Nunca usa posição.
  const prefix = `${item.inspection_id}-item-`;
  const suffix = item.id.startsWith(prefix) ? item.id.slice(prefix.length) : '';
  const originalId = item.item_original_id ?? (/^\d+$/.test(suffix) ? Number(suffix) : null);
  const matches = snapshot.filter((entry) =>
    entry.itemOriginalId === originalId && entry.itemDescricao === item.title
  );
  return matches.length === 1 ? matches[0] : undefined;
}
