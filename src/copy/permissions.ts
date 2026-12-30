// GENERATED from permissions.md by `just copy`. Edit the Markdown, not this file.
import type { PermissionStepId } from '@/features/social/core/permission-steps';
import type { PageCopyText, StepCopyText } from './parse-copy';

export const PERMISSIONS_PAGE_COPY: PageCopyText = {
  title: 'Permissions',
  titleSingle: 'One permission',
  subtitle:
    'Here’s what streetCryptid needs, and why. It works best with everything on, but you can say no to any of it and change your mind later in Settings.',
  continue: 'Continue',
  notNow: 'Not now',
  railOk: 'OK',
  openSettings: 'Open Settings',
  railSettings: 'Settings',
  outcome: {
    allowed: 'ALLOWED',
    refused: 'NOT ALLOWED',
    asked: 'ASKED',
    declined: 'NOT NOW',
    skipped: 'SKIPPED',
  },
};

export const PERMISSION_STEP_COPY: Record<PermissionStepId, StepCopyText> = {
  location: {
    name: 'Location',
    title: 'Location',
    lede: 'streetCryptid uses your location while the app is closed or in the background.',
    waiting:
      'Choose “Allow While Using App.” If your phone didn’t ask, you can turn location on in Settings.',
    cards: [
      {
        label: 'FRIEND LOCATION SHARING',
        tone: 'green',
        body: 'Only friends you’ve paired with can see your location, even while the app is in the background.',
      },
      {
        label: 'FOOTPRINTS',
        tone: 'amber',
        body: 'Your own map colors in as you go. To mark the places you’ve been, the app needs your location in the background. This stays on your phone.',
        switch: 'footprints',
      },
    ],
    note: {
      ios: 'Next, your phone will ask about location. Choose “Allow While Using App.” “Allow Once” ends when you leave the app, and your phone can’t offer “Always Allow” after it.',
      default: 'Next, your phone will ask to allow location access.',
    },
    action: 'Turn on location',
  },
  'background-location': {
    name: 'Location all the time',
    title: 'Allow all the time',
    lede: 'Most of your walking happens while the app is closed. Background access lets it keep up.',
    waiting:
      'Choose “Change to Always Allow.” If your phone didn’t ask, open Settings, tap Location and choose “Always.” To go on without it, tap Continue.',
    cards: [],
    note: {
      ios: 'Next, your phone will ask one more time. Choose “Change to Always Allow.” With “Keep Only While Using,” you vanish from your friends’ maps whenever the app is closed.\n\nEvery so often your phone asks again and shows a map of where the app used your location. Choose “Always Allow” then, too.',
      android: 'We’ll open your phone settings. Choose “Allow all the time,” then come back.',
    },
    action: 'Allow all the time',
  },
  bluetooth: {
    name: 'Bluetooth',
    title: 'Bluetooth for pairing',
    lede: 'Pair your phones by shaking them next to each other. It all happens over Bluetooth.',
    waiting: 'Choose “Allow” to pair by shaking phones. If you already answered, tap Continue.',
    cards: [],
    note: {
      android: 'Android calls this “Nearby devices.”',
      ios: 'Next, your phone will ask to allow Bluetooth.',
    },
    action: 'Allow Bluetooth',
  },
  'local-network': {
    name: 'Local network',
    title: 'Phones on your Wi-Fi',
    lede: 'When a friend is on the same Wi-Fi, your phones can talk directly, so fewer updates go missing and less goes over the internet.',
    waiting:
      'Choose “Allow” to reach friends on your Wi-Fi. If you already answered, tap Continue.',
    cards: [],
    note: {
      ios: 'Next, your phone will ask to find and connect to devices on your local network.',
    },
    action: 'Allow local network',
  },
  notifications: {
    name: 'Notifications',
    title: 'A notification while sharing',
    lede: 'Android requires a notification while streetCryptid uses your location in the background.',
    cards: [
      {
        label: 'ALWAYS VISIBLE',
        tone: 'amber',
        body: 'It stays up for as long as sharing is on, so you can always tell.',
      },
    ],
    note: {},
    action: 'Allow notifications',
  },
  motion: {
    name: 'Physical activity',
    title: 'Turn GPS off when you stop',
    lede: 'Your phone can tell when you are walking, driving or sitting still. streetCryptid uses that to switch GPS off while you stay put and back on when you move, which saves battery and data.',
    cards: [
      {
        label: 'STAYS ON YOUR PHONE',
        tone: 'green',
        body: 'Only "moving" or "still" is used, to decide when to run GPS. It is never shared or sent anywhere.',
      },
    ],
    note: {
      default:
        'If you skip it, streetCryptid notices a stop more slowly and keeps GPS on a little longer.',
    },
    action: 'Allow physical activity',
  },
  battery: {
    name: 'Battery',
    title: 'Keep sharing when the app is closed',
    lede: 'To keep sharing when the app is closed, set battery use to Unrestricted.',
    cards: [],
    note: {
      default:
        'You can change this anytime in Settings → Apps → streetCryptid → Battery. If you skip it, we’ll notify you whenever sharing stops so you can turn it back on.',
    },
    action: 'Allow unrestricted battery',
  },
};
