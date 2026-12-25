/**
 * Pure reducer over the plugin's ChartLockerConfig shape, driving the
 * configuration panel's working state. It carries no React dependency, so it
 * is exported and unit-tested directly.
 *
 * Every case returns a new object only on a real change, and returns the input
 * state otherwise, so a keystroke that changes nothing does not re-render the
 * panel. Whether the buffer differs from the saved configuration is a value
 * comparison made elsewhere, because an edit and its reverse rebuild a group
 * that holds what it held before.
 */

import type {
  AdvancedConfig,
  ChartLockerConfig,
  ChartsConfig,
  TileCacheConfig
} from './config-types.js'

/** Actions the panel dispatches to mutate its working configuration. */
export type ConfigAction =
  | { type: 'setCacheCapGiB', giB: number }
  | { type: 'setRegionsBudgetGiB', giB: number }
  | { type: 'setChartsPath', path: string }
  | { type: 'setLowData', enabled: boolean }
  | { type: 'setGeocodingEnabled', enabled: boolean }
  | { type: 'setImageTag', tag: string }
  | { type: 'setCacheVolumeSource', path: string }
  | { type: 'discard', config: ChartLockerConfig }

/**
 * Replace one field inside a group, returning the whole config unchanged when
 * the field is already equal. The group object is rebuilt only on a real
 * change, so both the group and the top-level identity stay stable on a no-op.
 */
function setGroupField<
  G extends keyof ChartLockerConfig,
  K extends keyof ChartLockerConfig[G]
> (state: ChartLockerConfig, groupKey: G, fieldKey: K, value: ChartLockerConfig[G][K]): ChartLockerConfig {
  const currentGroup = state[groupKey]
  if (currentGroup[fieldKey] === value) return state
  return { ...state, [groupKey]: { ...currentGroup, [fieldKey]: value } }
}

/**
 * Apply an action to the configuration. Each case returns a new object only
 * when something actually changed and returns the input state otherwise.
 */
export function configReducer (state: ChartLockerConfig, action: ConfigAction): ChartLockerConfig {
  switch (action.type) {
    case 'discard':
      return action.config
    case 'setCacheCapGiB':
      return setGroupField<'tileCache', keyof TileCacheConfig>(state, 'tileCache', 'cacheCapGiB', action.giB)
    case 'setRegionsBudgetGiB':
      return setGroupField<'tileCache', keyof TileCacheConfig>(state, 'tileCache', 'regionsBudgetGiB', action.giB)
    case 'setChartsPath':
      return setGroupField<'charts', keyof ChartsConfig>(state, 'charts', 'path', action.path)
    case 'setLowData':
      return setGroupField<'advanced', keyof AdvancedConfig>(state, 'advanced', 'lowData', action.enabled)
    case 'setGeocodingEnabled':
      return setGroupField<'advanced', keyof AdvancedConfig>(state, 'advanced', 'geocodingEnabled', action.enabled)
    case 'setImageTag':
      return setGroupField<'advanced', keyof AdvancedConfig>(state, 'advanced', 'imageTag', action.tag)
    case 'setCacheVolumeSource':
      return setGroupField<'advanced', keyof AdvancedConfig>(state, 'advanced', 'cacheVolumeSource', action.path)
    default: {
      // Exhaustiveness guard: the switch already covers every ConfigAction, so this is unreachable.
      // Adding a new action without a case fails to compile here rather than silently returning undefined.
      const exhaustive: never = action
      throw new RangeError(`unhandled config action: ${String(exhaustive)}`)
    }
  }
}
