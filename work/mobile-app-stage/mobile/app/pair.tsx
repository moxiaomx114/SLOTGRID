import { useEffect, useRef, useState } from 'react';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { router } from 'expo-router';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import { useAppState, useThemeTokens } from '@/src/state/app-state';
import { Card, PageTitle, PrimaryButton, SecondaryButton, SectionHeading } from '@/src/ui/primitives';
import { AppCommandHeader } from '@/src/ui/endfield-primitives';
import { colors } from '@/src/ui/theme';

export default function PairScreen() {
  const { pair, prefsV2 } = useAppState();
  const allowLan = prefsV2.allowLanSync === true;
  const theme = useThemeTokens();
  const [permission, requestPermission] = useCameraPermissions();
  const [deviceName, setDeviceName] = useState('我的手机');
  const [scanned, setScanned] = useState(false);
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const controllerRef = useRef<AbortController | null>(null);

  useEffect(() => () => controllerRef.current?.abort(), []);

  async function onCodeScanned(value: string) {
    if (working || scanned) return;
    setScanned(true);
    setWorking(true);
    setMessage('等待你在电脑端确认配对…');
    const controller = new AbortController();
    controllerRef.current = controller;
    try {
      await pair(value, deviceName, controller.signal);
      router.replace('/(tabs)');
    } catch (error) {
      if (!controller.signal.aborted) {
        setMessage(error instanceof Error ? error.message : '配对未完成，请重试。');
        setScanned(false);
      }
    } finally {
      setWorking(false);
      controllerRef.current = null;
    }
  }

  return (
    <View style={[styles.screen, { backgroundColor: theme.paper }]}><AppCommandHeader index="04" module="PAIR" title="配对电脑" />
    <ScrollView contentContainerStyle={[styles.content, { backgroundColor: theme.paper }]}>
      {allowLan ? (
        <PageTitle eyebrow="// USB + LAN PAIR" title="扫码配对电脑"
          detail="扫描电脑端 USB 或局域网配对码，再到电脑端确认。局域网直连仅适用于可信网络，请核对 HTTPS 证书指纹。" />
      ) : (
        <PageTitle eyebrow="// USB PAIR" title="扫码配对电脑（USB）"
          detail="使用 USB 数据线连接手机与电脑，并在电脑端启动 USB 隧道（127.0.0.1）。如需局域网直连，请先在设置中开启，并在电脑端启用局域网配对。" />
      )}
      <Card>
        <SectionHeading title="设备名称" detail="电脑端会显示这个名称，便于确认和撤销设备。" />
        <TextInput value={deviceName} onChangeText={setDeviceName} maxLength={60}
          accessibilityLabel="手机设备名称" placeholder="我的手机" placeholderTextColor={theme.muted}
          style={[styles.input, { backgroundColor: theme.panel, color: theme.ink, borderColor: theme.line }]} />
      </Card>
      <Card style={styles.cameraCard}>
        {!permission ? (
          <Text style={[styles.help, { color: theme.muted }]}>正在检查相机权限…</Text>
        ) : !permission.granted ? (
          <View style={styles.permissionBox}>
            <Text style={[styles.help, { color: theme.muted }]}>需要相机权限来扫描电脑端一次性配对码。</Text>
            <PrimaryButton title="允许使用相机" onPress={() => void requestPermission()} />
          </View>
        ) : (
          <CameraView
            style={styles.camera}
            facing="back"
            barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
            onBarcodeScanned={scanned ? undefined : ({ data }) => void onCodeScanned(data)}
          />
        )}
      </Card>
      <Text selectable style={[styles.pinNote, { color: theme.muted }]}>配对时会核对电脑二维码中的 HTTPS 证书指纹，后续同步请求继续使用这枚指纹。</Text>
      {message ? <Text accessibilityLiveRegion="polite" style={[styles.message, { color: theme.ink }]}>{message}</Text> : null}
      <View style={styles.actions}>
        {scanned && !working ? <SecondaryButton title="重新扫描" onPress={() => { setMessage(null); setScanned(false); }} /> : null}
        <Pressable accessibilityRole="button" onPress={() => { controllerRef.current?.abort(); router.back(); }} style={styles.cancel}>
          <Text style={[styles.cancelText, { color: theme.ink }]}>{working ? '取消配对' : '返回'}</Text>
        </Pressable>
      </View>
    </ScrollView></View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 }, content: { padding: 20, paddingBottom: 40, gap: 16, maxWidth: 680, width: '100%', alignSelf: 'center' },
  input: { borderWidth: 1, paddingHorizontal: 14, minHeight: 50, fontSize: 16 },
  cameraCard: { padding: 10 },
  camera: { width: '100%', height: 340, overflow: 'hidden' },
  permissionBox: { minHeight: 220, justifyContent: 'center', gap: 16, padding: 12 },
  help: { color: colors.muted, fontSize: 14, lineHeight: 22 },
  pinNote: { color: colors.muted, fontSize: 12, lineHeight: 18, paddingHorizontal: 4 },
  message: { fontSize: 14, fontWeight: '600' },
  actions: { gap: 10 },
  cancel: { alignItems: 'center', padding: 12 },
  cancelText: { color: colors.muted, fontSize: 15, fontWeight: '600' },
});
