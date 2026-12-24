import { StyleSheet, Switch, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import type { TransportPreferences } from '@/features/social/net/persistence';
import { useTheme } from '@/hooks/use-theme';

interface TransportControlsProps {
  accent: string;
  preferences: TransportPreferences;
  onToggle: (transport: keyof TransportPreferences, enabled: boolean) => void;
}

const TRANSPORTS: {
  id: keyof TransportPreferences;
  label: string;
}[] = [
  { id: 'relay', label: 'Relay' },
  { id: 'ip', label: 'Direct IP / LAN' },
  { id: 'ble', label: 'Bluetooth LE' },
];

export function TransportControls({ accent, preferences, onToggle }: TransportControlsProps) {
  const theme = useTheme();
  const enabledCount = Object.values(preferences).filter(Boolean).length;

  return (
    <View style={[styles.list, { borderColor: theme.backgroundSelected }]}>
      {TRANSPORTS.map((transport, index) => {
        const enabled = preferences[transport.id];
        const isOnlyEnabled = enabled && enabledCount === 1;
        return (
          <View
            key={transport.id}
            style={[
              styles.row,
              index > 0 && {
                borderTopColor: theme.backgroundSelected,
                borderTopWidth: StyleSheet.hairlineWidth,
              },
            ]}
          >
            <View style={styles.copy}>
              <ThemedText type="smallBold">{transport.label}</ThemedText>
              {isOnlyEnabled ? (
                <ThemedText type="small" themeColor="textSecondary">
                  At least one has to stay on.
                </ThemedText>
              ) : null}
            </View>
            <Switch
              accessibilityRole="switch"
              accessibilityLabel={`${transport.label} transport`}
              disabled={isOnlyEnabled}
              value={enabled}
              onValueChange={(value) => onToggle(transport.id, value)}
              trackColor={{ true: accent, false: theme.backgroundSelected }}
            />
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  list: {
    borderRadius: Spacing.two,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  row: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: Spacing.three,
    padding: Spacing.three,
  },
  copy: {
    flex: 1,
    gap: Spacing.one,
  },
});
