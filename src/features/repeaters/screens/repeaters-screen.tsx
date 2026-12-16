import { useState } from 'react';
import { type Href, useRouter } from 'expo-router';
import { SymbolView } from 'expo-symbols';

import { ThemedText } from '@/components/themed-text';
import { SettingsPage } from '@/features/settings/components/settings-page';
import type { OfficialRepeaterUse } from '@/features/social/core/official-repeater';
import { formatAge } from '@/features/social/core/presence';
import { useLocationSharing } from '@/features/social/hooks/use-location-sharing';
import { useTheme } from '@/hooks/use-theme';

import { EnrollSheet } from '../components/enroll-sheet';
import {
  AddRow,
  Group,
  GroupCard,
  GroupRow,
  RowButton,
  RowSwitch,
} from '../components/grouped-list';
import { useRepeaterChrome } from '../components/repeater-chrome';
import { livenessStatus, rosterRowDetail, type RosterView } from '../core/repeaters';
import { useRepeaters } from '../hooks/use-repeaters';

/**
 * Settings → Repeaters (REPEATERS.md §4.4): everything that may keep your sealed location for
 * friends while your phone sleeps, one row each, in the order a person decides about them.
 *
 * - OFFICIAL REPEATER: the first-party hosted one (the trail stash, in code). Two switches, because
 *   sending and receiving are separate there: carry your trail on it, and read friends from it.
 *   Carrying implies reading. Turning carrying off leaves reading on — most friends are reachable
 *   only there — and a phone that carries itself on its own repeater can stop at that. An iPhone
 *   that uses it can also ask to be woken by a silent push (`wake/`), off until switched on.
 * - WHO CARRIES YOUR LOCATION: your own roster (opening Your repeaters, where its machines, policy
 *   and people live), and every other roster that carries you. Off is a Withdraw.
 * - OFFERED: rosters on friends' cards (§4.2) or offered at pairing. On asks first, in a sheet that
 *   says what enrolling means. One offered at pairing that is invite-only and not yet invited has
 *   a switch too: on is a yes that enrolls the moment the invite arrives. Any other invite-only
 *   roster nobody invited you to shows a lock instead of a switch.
 * - KNOWN TO THIS PHONE: everything else it has heard of.
 *
 * Nothing here gates reading from a roster: any phone may pull from any repeater (§2.1). What you
 * opt into is carrying. The official repeater is the exception, because it is a third party's
 * server rather than a friend's machine, so reading from it is a switch too. A scanned claim link no longer lands here — it opens the claim screen.
 */
