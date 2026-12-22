import { useRef, useState } from 'react';

import { ONBOARDING_COPY } from '@/copy/onboarding';
import { NEW_USER_OFFICIAL_REPEATER_USE } from '@/features/social/core/official-repeater';
import { createPersistentKV, seedOfficialRepeaterUse } from '@/features/social/net/persistence';

import { CryptidProfileEditor } from '../components/cryptid-profile-editor';
import { LocationPrivacyIntro } from '../components/location-privacy-intro';
import { OnboardingSplash } from '../components/onboarding-splash';
import type { CryptidProfile } from '../core/profile';
import { useCryptidProfile } from '../hooks/use-cryptid-profile';

const COPY = ONBOARDING_COPY.privacy;

/**
 * First-launch setup: the splash, the profile, and the privacy letter, whose Continue finishes.
 *
 * There used to be a delivery step after the letter, a choice between friends-only and the
 * official repeater. It is gone: a new install carries on the official repeater
 * (`NEW_USER_OFFICIAL_REPEATER_USE`), and Settings → Repeaters is where that changes — the same
 * page as every other repeater, because that is all the official one is.
 */
export function AccountOnboardingScreen({
  onSaveStart,
  onComplete,
  replay = false,
}: {
  onSaveStart: () => void;
  onComplete: () => void;
  /** Settings → Debug: open on the splash even though a profile exists, which it then edits. */
  replay?: boolean;
}) {
  const { error: profileError, profile, saveProfile } = useCryptidProfile();
  const [kv] = useState(createPersistentKV);
  const [draft, setDraft] = useState<CryptidProfile | null>(profile);
  // A fresh install opens on the splash; a profile already in hand (setup resumed) skips it.
  const [step, setStep] = useState<'splash' | 'profile' | 'privacy'>(() =>
    profile && !replay ? 'profile' : 'splash'
  );
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);

  async function finish() {
    if (!draft || inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setError(null);
    onSaveStart();
    try {
      // Only where nothing is stored yet: an install upgrading into this screen, or a replay,
      // keeps whatever it chose.
      await seedOfficialRepeaterUse(kv, NEW_USER_OFFICIAL_REPEATER_USE);
      // A profile is the completed-onboarding marker, so it is saved last.
      await saveProfile(draft);
      onComplete();
    } catch {
      setError(COPY.saveError);
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  if (step === 'splash') {
    return <OnboardingSplash onContinue={() => setStep('profile')} />;
  }

  if (step === 'profile') {
    return (
      <CryptidProfileEditor
        initialProfile={draft}
        mode="onboarding"
        notice={profileError}
        onDone={() => setStep('privacy')}
        onSave={async (next) => setDraft(next)}
      />
    );
  }

  return (
    <LocationPrivacyIntro
      onBack={() => setStep('profile')}
      onContinue={() => void finish()}
      ready={draft !== null}
      saving={saving}
      error={error}
    />
  );
}
