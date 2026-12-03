import React, { useState, useEffect } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  Alert,
  RefreshControl,
} from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import { Ionicons } from '@expo/vector-icons';
import { colors } from '../../theme';
import { Badge } from '../../components/Badge';
import { OutboxRecord } from '../../types';
import {
  getInspectionsReadyToUpload,
  getSyncStats,
  OutboxInspectionSummary,
} from '../../database';
import { processOutboxQueue, pullServerData, getSyncMetadata, SyncMetadata } from '../../sync';

function summarizePendingSteps(events: OutboxRecord[], inspStatus: string): string {
  if (events.length === 0) {
    return inspStatus === 'COMPLETED'
      ? 'Inspeção concluída localmente aguardando envio.'
      : 'Alterações locais aguardando envio.';
  }

  let hasStart = false;
  let answerCount = 0;
  let photoCount = 0;
  let hasComplete = false;

  for (const ev of events) {
    if (ev.event_type === 'START_INSPECTION') hasStart = true;
    else if (ev.event_type === 'SAVE_ANSWER') answerCount++;
    else if (ev.event_type === 'ATTACH_EVIDENCE') photoCount++;
    else if (ev.event_type === 'COMPLETE_INSPECTION') hasComplete = true;
  }

  const parts: string[] = [];
  if (hasStart) parts.push('Início');
  if (answerCount > 0) parts.push(`${answerCount} resposta(s)`);
  if (photoCount > 0) parts.push(`${photoCount} foto(s)`);
  if (hasComplete) parts.push('Conclusão');
  return parts.length > 0 ? `Fila: ${parts.join(' • ')}` : `${events.length} pendência(s)`;
}

function formatOutboxStatusLabel(status: OutboxInspectionSummary['status']): string {
  if (status === 'ERROR') return 'Falha no Envio';
  if (status === 'SYNCING') return 'Enviando';
  return 'Pronta p/ Subir';
}

interface SyncOutboxScreenProps {
  onSyncCompleted?: () => void;
  refreshTrigger?: number;
}

