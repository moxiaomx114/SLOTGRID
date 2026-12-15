import type { EventSubscription, LiveReminderCapabilities, LiveScheduleActionEvent, PinnedRequest, PinnedResponse, SlotgridCredentials } from './index';

export async function openSlotgrid(_credentials?: SlotgridCredentials | null): Promise<void> {
  throw new Error('内置时隙协议工作台仅在 Android 安装包中提供。');
}

export async function pinnedRequest(_request: PinnedRequest): Promise<PinnedResponse> {
  throw new Error('Certificate-pinned LAN sync is available in the Android development build.');
}

export async function getLiveReminderCapabilitiesAsync(): Promise<LiveReminderCapabilities> {
  return { notificationsGranted: false, canPostPromoted: false, overlayGranted: false, sdkInt: 0, liveActive: false, overlayActive: false };
}

export async function updateLiveScheduleAsync(_payload: object): Promise<void> {}
export async function stopLiveScheduleAsync(): Promise<void> {}
export async function setAppForegroundAsync(_inForeground: boolean): Promise<void> {}
export async function openOverlayPermissionSettingsAsync(): Promise<void> {}
export async function openPromotedNotificationSettingsAsync(): Promise<void> {}
export function addLiveScheduleActionListener(_listener: (event: LiveScheduleActionEvent) => void): EventSubscription {
  return { remove: () => undefined };
}
