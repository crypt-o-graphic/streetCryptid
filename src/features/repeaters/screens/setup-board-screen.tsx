import { type Href, useLocalSearchParams, useRouter } from 'expo-router';
import type {
  NativeRepeaterSetupAccessory,
  NativeRepeaterSetupInfo,
  NativeRepeaterSetupNetwork,
} from 'iroh-location';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { Keyboard, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import Animated, { FadeIn, FadeOut, useReducedMotion } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { KeyboardLiftView } from '@/components/keyboard-lift-view';
import { Spacing } from '@/constants/theme';
import { successHaptic, warningHaptic } from '@/features/haptics/haptics';
import { PressableAction } from '@/features/social/components/pressable-action';

import {
  IslandPanel,
  MachineArt,
  PanelActions,
  PanelButton,
  ScreenHeader,
  useRepeaterChrome,
} from '../components/repeater-chrome';
import { setupErrorMessage, signalBars, tidyNetworks, waitForClaimLink } from '../core/board-setup';
import { shortId } from '../core/repeaters';
import { getBoardSetupClient } from '../net/board-setup-client';

export type SetupStep =
  | { readonly step: 'find'; readonly error: string | null }
  | { readonly step: 'finding' }
  | { readonly step: 'connecting'; readonly board: NativeRepeaterSetupAccessory }
  | {
      readonly step: 'name';
      readonly info: NativeRepeaterSetupInfo;
      readonly saving: boolean;
      readonly error: string | null;
    }
  | {
      readonly step: 'networks';
      readonly info: NativeRepeaterSetupInfo;
      readonly networks: readonly NativeRepeaterSetupNetwork[] | null;
      readonly error: string | null;
    }
  | {
      readonly step: 'password';
      readonly info: NativeRepeaterSetupInfo;
      readonly network: NativeRepeaterSetupNetwork;
      readonly error: string | null;
    }
  | { readonly step: 'joining'; readonly info: NativeRepeaterSetupInfo; readonly ssid: string }
  | { readonly step: 'starting'; readonly info: NativeRepeaterSetupInfo }
  | { readonly step: 'done'; readonly info: NativeRepeaterSetupInfo; readonly ssid: string | null };

/**
 * Settings → Repeaters → Add a repeater → Set up over Bluetooth: a repeater board with no Wi-Fi
 * (fresh, or its setup button held) is found nearby, given a network, and once it is online hands
 * over its claim link, which opens the claim screen exactly as scanning its QR code would. The
 * protocol and its encryption are the core's (`repeater_setup.rs`); this screen only walks a
 * person through it.
 *
 * FIND asks the OS for the board (the companion picker on Android, a short scan on iOS).
 * NETWORKS lists what the board can see; PASSWORD asks for one; JOINING waits on the board (up to
 * a minute); STARTING polls for the claim link while it syncs its clock and starts its node. A
 * board that is already claimed (its owner held the button to move it to another network) ends
 * at DONE instead of the claim screen.
 *
 * Opened from the QR code a board's screen shows (`?board=<short id>`, `+native-intent.tsx`), FIND
 * starts on its own: the person has just pointed the phone at the board. And the claim link goes
 * to the claim screen with `auto`, which claims at once: setting a board up is asking to own it.
 */
export default function SetupBoardScreen() {
  const { chrome } = useRepeaterChrome();
  const insets = useSafeAreaInsets();
  const reducedMotion = useReducedMotion();
  const router = useRouter();
  const params = useLocalSearchParams<{ board?: string }>();
  const fromQr = typeof params.board === 'string' && params.board.length > 0;
  const client = useMemo(() => getBoardSetupClient(), []);
  const [state, setState] = useState<SetupStep>({ step: 'find', error: null });
  const [password, setPassword] = useState('');
  const [nameInput, setNameInput] = useState('');
  const alive = useRef(true);
  const panelMargin = Math.max(insets.bottom, Spacing.two);

  // Leaving the screen ends the conversation; the board keeps advertising until it is claimed.
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      void client?.end(false);
    };
  }, [client]);

  function back() {
    if (router.canGoBack()) router.back();
    else router.replace('/settings/repeaters' as Href);
  }

  function fail(error: unknown) {
    if (!alive.current) return;
    void warningHaptic();
    void client?.end(false);
    setState({ step: 'find', error: setupErrorMessage(error) });
  }

  async function find() {
    if (!client) return;
    setState({ step: 'finding' });
    try {
      if (!(await client.supported())) {
        setState({
          step: 'find',
          error: 'Turn on Bluetooth and allow streetCryptid to use it, then try again.',
        });
        return;
      }
      const board = await client.pick();
      if (!alive.current) return;
      if (!board) {
        setState({
          step: 'find',
          error:
            'No repeater in setup nearby. Plug it in and keep the phone close; if it was set up before, hold its setup button for 5 seconds.',
        });
        return;
      }
      setState({ step: 'connecting', board });
      const info = await client.connect(board.accessoryId);
      if (!alive.current) return;
      if (client.name) {
        setNameInput(info.name ?? '');
        setState({ step: 'name', info, saving: false, error: null });
        return;
      }
      afterName(info);
    } catch (e) {
      fail(e);
    }
  }

  /** On from the name: Wi-Fi, or straight to the claim for a board already online. */
  function afterName(info: NativeRepeaterSetupInfo) {
    // Online and unclaimed already (a phone set its Wi-Fi and went away): straight to the claim.
    if (info.wifi && !info.claimed) void startClaim(info);
    else void listNetworks(info);
  }

  async function saveName(info: NativeRepeaterSetupInfo) {
    if (!client?.name) return;
    Keyboard.dismiss();
    const wanted = nameInput.trim() || null;
    if (wanted === (info.name ?? null)) {
      afterName(info);
      return;
    }
    setState({ step: 'name', info, saving: true, error: null });
    try {
      const kept = await client.name(wanted);
      if (!alive.current) return;
      afterName({ ...info, name: kept });
    } catch (e) {
      if (!alive.current) return;
      const code = (e as { code?: unknown } | null)?.code;
      // The board refusing the name keeps the conversation; anything else ends it.
      if (code !== 'RepeaterSetupBoard') return fail(e);
      void warningHaptic();
      setState({ step: 'name', info, saving: false, error: setupErrorMessage(e) });
    }
  }

  async function listNetworks(info: NativeRepeaterSetupInfo) {
    if (!client) return;
    setState({ step: 'networks', info, networks: null, error: null });
    try {
      const networks = tidyNetworks(await client.scan());
      if (alive.current) setState({ step: 'networks', info, networks, error: null });
    } catch (e) {
      if (alive.current)
        setState({ step: 'networks', info, networks: [], error: setupErrorMessage(e) });
    }
  }

  function chooseNetwork(info: NativeRepeaterSetupInfo, network: NativeRepeaterSetupNetwork) {
    setPassword('');
    if (network.open) void join(info, network, '');
    else setState({ step: 'password', info, network, error: null });
  }

  async function join(
    info: NativeRepeaterSetupInfo,
    network: NativeRepeaterSetupNetwork,
    secret: string
  ) {
    if (!client) return;
    Keyboard.dismiss();
    setState({ step: 'joining', info, ssid: network.ssid });
    try {
      const result = await client.join(network.ssid, secret);
      if (!alive.current) return;
      if (!result.address) {
        void warningHaptic();
        setState({
          step: 'password',
          info,
          network,
          error: result.error ?? 'It couldn’t join that network. Check the password.',
        });
        return;
      }
      setPassword('');
      if (info.claimed) {
        void successHaptic();
        await client.end(true);
        setState({ step: 'done', info, ssid: network.ssid });
        return;
      }
      void startClaim(info);
    } catch (e) {
      fail(e);
    }
  }

  async function startClaim(info: NativeRepeaterSetupInfo) {
    if (!client) return;
    setState({ step: 'starting', info });
    try {
      const outcome = await waitForClaimLink(client, { cancelled: () => !alive.current });
      if (!alive.current) return;
      if (outcome.kind === 'link') {
        void successHaptic();
        // The pairing (Android) has done its job; the claim goes over the internet from here.
        await client.end(true);
        router.replace(
          `/settings/repeaters/claim?claim=${encodeURIComponent(outcome.url)}&auto=1` as Href
        );
        return;
      }
      if (outcome.kind === 'claimed') {
        await client.end(true);
        setState({ step: 'done', info, ssid: info.wifi });
        return;
      }
      fail(new Error('The repeater joined Wi-Fi but didn’t come online. Check its internet.'));
    } catch (e) {
      fail(e);
    }
  }

  // Scanned off the board's screen: look for it straight away, once.
  const autoFound = useRef(false);
  useEffect(() => {
    if (!fromQr || autoFound.current || !client) return;
    autoFound.current = true;
    void find();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per screen, on arrival
  }, [fromQr, client]);

  const boardLabel = (info: NativeRepeaterSetupInfo) => info.name ?? shortId(info.endpointId);
  let mode = 'SET UP A REPEATER';
  let stage: ReactNode = <MachineArt color={chrome.steel} />;
  let panel: ReactNode;

  if (!client) {
    panel = (
      <IslandPanel
        chrome={chrome}
        status="INSTALLED BUILD REQUIRED"
        statusColor={chrome.steel}
        detail="Setting up a repeater over Bluetooth needs the installed app, on a build that has it."
        marginBottom={panelMargin}
      />
    );
  } else {
    switch (state.step) {
      case 'find':
      case 'finding':
        panel = (
          <IslandPanel
            chrome={chrome}
            status={state.step === 'finding' ? 'LOOKING NEARBY' : 'PLUG IN THE REPEATER'}
            statusColor={state.step === 'find' && state.error ? chrome.amber : undefined}
            detail={
              state.step === 'find' && state.error
                ? state.error
                : 'Power it on and keep this phone next to it. A new repeater waits for setup on its own.'
            }
            marginBottom={panelMargin}
          >
            <PanelActions>
              <PanelButton chrome={chrome} kind="outline" label="BACK" onPress={back} />
              <PanelButton
                chrome={chrome}
                label={state.step === 'finding' ? 'LOOKING…' : 'FIND IT'}
                disabled={state.step === 'finding'}
                accessibilityLabel="Find the repeater over Bluetooth"
                onPress={() => void find()}
              />
            </PanelActions>
          </IslandPanel>
        );
        break;

      case 'connecting':
        panel = (
          <IslandPanel
            chrome={chrome}
            status="CONNECTING"
            detail={state.board.name ?? 'Talking to the repeater over Bluetooth.'}
            marginBottom={panelMargin}
          />
        );
        break;

      case 'name': {
        const { info, saving } = state;
        mode = 'NAME IT';
        stage = (
          <View style={styles.centred}>
            <MachineArt color={chrome.steel} small />
            <Text style={[styles.ssid, { color: chrome.ink }]}>{shortId(info.endpointId)}</Text>
          </View>
        );
        panel = (
          <IslandPanel
            chrome={chrome}
            status="NAME THIS REPEATER"
            statusColor={state.error ? chrome.amber : undefined}
            detail={
              state.error ??
              (info.claimed
                ? 'Friends’ apps show the new name after you next open Repeaters.'
                : 'What friends’ apps call it, like “Living room”. You can skip this.')
            }
            marginBottom={panelMargin}
          >
            <View style={styles.inputRow}>
              <TextInput
                accessibilityLabel="Repeater name"
                autoCorrect={false}
                editable={!saving}
                maxLength={40}
                onChangeText={setNameInput}
                onSubmitEditing={() => void saveName(info)}
                placeholder="Name"
                placeholderTextColor={chrome.steel}
                returnKeyType="next"
                selectionColor={chrome.green}
                style={[
                  styles.input,
                  { borderColor: state.error ? chrome.amber : chrome.hairline, color: chrome.ink },
                ]}
                value={nameInput}
              />
            </View>
            <PanelActions>
              <PanelButton
                chrome={chrome}
                kind="outline"
                label="SKIP"
                disabled={saving}
                accessibilityLabel="Skip naming the repeater"
                onPress={() => afterName(info)}
              />
              <PanelButton
                chrome={chrome}
                label={saving ? 'SAVING…' : 'NEXT'}
                disabled={saving}
                accessibilityLabel="Save the name and continue"
                onPress={() => void saveName(info)}
              />
            </PanelActions>
          </IslandPanel>
        );
        break;
      }

      case 'networks': {
        const { info, networks } = state;
        mode = 'CHOOSE WI-FI';
        stage = (
          <ScrollView style={styles.list} contentContainerStyle={styles.listContent}>
            {networks === null ? (
              <Text style={[styles.note, { color: chrome.steel }]}>
                The repeater is looking for networks…
              </Text>
            ) : networks.length === 0 ? (
              <Text style={[styles.note, { color: chrome.steel }]}>
                It can’t see any networks. Move it closer to your router.
              </Text>
            ) : (
              networks.map((n) => (
                <PressableAction
                  key={n.ssid}
                  accessibilityLabel={`Join ${n.ssid}`}
                  accessibilityRole="button"
                  onPress={() => chooseNetwork(info, n)}
                  style={[styles.network, { borderColor: chrome.hairline }]}
                >
                  <Text numberOfLines={1} style={[styles.networkName, { color: chrome.ink }]}>
                    {n.ssid}
                  </Text>
                  <Text style={[styles.networkMeta, { color: chrome.steel }]}>
                    {`${n.open ? 'OPEN  ' : ''}${'▮'.repeat(signalBars(n.rssi))}${'▯'.repeat(4 - signalBars(n.rssi))}`}
                  </Text>
                </PressableAction>
              ))
            )}
          </ScrollView>
        );
        panel = (
          <IslandPanel
            chrome={chrome}
            status={boardLabel(info).toUpperCase()}
            statusColor={state.error ? chrome.amber : undefined}
            detail={
              state.error ??
              (info.claimed
                ? 'Already yours. Pick the network to move it to.'
                : 'Pick the Wi-Fi network it should use. Only it will know the password.')
            }
            marginBottom={panelMargin}
          >
            <PanelActions>
              <PanelButton
                chrome={chrome}
                kind="outline"
                label="SCAN AGAIN"
                disabled={networks === null}
                onPress={() => void listNetworks(info)}
              />
            </PanelActions>
          </IslandPanel>
        );
        break;
      }

      case 'password': {
        const { info, network } = state;
        mode = 'CHOOSE WI-FI';
        stage = (
          <View style={styles.centred}>
            <MachineArt color={chrome.steel} small />
            <Text style={[styles.ssid, { color: chrome.ink }]}>{network.ssid}</Text>
          </View>
        );
        panel = (
          <IslandPanel
            chrome={chrome}
            status="WI-FI PASSWORD"
            statusColor={state.error ? chrome.amber : undefined}
            detail={
              state.error ??
              'Sent to the repeater encrypted, over Bluetooth. It never leaves this phone otherwise.'
            }
            onClose={() => void listNetworks(info)}
            marginBottom={panelMargin}
          >
            <View style={styles.inputRow}>
              <TextInput
                accessibilityLabel={`Password for ${network.ssid}`}
                autoCapitalize="none"
                autoCorrect={false}
                autoFocus
                onChangeText={setPassword}
                onSubmitEditing={() => void join(info, network, password)}
                placeholder="Password"
                placeholderTextColor={chrome.steel}
                returnKeyType="join"
                secureTextEntry
                selectionColor={chrome.green}
                style={[
                  styles.input,
                  { borderColor: state.error ? chrome.amber : chrome.hairline, color: chrome.ink },
                ]}
                textContentType="password"
                value={password}
              />
            </View>
            <PanelActions>
              <PanelButton
                chrome={chrome}
                label="JOIN"
                disabled={password.length === 0}
                accessibilityLabel={`Join ${network.ssid}`}
                onPress={() => void join(info, network, password)}
              />
            </PanelActions>
          </IslandPanel>
        );
        break;
      }

      case 'joining':
        panel = (
          <IslandPanel
            chrome={chrome}
            status="JOINING WI-FI"
            detail={`The repeater is joining ${state.ssid}. This can take up to a minute.`}
            marginBottom={panelMargin}
          />
        );
        break;

      case 'starting':
        panel = (
          <IslandPanel
            chrome={chrome}
            status="COMING ONLINE"
            detail="It’s on Wi-Fi and starting up. The claim follows on its own."
            marginBottom={panelMargin}
          />
        );
        break;

      case 'done':
        mode = 'DONE';
        stage = (
          <View style={styles.centred}>
            <MachineArt color={chrome.steel} small />
            <Text style={[styles.ssid, { color: chrome.green }]}>{boardLabel(state.info)}</Text>
          </View>
        );
        panel = (
          <IslandPanel
            chrome={chrome}
            status={state.ssid ? 'ON THE NEW NETWORK' : 'ALREADY CLAIMED'}
            detail={
              state.ssid
                ? `It’s online on ${state.ssid} and carrying on as before.`
                : 'This repeater already has an owner. Only they can change it.'
            }
            marginBottom={panelMargin}
          >
            <PanelActions>
              <PanelButton
                chrome={chrome}
                label="VIEW REPEATERS"
                onPress={() => router.replace('/settings/repeaters' as Href)}
              />
            </PanelActions>
          </IslandPanel>
        );
        break;
    }
  }

  return (
    <View
      style={[
        styles.screen,
        { backgroundColor: chrome.bg, paddingLeft: insets.left, paddingRight: insets.right },
      ]}
    >
      <ScreenHeader
        chrome={chrome}
        mode={mode}
        onBack={back}
        paddingTop={Math.max(insets.top, Spacing.three)}
      />
      <View style={styles.body}>
        <Pressable accessible={false} onPress={Keyboard.dismiss} style={styles.stage}>
          <Animated.View
            key={state.step}
            entering={reducedMotion ? undefined : FadeIn.duration(260)}
            exiting={reducedMotion ? undefined : FadeOut.duration(160)}
            style={styles.fill}
          >
            {stage}
          </Animated.View>
        </Pressable>
        <KeyboardLiftView coverableBottom={panelMargin - Spacing.two}>{panel}</KeyboardLiftView>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  body: { flex: 1 },
  stage: { flex: 1, minHeight: 0, paddingHorizontal: 18 },
  fill: { alignItems: 'center', flex: 1, justifyContent: 'center' },
  centred: { alignItems: 'center', gap: 10, justifyContent: 'center' },
  list: { alignSelf: 'stretch', flexGrow: 0 },
  listContent: { gap: Spacing.two, paddingVertical: Spacing.three },
  note: { fontFamily: 'IBMPlexMono_400Regular', fontSize: 12, textAlign: 'center' },
  network: {
    alignItems: 'center',
    borderRadius: Spacing.two,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: Spacing.two,
    minHeight: 48,
    paddingHorizontal: 14,
  },
  networkName: { flex: 1, fontFamily: 'IBMPlexMono_600SemiBold', fontSize: 13 },
  networkMeta: { fontFamily: 'IBMPlexMono_400Regular', fontSize: 11, letterSpacing: 1 },
  ssid: { fontFamily: 'Rajdhani_700Bold', fontSize: 28, letterSpacing: 2, textAlign: 'center' },
  inputRow: { paddingHorizontal: 18, paddingTop: Spacing.three },
  input: {
    borderRadius: Spacing.two,
    borderWidth: StyleSheet.hairlineWidth,
    fontFamily: 'IBMPlexMono_400Regular',
    fontSize: 13,
    minHeight: 44,
    paddingHorizontal: 14,
  },
});
