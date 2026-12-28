/**
 * What the app hands its home screen widgets, which run without JavaScript
 * (`modules/iroh-location/rust/src/widget_scene.rs` reads it on both platforms).
 *
 * Names, sigils and colours for the friends a widget may show; the tile server's address, so a
 * widget fetches map tiles the way the app does; and our own exploration: the hexes walked and
 * how many were new on each day of this week. Nothing in it says where a friend is. A widget
 * gets positions from the session store, one per friend, and keeps none.
 */
import type { ExplorationStore } from '@/features/map/exploration/exploration-store';

export interface WidgetPerson {
  readonly endpointId: string;
  readonly handle: string;
  readonly sigil?: string;
  readonly color?: string;
}

/** The start of this week, Monday 00:00 local time. */
export function weekStart(now: Date): number {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  return start.getTime();
}

/** New hexes per day this week, Monday first. */
export function weekCounts(firstSeen: readonly number[], now: Date): number[] {
  const start = new Date(weekStart(now));
  const week = [0, 0, 0, 0, 0, 0, 0];
  for (const ts of firstSeen) {
    const at = new Date(ts);
    const day = Math.round(
      (new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime() - start.getTime()) /
        86_400_000
    );
    if (day >= 0 && day < 7) week[day] += 1;
  }
  return week;
}

export async function buildWidgetData(
  friends: readonly WidgetPerson[],
  exploration: Pick<ExplorationStore, 'exportCells' | 'firstSeenSince'>,
  tileUrl: string | undefined,
  now: Date = new Date()
): Promise<string> {
  const [explored, firstSeen] = await Promise.all([
    exploration.exportCells().catch(() => []),
    exploration.firstSeenSince(weekStart(now)).catch(() => []),
  ]);
  return JSON.stringify({
    tileUrl: tileUrl ?? '',
    friends: Object.fromEntries(
      friends.map((f) => [f.endpointId, { name: f.handle, sigil: f.sigil, color: f.color }])
    ),
    explored,
    week: weekCounts(firstSeen, now),
  });
}
