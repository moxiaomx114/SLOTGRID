import { useCallback, useState } from 'react';
import { router, useFocusEffect } from 'expo-router';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import { listConflicts, type ConflictRecord } from '@/src/data/repository';
import { useAppState, useThemeTokens } from '@/src/state/app-state';
import { Card, PageTitle, PrimaryButton, SecondaryButton, SectionHeading } from '@/src/ui/primitives';
import { AppCommandHeader } from '@/src/ui/endfield-primitives';
import type { SyncV2Conflict } from '@/src/domain/contracts';

export default function ConflictsScreen() {
  const { resolveConflict, resolveConflictV2, listConflictsV2, syncError } = useAppState();
  const theme = useThemeTokens();
  const [conflicts, setConflicts] = useState<ConflictRecord[]>([]);
  const [v2Conflicts, setV2Conflicts] = useState<SyncV2Conflict[]>([]);
  const [mergedJson, setMergedJson] = useState<Record<string, string>>({});
  const [workingId, setWorkingId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const [legacy, v2] = await Promise.all([listConflicts(), listConflictsV2()]);
    setConflicts(legacy);
    setV2Conflicts(v2);
    setMergedJson((current) => Object.fromEntries(v2.map((item) => [item.conflictId,
      current[item.conflictId] ?? JSON.stringify(item.currentPayload ?? {}, null, 2)])));
  }, [listConflictsV2]);
  useFocusEffect(useCallback(() => { void refresh().catch((error) => setMessage(error.message)); }, [refresh]));

  async function choose(conflict: ConflictRecord, choice: 'local' | 'desktop') {
    setWorkingId(conflict.conflict_id);
    setMessage(null);
    try {
      await resolveConflict(conflict.conflict_id, choice);
      await refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '保存选择失败。');
    } finally {
      setWorkingId(null);
    }
  }

  async function chooseV2(conflict: SyncV2Conflict, choice: 'keep_current' | 'apply_incoming' | 'use_merged') {
    setWorkingId(conflict.conflictId);
    setMessage(null);
    try {
      const body: { expectedRevision: number; choice: typeof choice; mergedPayload?: unknown } = {
        expectedRevision: conflict.currentRevision, choice,
      };
      if (choice === 'use_merged') {
        try { body.mergedPayload = JSON.parse(mergedJson[conflict.conflictId] ?? ''); }
        catch { throw new Error('合并内容不是合法 JSON，请检查后再提交。'); }
      }
      await resolveConflictV2(conflict.conflictId, body);
      await refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '保存选择失败。');
      await refresh().catch(() => undefined);
    } finally {
      setWorkingId(null);
    }
  }

  return (
    <View style={[styles.screen, { backgroundColor: theme.paper }]}><AppCommandHeader index="04" module="SYNC" title="同步冲突" />
    <ScrollView contentContainerStyle={[styles.content, { backgroundColor: theme.paper }]}>
      <View style={styles.topRow}>
          <Pressable accessibilityRole="button" onPress={() => router.back()} style={styles.back}>
          <Text style={[styles.backText, { color: theme.ink }]}>返回</Text>
        </Pressable>
      </View>
      <PageTitle eyebrow="需要你选择" title="处理同步冲突" detail="选择要保留的完整版本。其他记录会继续同步。" />
      {message || syncError ? <Text accessibilityLiveRegion="polite" style={[styles.error, { color: theme.danger }]}>{message ?? syncError}</Text> : null}
      {conflicts.length === 0 && v2Conflicts.length === 0 ? (
        <Card><SectionHeading title="目前没有待处理冲突" detail="本机保存的修改会在连接电脑后继续同步。" /></Card>
      ) : v2Conflicts.map((conflict) => (
        <Card key={conflict.conflictId}>
          <SectionHeading title={`${entityLabel(conflict.entityType)} · ${conflict.entityId}`} detail={`当前 revision ${conflict.currentRevision} · 设备 ${conflict.actorDeviceId ?? '未知'} · 传入版本${conflict.incomingDeleted ? '已删除' : '未删除'}`} />
          <View style={styles.versions}>
            <Version title="当前内容" snapshot={asSnapshot(conflict.currentPayload)} deleted={conflict.currentDeleted === true} theme={theme} />
            <Version title="传入内容" snapshot={asSnapshot(conflict.incomingPayload)} deleted={conflict.incomingDeleted} theme={theme} />
          </View>
          <TextInput multiline value={mergedJson[conflict.conflictId] ?? ''} onChangeText={(value) => setMergedJson((current) => ({ ...current, [conflict.conflictId]: value }))} style={[styles.mergedInput, { color: theme.ink, backgroundColor: theme.surfaceAlt, borderColor: theme.line }]} />
          <View style={styles.buttons}>
            <View style={styles.button}><PrimaryButton title={workingId === conflict.conflictId ? '正在保存…' : '保留当前内容'} onPress={() => void chooseV2(conflict, 'keep_current')} disabled={workingId !== null} /></View>
            <View style={styles.button}><SecondaryButton title="采用传入内容" onPress={() => void chooseV2(conflict, 'apply_incoming')} /></View>
            <View style={styles.button}><SecondaryButton title="提交人工合并 JSON" onPress={() => void chooseV2(conflict, 'use_merged')} /></View>
          </View>
        </Card>
      ))}
      {conflicts.map((conflict) => (
        <Card key={conflict.conflict_id}>
          <SectionHeading title={entityLabel(conflict.entity_type)} detail={conflict.reason} />
          <View style={styles.versions}>
            <Version title="手机版本" snapshot={conflict.local_snapshot} deleted={conflict.local_deleted} theme={theme} />
            <Version title="电脑版本" snapshot={conflict.remote_snapshot} deleted={conflict.remote_deleted} theme={theme} />
          </View>
          <View style={styles.buttons}>
            <View style={styles.button}><PrimaryButton title={workingId === conflict.conflict_id ? '正在保存…' : '保留手机版本'} onPress={() => void choose(conflict, 'local')} disabled={workingId !== null} /></View>
            <View style={styles.button}><SecondaryButton title="保留电脑版本" onPress={() => void choose(conflict, 'desktop')} /></View>
          </View>
        </Card>
      ))}
    </ScrollView></View>
  );
}

