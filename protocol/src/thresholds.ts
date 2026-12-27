/**
 * Single source of truth for time limits and the camera-footprint assumption.
 * Freshness is computed from these numbers; do not copy them into components.
 */
export const THRESHOLDS = {
  /** Age at or under this is live. */
  freshnessLiveMs: 3_000,
  /** Age at or under this (and over live) is delayed. Older is stale. */
  freshnessDelayedMs: 8_000,
  /** Video frames use a shorter window because a still picture must not look live. */
  videoLiveMs: 2_000,
  videoDelayedMs: 5_000,
  /** Connected person who has not moved for this long is "still", not "disconnected". */
  stationaryMs: 60_000,
  /** How far back a late joiner's "understand the scene" summary looks. */
  lateJoinWindowMs: 120_000,
  /** Battery at or under this percent raises "returning soon". The simulator does not auto-return. */
  lowBatteryPercent: 25,
  /** Client should not report the same position more often than this. */
  positionMinIntervalMs: 2_000,
  /** Server writes a drone position sample at this interval, and once more when the incident ends. */
  droneSampleMs: 5_000,
  /**
   * ASSUMPTION: the camera looks along vehicle yaw, with a fixed 60° horizontal
   * field of view and an 80 m ground range. The simulator does not publish a real footprint.
   */
  cameraFovDeg: 60,
  cameraRangeM: 80,
} as const;

export type Freshness = 'live' | 'delayed' | 'stale' | 'disconnected' | 'unavailable';

export function classifyAge(
  ageMs: number | null,
  hasValue: boolean,
  viewerConnected: boolean,
  limits: { liveMs: number; delayedMs: number } = {
    liveMs: THRESHOLDS.freshnessLiveMs,
    delayedMs: THRESHOLDS.freshnessDelayedMs,
  },
): Freshness {
  if (!viewerConnected) return 'disconnected';
  if (!hasValue || ageMs == null || !Number.isFinite(ageMs)) return 'unavailable';
  const age = Math.max(0, ageMs);
  if (age <= limits.liveMs) return 'live';
  if (age <= limits.delayedMs) return 'delayed';
  return 'stale';
}
