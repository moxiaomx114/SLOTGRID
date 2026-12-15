/**
 * Android / iOS 本机离线定时提醒桥接（零云端推送，依赖本机 expo-notifications）
 * 所有原生模块调用均延迟加载且受 try/catch 保护，保证离线、未授权与测试环境零崩溃。
 */

import { Platform } from 'react-native';

import type { OfflineReminder } from '../domain/reminders-v2';

const CHANNEL_ID = 'slotgrid-reminders';
const IDENTIFIER_PREFIX = 'slotgrid-rem-';

export type ReminderSyncResult = {
  scheduledCount: number;
  skippedReason?: string;
};

type ExpoNotificationsModule = typeof import('expo-notifications');

let notificationsModule: ExpoNotificationsModule | null | undefined;
let handlerConfigured = false;

function getNotificationsModule(): ExpoNotificationsModule | null {
  if (notificationsModule !== undefined) return notificationsModule;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    notificationsModule = require('expo-notifications') as ExpoNotificationsModule;
  } catch {
    notificationsModule = null;
  }
  return notificationsModule;
}

export async function syncOfflineRemindersToDevice(
  reminders: readonly OfflineReminder[],
  enabled: boolean,
): Promise<ReminderSyncResult> {
  if (Platform.OS === 'web') {
    return { scheduledCount: 0, skippedReason: 'Web 预览不注册系统定时通知。' };
  }
  const Notifications = getNotificationsModule();
  if (!Notifications) {
    return { scheduledCount: 0, skippedReason: '当前运行时未装载通知模块。' };
  }
  try {
    if (!handlerConfigured) {
      Notifications.setNotificationHandler({
        handleNotification: async () => ({
          shouldShowBanner: true,
          shouldShowList: true,
          shouldPlaySound: true,
          shouldSetBadge: false,
        }),
      });
      handlerConfigured = true;
    }

    if (Platform.OS === 'android') {
      await Notifications.setNotificationChannelAsync(CHANNEL_ID, {
        name: '时隙协议行程与 DDL 提醒',
        importance: Notifications.AndroidImportance.HIGH,
        vibrationPattern: [0, 120, 80, 120],
        lightColor: '#FFFA00',
      });
    }

    const existing = await Notifications.getAllScheduledNotificationsAsync();
    for (const item of existing) {
      if (item.identifier.startsWith(IDENTIFIER_PREFIX)) {
        await Notifications.cancelScheduledNotificationAsync(item.identifier);
      }
    }

    if (!enabled) {
      return { scheduledCount: 0, skippedReason: '已关闭课程与行程提醒开关。' };
    }

    const permissions = await Notifications.getPermissionsAsync();
    if (!permissions.granted) {
      return { scheduledCount: 0, skippedReason: '尚未授予系统通知权限。' };
    }

    let scheduledCount = 0;
    const nowMs = Date.now();
    for (const reminder of reminders.slice(0, 24)) {
      const triggerDate = new Date(reminder.triggerAtIso);
      if (Number.isNaN(triggerDate.getTime()) || triggerDate.getTime() <= nowMs + 5_000) continue;
      await Notifications.scheduleNotificationAsync({
        identifier: `${IDENTIFIER_PREFIX}${reminder.id}`,
        content: {
          title: reminder.title,
          body: reminder.body,
          data: { kind: reminder.kind, targetId: reminder.targetId },
          ...(Platform.OS === 'android' ? { channelId: CHANNEL_ID } : {}),
        },
        trigger: {
          type: Notifications.SchedulableTriggerInputTypes.DATE,
          date: triggerDate,
          ...(Platform.OS === 'android' ? { channelId: CHANNEL_ID } : {}),
        },
      });
      scheduledCount += 1;
    }
    return { scheduledCount };
  } catch (error) {
    return {
      scheduledCount: 0,
      skippedReason: error instanceof Error ? error.message : '本机定时提醒同步失败。',
    };
  }
}