function Version({ title, snapshot, deleted, theme }: { title: string; snapshot: Record<string, unknown> | null; deleted: boolean; theme: ReturnType<typeof useThemeTokens> }) {
  const lines = snapshot ? Object.entries(snapshot).slice(0, 6).map(([key, value]) =>
    `${keyLabel(key)}  ${formatValue(value)}`) : [];
  return (
    <View style={[styles.version, { backgroundColor: theme.surfaceAlt, borderColor: theme.line }]}>
      <Text selectable style={[styles.versionTitle, { color: theme.ink }]}>{title}{deleted ? ' · 已删除' : ''}</Text>
      {lines.length ? lines.map((line) => <Text key={line} selectable style={[styles.versionLine, { color: theme.muted }]}>{line}</Text>)
        : <Text selectable style={[styles.versionLine, { color: theme.muted }]}>{deleted ? '选择后会保持删除状态' : '该版本尚无数据'}</Text>}
    </View>
  );
}

function entityLabel(type: string): string {
  return ({ profile: '课间偏好', trip: '行程', trip_event: '行程记录', study_task: '学习任务',
    pending: '延期事项', schedule: '课程表', schedule_override: '日期调整' } as Record<string, string>)[type]
    ?? '个人数据';
}

function keyLabel(key: string): string {
  return ({ label: '名称', place: '地点', service: '办理时长', queue: '排队时长',
    buffer: '提前量', time: '上课时间', goal: '上课地点', date: '日期', now: '当前时间' } as Record<string, string>)[key]
    ?? key;
}

function formatValue(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null) return '无';
  return JSON.stringify(value).slice(0, 70);
}

function asSnapshot(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

const styles = StyleSheet.create({
  screen: { flex: 1 }, content: { padding: 20, paddingBottom: 44, gap: 16, maxWidth: 720, width: '100%', alignSelf: 'center' },
  topRow: { flexDirection: 'row' },
  back: { paddingVertical: 6, paddingHorizontal: 4 },
  backText: { fontWeight: '700', fontSize: 14 },
  error: { fontSize: 13, lineHeight: 20 },
  versions: { gap: 10 },
  version: { borderWidth: 1, padding: 13, gap: 5 },
  versionTitle: { fontSize: 14, fontWeight: '700' },
  versionLine: { fontSize: 12, lineHeight: 17 },
  mergedInput: { minHeight: 150, borderWidth: 1, padding: 10, fontFamily: 'monospace', fontSize: 12 },
  buttons: { gap: 9 },
  button: { width: '100%' },
});
