import { requireOptionalNativeModule, type EventSubscription as ExpoEventSubscription } from 'expo';
export type { EventSubscription } from 'expo';

export type PinnedRequest = {
  url: string;
  fingerprintSha256: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
};

export type PinnedResponse = {
  status: number;
  body: string;
  headers: Record<string, string>;
};

export type SlotgridCredentials = { baseUrl: string; fingerprintSha256: string; token: string };

export type LiveReminderCapabilities = {
  notificationsGranted: boolean;
  canPostPromoted: boolean;
  overlayGranted: boolean;
  sdkInt: number;
  liveActive: boolean;
  overlayActive: boolean;
};

export type LiveScheduleActionEvent = {
  action: string;
  targetPage?: string;
  eventId?: string;
};

type LanPinnedFetchNative = {
  request(requestJson: string): Promise<string>;
  openSlotgrid(credentialsJson: string | null): Promise<void>;
  getLiveReminderCapabilitiesAsync?(): Promise<LiveReminderCapabilities>;
  updateLiveScheduleAsync?(payloadJson: string): Promise<void>;
  stopLiveScheduleAsync?(): Promise<void>;
  setAppForegroundAsync?(inForeground: boolean): Promise<void>;
  openOverlayPermissionSettingsAsync?(): Promise<void>;
  openPromotedNotificationSettingsAsync?(): Promise<void>;
  addListener?(eventName: 'onLiveScheduleAction', listener: (event: LiveScheduleActionEvent) => void): ExpoEventSubscription;
};

let cachedNativeModule: LanPinnedFetchNative | null | undefined;

function getNativeModule(): LanPinnedFetchNative | null {
  if (cachedNativeModule === undefined) {
    cachedNativeModule = requireOptionalNativeModule<LanPinnedFetchNative>('LanPinnedFetch');
  }
  return cachedNativeModule;
}

export function isLanPinnedFetchAvailable(): boolean {
  return getNativeModule() !== null;
}

export async function getLiveReminderCapabilitiesAsync(): Promise<LiveReminderCapabilities> {
  const module = getNativeModule();
  if (!module?.getLiveReminderCapabilitiesAsync) {
    return {
      notificationsGranted: false,
      canPostPromoted: false,
      overlayGranted: false,
      sdkInt: 0,
      liveActive: false,
      overlayActive: false,
    };
  }
  return module.getLiveReminderCapabilitiesAsync();
}

export async function updateLiveScheduleAsync(payload: object): Promise<void> {
  const module = getNativeModule();
  if (module?.updateLiveScheduleAsync) await module.updateLiveScheduleAsync(JSON.stringify(payload));
}

export async function stopLiveScheduleAsync(): Promise<void> {
  const module = getNativeModule();
  if (module?.stopLiveScheduleAsync) await module.stopLiveScheduleAsync();
}

export async function setAppForegroundAsync(inForeground: boolean): Promise<void> {
  const module = getNativeModule();
  if (module?.setAppForegroundAsync) await module.setAppForegroundAsync(inForeground);
}

export async function openOverlayPermissionSettingsAsync(): Promise<void> {
  const module = getNativeModule();
  if (module?.openOverlayPermissionSettingsAsync) await module.openOverlayPermissionSettingsAsync();
}

export async function openPromotedNotificationSettingsAsync(): Promise<void> {
  const module = getNativeModule();
  if (module?.openPromotedNotificationSettingsAsync) await module.openPromotedNotificationSettingsAsync();
}

export function addLiveScheduleActionListener(
  listener: (event: LiveScheduleActionEvent) => void,
): ExpoEventSubscription {
  const module = getNativeModule();
  return module?.addListener
    ? module.addListener('onLiveScheduleAction', listener)
    : { remove: () => undefined };
}

export async function openSlotgrid(credentials?: SlotgridCredentials | null): Promise<void> {
  const module = getNativeModule();
  if (!module?.openSlotgrid) throw new Error('当前安装包未包含时隙协议工作台。');
  await module.openSlotgrid(credentials ? JSON.stringify({
    baseUrl: credentials.baseUrl,
    fingerprintSha256: credentials.fingerprintSha256,
    token: credentials.token,
  }) : null);
}

export async function pinnedRequest(request: PinnedRequest): Promise<PinnedResponse> {
  const nativeModule = getNativeModule();
  if (!nativeModule) {
    throw new Error('当前安装包未启用局域网证书指纹同步模块，离线行程规划仍可正常使用。');
  }
  const response = await nativeModule.request(JSON.stringify(request));
  return JSON.parse(response) as PinnedResponse;
}
