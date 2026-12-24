// GENERATED from permissions.md by `just copy`. Edit the Markdown, not this file.
import type { PermissionStepId } from '@/features/social/core/permission-steps';
import type { PageCopyText, StepCopyText } from './parse-copy';

export const PERMISSIONS_PAGE_COPY: PageCopyText = {
  title: 'Permissions',
  titleSingle: 'One permission',
  subtitle: 'streetCryptid works best with everything on. You can change this later in Settings.',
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
    lede: 'streetCryptid uses your location to share it with friends and fill in your map, even when the app is closed or not in use.\n\nOnly friends you’ve paired with can see it.',
    summary: 'Share with friends and fill in your map.',
    cards: [],
    note: {},
    action: 'Turn on location',
  },
  'background-location': {
    name: 'Location all the time',
    lede: 'Keeps your map and your friends up to date while the app is closed.',
    summary: 'Stay on the map while the app is closed.',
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
    lede: 'Android makes us show a notification while you’re sharing in the background.',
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
