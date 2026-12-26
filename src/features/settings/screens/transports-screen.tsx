import { useCallback, useState } from 'react';
import { useFocusEffect } from 'expo-router';

import { ThemedText } from '@/components/themed-text';
import { useColorScheme } from '@/hooks/use-color-scheme';
import { CryptidThemes } from '@/constants/theme';
import { useLocationSharing } from '@/features/social/hooks/use-location-sharing';
import type { TransportPreferences } from '@/features/social/net/persistence';

import { SettingsPage, SettingsSection } from '../components/settings-page';
import { TransportControls } from '../components/transport-controls';
import { TransportDiagnostic } from '../components/transport-diagnostic';

/**
 * Every path the node can use: a live diagnostic of what each one is actually
 * doing, and the switches that permit or forbid it.
 *
 * The 1s diagnostic poll is deliberately scoped to this page. It used to run for
 * as long as Settings was open, which meant it ran while you were reading about
 * anything else; a diagnostic nobody is looking at is just battery.
 *
 * Degrades honestly with no native module (web / Expo Go): the diagnostic shows
 * "unavailable"/"n/a" rows and the toggles persist as plain preferences.
 */
export default function TransportsScreen() {
  const scheme = useColorScheme();
  const chrome = CryptidThemes[scheme === 'dark' ? 'deepsea' : 'daybreak'].chrome;

  const { snapshot, transportReport, refreshTransportDiagnostics, setTransportEnabled } =
    useLocationSharing();

  useFocusEffect(
    useCallback(() => {
      void refreshTransportDiagnostics();
      const timer = setInterval(() => void refreshTransportDiagnostics(), 1000);
      return () => clearInterval(timer);
    }, [refreshTransportDiagnostics])
  );

  // The restart behind a toggle takes seconds and can fail, and this page used to say neither: the
  // switch slid back and the reason went to an error no settings page shows.
  const [applying, setApplying] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const toggle = async (transport: keyof TransportPreferences, enabled: boolean) => {
    setApplying(true);
    setFailure(null);
    try {
      await setTransportEnabled(transport, enabled);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setApplying(false);
    }
  };

  const transports = snapshot?.transports ?? { relay: true, ip: true, ble: true };

  return (
    <SettingsPage title="Transports" backLabel="Advanced">
      <SettingsSection label="ENABLED TRANSPORTS">
        <TransportControls
          accent={chrome.green}
          preferences={transports}
          busy={applying}
          onToggle={(transport, enabled) => void toggle(transport, enabled)}
        />
        {failure ? (
          <ThemedText accessibilityRole="alert" type="small">
            {`Transports not changed: ${failure}`}
          </ThemedText>
        ) : null}
      </SettingsSection>
      <SettingsSection label="DETAILED STATUS">
        <TransportDiagnostic
          report={transportReport}
          activeColor={chrome.green}
          availableColor={chrome.amber}
        />
      </SettingsSection>
    </SettingsPage>
  );
}
