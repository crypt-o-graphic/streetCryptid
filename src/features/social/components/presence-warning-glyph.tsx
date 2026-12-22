import { SymbolView } from 'expo-symbols';

/**
 * The triangle beside a friend's name when their own phone said something is wrong on its side
 * (`presenceWarning`): location set to While Using, a low battery, approximate location. The
 * sentence goes in the status line and the accessibility label; this only marks the row.
 */
export function PresenceWarningGlyph({ color, size = 13 }: { color: string; size?: number }) {
  return (
    <SymbolView
      accessible={false}
      name={{
        ios: 'exclamationmark.triangle.fill',
        android: 'warning',
        web: 'warning',
      }}
      size={size}
      tintColor={color}
    />
  );
}
