// GENERATED from permissions.md by `just copy`. Edit the Markdown, not this file.
import type { PermissionStepId } from '@/features/social/core/permission-steps';
import type { PageCopyText, StepCopyText } from './parse-copy';

export const PERMISSIONS_PAGE_COPY: PageCopyText = {
  title: 'Permissions',
  titleSingle: 'One permission',
  subtitle:
    'streetCryptid works best with everything on. You can change any of it later in Settings.',
  continue: 'Continue',
  notNow: 'Not now',
  railOk: 'OK',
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
    summary: 'Share with friends and fill in your map.',
    cards: [
      {
        label: 'FRIEND LOCATION SHARING',
        tone: 'green',
        body: 'Only friends you’ve paired with can see your location, even while the app is in the background.',
      },
      {
        label: 'TERRITORY EXPLORATION',
        tone: 'amber',
        body: 'To show where you’ve explored, the app needs your location in the background.',
      },
    ],
    note: {
      ios: 'Next, your phone will ask to allow location access, then ask again for background access.',
      default: 'Next, your phone will ask to allow location access.',
    },
    action: 'Turn on location',
  },
  'background-location': {
    name: 'Location all the time',
    lede: 'Keeps your map and your friends up to date while the app is closed.',
    summary: 'Keep up while the app is closed.',
    cards: [],
    note: {
      ios: 'Choose “Always Allow,” now and whenever iOS asks again. With “While Using,” you vanish from your friends’ maps whenever the app is closed.',
      android: 'In Settings, choose “Allow all the time,” then come back.',
    },
    action: 'Allow all the time',
  },
  bluetooth: {
    name: 'Bluetooth',
    lede: 'Shake your phones next to each other to pair.',
    summary: 'Pair with a friend in person.',
    cards: [],
    note: {
      android: 'Android calls this “Nearby devices.”',
    },
    action: 'Allow Bluetooth',
  },
  'local-network': {
    name: 'Local network',
    lede: 'On the same Wi-Fi, your phones talk directly, so fewer updates go missing.',
    summary: 'Reach friends on the same Wi-Fi.',
    cards: [],
    note: {},
    action: 'Allow local network',
  },
  notifications: {
    name: 'Notifications',
    lede: 'Android requires one while you share in the background.',
    summary: 'See when sharing is on.',
    cards: [],
    note: {},
    action: 'Allow notifications',
  },
  motion: {
    name: 'Physical activity',
    lede: 'Turns GPS off when you stop moving. Your activity never leaves your phone.',
    summary: 'Save battery when you stop moving.',
    cards: [],
    note: {},
    action: 'Allow physical activity',
  },
  battery: {
    name: 'Battery',
    lede: 'Set battery use to Unrestricted so Android doesn’t stop sharing.',
    summary: 'Keep sharing in the background.',
    cards: [],
    note: {},
    action: 'Allow unrestricted battery',
  },
};
