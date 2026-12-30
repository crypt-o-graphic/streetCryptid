import { StyleSheet, Switch, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useFootprints } from '@/features/map/hooks/use-footprints';
import { useTheme } from '@/hooks/use-theme';

/**
 * The switch for recording where you have been, the same one as on the location card while signing
 * up. Off stops the recording; the Footprints layer on the map only hides it.
 */
export function FootprintsRow({ accent }: { readonly accent: string }) {
  const theme = useTheme();
  const { on, ready, setOn } = useFootprints();

  return (
    <View style={styles.container}>
      <View style={[styles.row, { borderColor: theme.backgroundSelected }]}>
        <ThemedText type="smallBold" style={styles.label}>
          Mark where I’ve been
        </ThemedText>
        <Switch
          accessibilityLabel="Footprints"
          accessibilityRole="switch"
          disabled={!ready}
          onValueChange={setOn}
          testID="footprints-switch"
          trackColor={{ true: accent, false: theme.backgroundSelected }}
          value={on}
        />
      </View>
      <ThemedText type="small" themeColor="textSecondary">
        Colors in your own map as you go. It stays on your phone. Turned off, your map stops
        recording new places and hides the ones it has. Turn it back on and they return, without
        anywhere you went in between.
      </ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { gap: Spacing.two, paddingBottom: Spacing.two },
  row: {
    alignItems: 'center',
    borderRadius: Spacing.two,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: Spacing.three,
    padding: Spacing.three,
  },
  label: { flex: 1 },
});
