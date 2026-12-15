import { Link } from 'expo-router';
import { StyleSheet, Text, View } from 'react-native';

import { colors } from '@/src/ui/theme';

export default function NotFoundScreen() {
  return (
    <View style={styles.container}>
      <Text selectable style={styles.title}>页面暂时不可用</Text>
      <Link href="/(tabs)" style={styles.link}>返回行程</Link>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 14, backgroundColor: colors.paper },
  title: { color: colors.ink, fontSize: 18, fontWeight: '700' },
  link: { color: colors.green, fontSize: 15, fontWeight: '700' },
});