export const SyncOutboxScreen: React.FC<SyncOutboxScreenProps> = ({
  onSyncCompleted,
  refreshTrigger = 0,
}) => {
  const [readyInspections, setReadyInspections] = useState<OutboxInspectionSummary[]>([]);
  const [stats, setStats] = useState({ pending: 0, synced: 0, error: 0 });
  const [syncMeta, setSyncMeta] = useState<SyncMetadata>({
    last_sync_at: null,
    last_sync_result: null,
    last_sync_message: null,
  });
  const [isOnline, setIsOnline] = useState(true);
  const [isSyncing, setIsSyncing] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const loadOutboxData = async () => {
    try {
      const net = await NetInfo.fetch();
      setIsOnline(Boolean(net.isConnected));

      const [readyList, st, meta] = await Promise.all([
        getInspectionsReadyToUpload(),
        getSyncStats(),
        getSyncMetadata(),
      ]);

      setReadyInspections(readyList);
      setStats(st);
      setSyncMeta(meta);
    } catch (err) {
      console.log('Erro ao carregar outbox:', err);
    }
  };

  useEffect(() => {
    loadOutboxData();
  }, [refreshTrigger]);

  useEffect(() => {
    const unsubscribe = NetInfo.addEventListener((state) => {
      setIsOnline(Boolean(state.isConnected));
    });
    return () => unsubscribe();
  }, []);

  const handleSyncNow = async () => {
    try {
      setIsSyncing(true);
      const res = await processOutboxQueue();

      await loadOutboxData();
      if (onSyncCompleted) onSyncCompleted();

      if (!res.isOnline) {
        Alert.alert(
          'Sem Conexão',
          'O dispositivo está desconectado da internet. Seus dados continuam gravados com total segurança no SQLite local.'
        );
      } else if (res.total === 0) {
        Alert.alert(
          'Sincronização Atualizada',
          `Fila Outbox vazia. Dados sincronizados com a API (${res.pulledInspections ?? 0} inspeção(ões) no servidor).`
        );
      } else {
        Alert.alert(
          'Sincronização Concluída',
          `Eventos enviados: ${res.total}\nSucessos: ${res.synced}\nFalhas: ${res.failed}\nInspeções sincronizadas da API: ${res.pulledInspections ?? 0}`
        );
      }
    } catch (err: any) {
      Alert.alert('Erro de Sincronização', err.message);
    } finally {
      setIsSyncing(false);
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    await pullServerData();
    await loadOutboxData();
    if (onSyncCompleted) onSyncCompleted();
    setRefreshing(false);
  };

  return (
    <ScrollView
      style={styles.container}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={handleRefresh} />}
    >
      <View style={styles.content}>
        <Text style={styles.title}>Central de Sincronização</Text>
        <Text style={styles.subtitle}>Fila Outbox e Tolerância a Falhas Offline</Text>

        {/* Network Status Banner */}
        <View
          style={[
            styles.netBanner,
            isOnline ? styles.netBannerOnline : styles.netBannerOffline,
          ]}
        >
          <Ionicons
            name={isOnline ? 'cloud-done-outline' : 'cloud-offline-outline'}
            size={22}
            color={isOnline ? colors.success : colors.danger}
          />
          <View style={{ flex: 1 }}>
            <Text
              style={[
                styles.netTitle,
                { color: isOnline ? colors.success : colors.danger },
              ]}
            >
              {isOnline ? 'Conexão de Rede Disponível' : 'Modo 100% Offline Ativo'}
            </Text>
            <Text style={styles.netDesc}>
              {isOnline
                ? 'Comunicação habilitada com a API central.'
                : 'Trabalhe normalmente. As ações serão salvas no SQLite.'}
            </Text>
          </View>
        </View>

        {/* Last Synchronization Metadata Card (RN-072 / PBI-054) */}
        <View style={styles.lastSyncCard}>
          <View style={styles.lastSyncHeader}>
            <View style={styles.lastSyncTitleRow}>
              <Ionicons name="time-outline" size={18} color={colors.primary} />
              <Text style={styles.lastSyncTitle}>Última Sincronização</Text>
            </View>
            {syncMeta.last_sync_result && (
              <Badge
                label={
                  syncMeta.last_sync_result === 'SUCCESS'
                    ? 'SUCESSO'
                    : syncMeta.last_sync_result === 'PARTIAL'
                    ? 'PARCIAL'
                    : 'FALHA'
                }
                type={
                  syncMeta.last_sync_result === 'SUCCESS'
                    ? 'SYNCED'
                    : syncMeta.last_sync_result === 'PARTIAL'
                    ? 'PENDING'
                    : 'ERROR'
                }
              />
            )}
          </View>
          <Text style={styles.lastSyncTime}>
            {syncMeta.last_sync_at
              ? new Date(syncMeta.last_sync_at).toLocaleString('pt-BR')
              : 'Nenhuma sincronização completa registrada nesta sessão'}
          </Text>
          {syncMeta.last_sync_message && (
            <Text style={styles.lastSyncDesc}>{syncMeta.last_sync_message}</Text>
          )}
        </View>

        {/* Outbox Metrics */}
        <View style={styles.statsRow}>
          <View style={[styles.statBox, { borderLeftColor: colors.warning }]}>
            <Text style={styles.statLabel}>PENDENTES</Text>
            <Text style={styles.statNum}>{stats.pending}</Text>
            <Text style={styles.statSub}>Aguardando envio</Text>
          </View>

          <View style={[styles.statBox, { borderLeftColor: colors.success }]}>
            <Text style={styles.statLabel}>CONFIRMADOS</Text>
            <Text style={styles.statNum}>{stats.synced}</Text>
            <Text style={styles.statSub}>Idempotentes</Text>
          </View>

          <View style={[styles.statBox, { borderLeftColor: colors.danger }]}>
            <Text style={styles.statLabel}>FALHAS</Text>
            <Text style={styles.statNum}>{stats.error}</Text>
            <Text style={styles.statSub}>Retentativas</Text>
          </View>
        </View>

        {/* Sync Button */}
        <TouchableOpacity
          style={[styles.syncBtn, isSyncing && styles.syncBtnDisabled]}
          onPress={handleSyncNow}
          disabled={isSyncing}
          activeOpacity={0.8}
        >
          {isSyncing ? (
            <ActivityIndicator color="#FFFFFF" />
          ) : (
            <>
              <Ionicons name="refresh" size={20} color="#FFFFFF" />
              <Text style={styles.syncBtnText}>Sincronizar Fila Agora</Text>
            </>
          )}
        </TouchableOpacity>

        {/* Ready-to-Upload Inspections List */}
        <View style={styles.historySection}>
          <Text style={styles.historyTitle}>Inspeções Prontas para Subir</Text>

          {readyInspections.length === 0 ? (
            <View style={styles.emptyCard}>
              <Ionicons name="checkmark-done-circle-outline" size={36} color={colors.success} />
              <Text style={styles.emptyText}>
                Nenhuma inspeção aguardando envio. Tudo sincronizado com a AWS.
              </Text>
            </View>
          ) : (
            readyInspections.map((item) => (
              <View key={item.inspection.id} style={styles.recordCard}>
                <View style={styles.recordHeader}>
                  <Text style={styles.recordProject} numberOfLines={1}>
                    {item.inspection.code} • {item.inspection.title}
                  </Text>
                  <Badge
                    label={formatOutboxStatusLabel(item.status)}
                    type={item.status}
                  />
                </View>

                <Text style={styles.recordClient} numberOfLines={1}>
                  {item.inspection.client_name} • {item.inspection.location_name}
                </Text>

                <Text style={styles.recordSteps}>
                  {summarizePendingSteps(item.pendingEvents, item.inspection.status)}
                </Text>

                {item.latestError && (
                  <Text style={styles.recordError}>
                    Erro:{' '}
                    {item.latestError
                      .replace(/\s*\(HTTP\s*\d+\)/gi, '')
                      .replace(/Servidor retornou HTTP\s*\d+\s*/gi, 'Não foi possível ')
                      .trim()}
                  </Text>
                )}

                <View style={styles.recordFooter}>
                  <Text style={styles.recordDate}>
                    {new Date(item.latestAt).toLocaleTimeString()}
                  </Text>
                  <Text style={styles.recordAttempts}>
                    Tentativas: {item.totalAttempts}
                  </Text>
                </View>
              </View>
            ))
          )}
        </View>
      </View>
    </ScrollView>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.background,
  },
  content: {
    padding: 16,
    paddingBottom: 40,
  },
  title: {
    fontSize: 20,
    fontWeight: '800',
    color: colors.text,
  },
  subtitle: {
    fontSize: 13,
    color: colors.textSecondary,
    marginBottom: 16,
  },
  netBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 12,
    borderRadius: 8,
    borderWidth: 1,
    gap: 12,
    marginBottom: 16,
  },
  netBannerOnline: {
    backgroundColor: colors.successLight,
    borderColor: '#A7F3D0',
  },
  netBannerOffline: {
    backgroundColor: colors.dangerLight,
    borderColor: '#FECACA',
  },
  netTitle: {
    fontSize: 13,
    fontWeight: '700',
  },
  netDesc: {
    fontSize: 11,
    color: colors.textSecondary,
    marginTop: 1,
  },
  lastSyncCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 8,
    padding: 12,
    borderWidth: 1,
    borderColor: colors.border,
    marginBottom: 16,
  },
  lastSyncHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 4,
  },
  lastSyncTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  lastSyncTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.text,
  },
  lastSyncTime: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.primary,
    fontFamily: 'monospace',
    marginTop: 2,
  },
  lastSyncDesc: {
    fontSize: 11,
    color: colors.textSecondary,
    marginTop: 4,
  },
  statsRow: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: 16,
  },
  statBox: {
    flex: 1,
    backgroundColor: '#FFFFFF',
    borderRadius: 8,
    padding: 10,
    borderWidth: 1,
    borderColor: colors.border,
    borderLeftWidth: 3,
  },
  statLabel: {
    fontSize: 9,
    fontWeight: '700',
    color: colors.textSecondary,
    letterSpacing: 0.5,
  },
  statNum: {
    fontSize: 20,
    fontWeight: '800',
    color: colors.text,
    marginVertical: 2,
  },
  statSub: {
    fontSize: 10,
    color: colors.textMuted,
  },
  syncBtn: {
    flexDirection: 'row',
    backgroundColor: colors.primary,
    borderRadius: 8,
    paddingVertical: 14,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    marginBottom: 24,
  },
  syncBtnDisabled: {
    backgroundColor: colors.textMuted,
  },
  syncBtnText: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '700',
  },
  historySection: {
    gap: 10,
  },
  historyTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: colors.text,
    marginBottom: 4,
  },
  emptyCard: {
    backgroundColor: '#FFFFFF',
    padding: 24,
    borderRadius: 8,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: colors.border,
  },
  emptyText: {
    color: colors.textSecondary,
    fontSize: 12,
    marginTop: 6,
  },
  recordCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 8,
    padding: 12,
    borderWidth: 1,
    borderColor: colors.border,
  },
  recordHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 4,
  },
  recordType: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.text,
    fontFamily: 'monospace',
  },
  recordProject: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.text,
    flex: 1,
    marginRight: 8,
  },
  recordClient: {
    fontSize: 11,
    color: colors.textSecondary,
    marginBottom: 4,
  },
  recordSteps: {
    fontSize: 11,
    fontWeight: '600',
    color: colors.primaryDark,
  },
  recordId: {
    fontSize: 11,
    color: colors.textSecondary,
    fontFamily: 'monospace',
  },
  recordError: {
    fontSize: 11,
    color: colors.danger,
    marginTop: 4,
  },
  recordFooter: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 8,
    borderTopWidth: 1,
    borderTopColor: colors.borderLight,
    paddingTop: 6,
  },
  recordDate: {
    fontSize: 10,
    color: colors.textMuted,
  },
  recordAttempts: {
    fontSize: 10,
    color: colors.textMuted,
  },
});