export default function RepeatersScreen() {
  const { chrome } = useRepeaterChrome();
  const theme = useTheme();
  const router = useRouter();
  const repeaters = useRepeaters({ refreshNames: true });
  const { status, sections, error, busyRoster } = repeaters;
  const [actionError, setActionError] = useState<string | null>(null);
  const { snapshot, setOfficialRepeaterUse, setPushWake } = useLocationSharing();
  const [officialBusy, setOfficialBusy] = useState(false);
  const [asking, setAsking] = useState<RosterView | null>(null);
  const [askError, setAskError] = useState<string | null>(null);

  async function run(outcome: Promise<string | null>) {
    setActionError(null);
    const failure = await outcome;
    if (failure) setActionError(failure);
  }

  async function enroll(roster: RosterView) {
    setAskError(null);
    const failure = await repeaters.setCarried(roster.rosterId, true);
    if (failure) {
      setAskError(failure);
      return;
    }
    setAsking(null);
  }

  const addRepeater = () => router.push('/settings/repeaters/claim' as Href);
  const people = (rosterId: string) =>
    router.push(`/settings/repeaters/people?roster=${encodeURIComponent(rosterId)}` as Href);

  // How each carrier has done for this phone lately (`carrier_stats` in the core).
  const statusOf = (r: RosterView) =>
    livenessStatus(repeaters.livenessOf(r.machines.map((m) => m.id)), formatAge);

  const official = snapshot?.officialRepeater;
  const setOfficial = (use: OfficialRepeaterUse) => {
    setOfficialBusy(true);
    void run(
      setOfficialRepeaterUse(use).then(
        () => null,
        () => 'Couldn’t change that. Try again.'
      )
    ).finally(() => setOfficialBusy(false));
  };
  const officialGroup = official?.configured ? (
    <Group label="Official repeater">
      <GroupCard>
        <GroupRow
          first
          title="Carry my location"
          status={livenessStatus(repeaters.officialLiveness, formatAge)}
          right={
            <RowSwitch
              value={official.use === 'carry'}
              accent={chrome.green}
              disabled={officialBusy}
              accessibilityLabel="Carry my location on the official repeater"
              // Off keeps reading: most friends can only be reached there.
              onChange={(carry) => setOfficial(carry ? 'carry' : 'read')}
            />
          }
        />
        <GroupRow
          title="Get friends’ locations"
          right={
            <RowSwitch
              value={official.use !== 'off'}
              accent={chrome.green}
              disabled={officialBusy || official.use === 'carry'}
              accessibilityLabel="Get friends’ locations from the official repeater"
              onChange={(read) => setOfficial(read ? 'read' : 'off')}
            />
          }
        />
        {snapshot?.pushWake.available ? (
          <GroupRow
            title="Wake this phone"
            text="iOS can stop this app for days while you stay in one place. With this on, our server sends an empty message through Apple about every two hours, and the app updates your location and your friends’. The server keeps this phone’s push token. It is never told where you are or who your friends are."
            right={
              <RowSwitch
                value={snapshot.pushWake.on}
                accent={chrome.green}
                accessibilityLabel="Wake this phone to update locations"
                onChange={(on) =>
                  void run(
                    setPushWake(on).then(
                      () => null,
                      () => 'Couldn’t change that. Try again.'
                    )
                  )
                }
              />
            }
          />
        ) : null}
      </GroupCard>
    </Group>
  ) : null;

  const addCard = (
    <GroupCard>
      <AddRow first label="Add a repeater" accent={chrome.green} onPress={addRepeater} />
    </GroupCard>
  );

  if (status === 'unsupported') {
    return (
      <SettingsPage title="Repeaters">
        {officialGroup}
        <ThemedText type="small" themeColor="textSecondary">
          Repeaters need the installed app, on a build that has them.
        </ThemedText>
      </SettingsPage>
    );
  }

  const { mine } = sections;
  const offeredRow = (r: RosterView, first: boolean) => (
    <GroupRow
      key={r.rosterId}
      first={first}
      title={r.ownerLabel}
      detail={rosterRowDetail(r)}
      dimmed={!r.canEnroll && r.offeredBy.length === 0 && !r.wanted}
      right={
        !r.canEnroll && (r.offeredBy.length > 0 || r.wanted) ? (
          // Offered at pairing, and not joinable yet: a yes here enrolls the moment their
          // invite arrives (REPEATERS.md §4.4).
          <RowSwitch
            value={r.wanted}
            accent={chrome.green}
            disabled={busyRoster === r.rosterId}
            accessibilityLabel={`Carry my location on ${r.ownerLabel} once invited`}
            onChange={(on) => void run(repeaters.want(r.rosterId, on))}
          />
        ) : r.canEnroll ? (
          <RowSwitch
            value={false}
            accent={chrome.green}
            disabled={busyRoster === r.rosterId}
            accessibilityLabel={`Carry my location on ${r.ownerLabel}`}
            onChange={(on) => {
              if (on) {
                setAskError(null);
                setAsking(r);
              }
            }}
          />
        ) : (
          <SymbolView
            accessibilityLabel={
              r.open
                ? 'The owner removed you. Only a new invite lets you back.'
                : 'Invite only, and nobody has invited you'
            }
            name={{ ios: 'lock', android: 'lock', web: 'lock' }}
            size={15}
            tintColor={theme.textSecondary}
          />
        )
      }
    />
  );
  const offered = sections.throughFriends.filter((r) => r.canEnroll).length;

  return (
    <SettingsPage
      title="Repeaters"
      subtitle="Computers that keep your sealed location for friends while your phone sleeps. They can never read it."
    >
      {error || actionError ? (
        <ThemedText accessibilityRole="alert" type="small" style={{ color: chrome.amber }}>
          {actionError ?? error}
        </ThemedText>
      ) : null}

      {officialGroup}

      {mine || sections.carryingMe.length > 0 ? (
        <Group label="Who carries your location">
          <GroupCard>
            {mine ? (
              <GroupRow
                first
                title="Your repeaters"
                detail={rosterRowDetail(mine)}
                status={statusOf(mine)}
                onPress={() => router.push('/settings/repeaters/mine' as Href)}
                accessibilityLabel="Open your repeaters"
              />
            ) : null}
            {sections.carryingMe.map((r, i) => (
              <GroupRow
                key={r.rosterId}
                first={!mine && i === 0}
                title={r.ownerLabel}
                detail={rosterRowDetail(r)}
                status={statusOf(r)}
                right={
                  <>
                    {r.canInvite && repeaters.inviteControls ? (
                      <RowButton
                        label="INVITE"
                        color={chrome.green}
                        accessibilityLabel={`Invite friends to ${r.ownerLabel}`}
                        onPress={() => people(r.rosterId)}
                      />
                    ) : null}
                    <RowSwitch
                      value
                      accent={chrome.green}
                      disabled={busyRoster === r.rosterId}
                      accessibilityLabel={`Carry my location on ${r.ownerLabel}`}
                      onChange={(on) => {
                        if (!on) void run(repeaters.setCarried(r.rosterId, false));
                      }}
                    />
                  </>
                }
              />
            ))}
          </GroupCard>
        </Group>
      ) : null}

      {sections.throughFriends.length > 0 ? (
        <Group
          label="Offered"
          badge={offered > 0 ? `${offered} NEW` : undefined}
          badgeColor={chrome.amber}
        >
          <GroupCard>{sections.throughFriends.map((r, i) => offeredRow(r, i === 0))}</GroupCard>
        </Group>
      ) : null}

      {sections.others.length > 0 ? (
        <Group label="Known to this phone">
          <GroupCard>{sections.others.map((r, i) => offeredRow(r, i === 0))}</GroupCard>
        </Group>
      ) : null}

      {mine ? (
        addCard
      ) : (
        <Group label="Your repeaters">
          <GroupCard>
            <GroupRow
              first
              title="Add a repeater"
              text="Run a repeater on any computer, then scan the QR code it shows."
              onPress={addRepeater}
            />
          </GroupCard>
        </Group>
      )}

      <EnrollSheet
        roster={asking}
        busy={asking !== null && busyRoster === asking.rosterId}
        error={askError}
        onEnroll={() => asking && void enroll(asking)}
        onDismiss={() => setAsking(null)}
      />
    </SettingsPage>
  );
}
