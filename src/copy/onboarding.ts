// GENERATED from onboarding.md by `just copy`. Edit the Markdown, not this file.

export const ONBOARDING_COPY: {
  readonly splash: {
    readonly start: string;
    readonly railStart: string;
    readonly heading?: string;
    readonly body?: string;
  };
  readonly profile: { readonly title: string; readonly intro?: string };
  readonly privacy: {
    readonly title: string;
    readonly back: string;
    readonly backLabel: string;
    readonly continue: string;
    readonly continueLabel: string;
    readonly railContinue: string;
    readonly saving: string;
    readonly saveError: string;
    readonly lede?: string;
    readonly letter?: string;
    readonly caveat?: string;
    readonly next?: string;
    readonly signoff?: string;
  };
} = {
  splash: {
    start: 'Get started',
    railStart: 'Start',
    heading: 'Find your cryptids in the world.',
    body: 'Share your location with friends and see where you’ve been. We’ll never sell it or snoop on it.',
  },
  profile: {
    title: 'Set up your profile',
    intro: 'This is how friends see you.',
  },
  privacy: {
    title: 'A quick note from us',
    back: 'Back',
    backLabel: 'Back to profile',
    continue: 'Continue',
    continueLabel: 'Finish setup',
    railContinue: 'Next',
    saving: 'Saving…',
    saveError: 'Couldn’t finish setup. Try again.',
    letter:
      'We built streetCryptid around privacy from the start. We don’t collect logs, telemetry, or any other data.\n\nYour location goes straight to your friends’ phones when it can. When they’re asleep, our repeater holds it, encrypted so only your friends can read it. You can run your own or turn ours off in Settings → Repeaters.\n\nMore on our [website](https://streetcrypt.id).',
  },
};
