/**
 * Coercion of the admin UI's untyped `configuration` prop into a fully
 * populated ChartLockerConfig. Kept React-free so it can be unit-tested
 * directly.
 *
 * The clamps mirror the plugin schema bounds so the panel shows the value the
 * runtime will actually use: an out-of-range or non-numeric stored value falls
 * back to its schema default rather than reaching the container unclamped.
 */

import {
  CACHE_CAP_DEFAULT_GIB,
  CACHE_CAP_MAX_GIB,
  CACHE_CAP_MIN_GIB,
  CACHE_CAP_STEP_GIB,
  REGIONS_BUDGET_DEFAULT_GIB,
  REGIONS_BUDGET_MIN_GIB,
  type ChartLockerConfig
} from './config-types.js'
import { snapToStep } from '../shared/cache-cap.js'
import { migrateLegacyTilecacheTag } from '../shared/tilecache-tag.js'

/** The raw object shape read out of the untyped configuration prop. */
type RawGroup = Record<string, unknown> | undefined

/** Read a group object off the raw config, or undefined when it is absent or not an object. */
function group (raw: Record<string, unknown>, key: string): RawGroup {
  const value = raw[key]
  return typeof value === 'object' && value !== null
    ? value as Record<string, unknown>
    : undefined
}

/**
 * Coerce a value to a whole number clamped to `[min, max]`, falling back to
 * `fallback` when it is not a finite number. A fractional value is truncated,
 * matching the plugin's integer schema fields.
 */
function clampIntGiB (
  value: unknown, min: number, max: number, fallback: number
): number {
  // Number(null) and Number('') are both 0, which would clamp to the minimum instead of falling back to
  // the default, so treat an absent or empty stored value as missing and use the fallback.
  if (value === null || value === undefined || value === '') return fallback
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) return fallback
  let next = Math.trunc(parsed)
  if (next < min) next = min
  if (next > max) next = max
  return next
}

/** Read a trimmed string off the raw group, or '' when it is absent or not a string. */
function readString (raw: RawGroup, key: string): string {
  const value = raw?.[key]
  return typeof value === 'string' ? value.trim() : ''
}

/** Read a boolean off the raw group, falling back when it is absent or malformed. */
function readBoolean (raw: RawGroup, key: string, fallback: boolean): boolean {
  const value = raw?.[key]
  return typeof value === 'boolean' ? value : fallback
}

/**
 * Coerce the admin UI's untyped `configuration` prop into a fully populated
 * ChartLockerConfig. The admin UI passes undefined for a plugin nobody has
 * configured and `{}` for a package enabled by default before its first save;
 * both yield the schema defaults, so the panel opens on the values the plugin
 * would use. Strings are trimmed the way the plugin trims them, so the panel
 * validates and saves the text the runtime will actually read.
 */
export function normalizeConfig (configuration: unknown): ChartLockerConfig {
  const raw = (typeof configuration === 'object' && configuration !== null)
    ? configuration as Record<string, unknown>
    : {}

  const tileCache = group(raw, 'tileCache')
  const charts = group(raw, 'charts')
  const advanced = group(raw, 'advanced')

  // Snap the cap to the 4 GiB step (CACHE_CAP_STEP_GIB) so the slider and the number box agree and the
  // value matches the increment the panel offers. A legacy value stored off the grid (for example 10)
  // shows as the nearest multiple (12); clamping to the bounds afterward keeps the top of the range in range.
  const cacheCapGiB = Math.min(
    CACHE_CAP_MAX_GIB,
    Math.max(
      CACHE_CAP_MIN_GIB,
      snapToStep(
        clampIntGiB(tileCache?.cacheCapGiB, CACHE_CAP_MIN_GIB, CACHE_CAP_MAX_GIB, CACHE_CAP_DEFAULT_GIB),
        CACHE_CAP_STEP_GIB
      )
    )
  )

  return {
    // Keep configuration introduced by newer plugin versions through an edit
    // and save instead of silently erasing data this panel does not understand.
    ...raw,
    tileCache: {
      ...tileCache,
      cacheCapGiB,
      // No upper bound: the plugin clamps a budget above the cache cap down to
      // the cap at start, so the panel accepts any non-negative whole number.
      regionsBudgetGiB: clampIntGiB(
        tileCache?.regionsBudgetGiB,
        REGIONS_BUDGET_MIN_GIB,
        Number.MAX_SAFE_INTEGER,
        REGIONS_BUDGET_DEFAULT_GIB
      )
    },
    charts: {
      ...charts,
      path: readString(charts, 'path')
    },
    advanced: {
      ...advanced,
      ...(advanced?.lowData === undefined ? {} : { lowData: readBoolean(advanced, 'lowData', false) }),
      geocodingEnabled: readBoolean(advanced, 'geocodingEnabled', true),
      imageTag: migrateLegacyTilecacheTag(readString(advanced, 'imageTag')) ?? '',
      cacheVolumeSource: readString(advanced, 'cacheVolumeSource')
    }
  }
}
