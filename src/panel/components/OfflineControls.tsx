import { useCallback, useEffect, useState, type ReactElement } from 'react'
import { Badge, Button, Checkbox, Cluster, CollapsibleSection, LabeledField, RelativeAge, Stack, Text, TextInput } from 'signalk-nearlcrews-ui'
import type { PositionWarmSettings, SavedRegion } from '../../runtime/regions-store.js'
import { PLUGIN_MOUNT_PATH } from '../../shared/plugin-id.js'
import { isRecord } from '../../shared/record.js'
import { describeError, useAbortableFetch } from '../hooks/use-abortable-fetch.js'

const api = PLUGIN_MOUNT_PATH + '/api'
interface Source { id: string, title: string }
interface Chart { identifier: string, fileName: string, name: string, description: string, scale: number }
interface Region extends SavedRegion { stopReason?: 'cancelled' | 'diskPressure', tileCount?: number, oldestFetchedAt?: number | null }
type Submit = (path: string, data?: unknown, method?: string) => void

function Fields ({ values, update }: { values: Record<string, string>, update: (fields: Record<string, string>) => void }): ReactElement {
  return (
    <Stack gap={2}>
      {Object.entries(values).map(([label, value]) =>
        <LabeledField key={label} label={label} layout='inline'>
          <TextInput value={value} onChange={event => update({ ...values, [label]: event.currentTarget.value })} />
        </LabeledField>
      )}
    </Stack>
  )
}

function Sources ({ catalog, selection, change }: { catalog: Source[], selection: string[], change: (ids: string[]) => void }): ReactElement {
  const [filter, setFilter] = useState('')
  return (
    <Stack gap={2}>
      <LabeledField label='Filter chart sources' layout='inline'>
        <TextInput value={filter} onChange={event => setFilter(event.currentTarget.value)} />
      </LabeledField>
      <Text>{selection.length > 0 ? selection.join(', ') : 'No sources selected'}</Text>
      <div style={{ maxHeight: '15rem', overflowY: 'auto' }}>
        {catalog.filter(source => (source.title + ' ' + source.id).toLowerCase().includes(filter.toLowerCase())).map(source =>
          <Checkbox
            key={source.id} label={source.title} checked={selection.includes(source.id)}
            onChange={event => change(event.currentTarget.checked ? [...selection, source.id] : selection.filter(id => id !== source.id))}
          />
        )}
      </div>
    </Stack>
  )
}

function PositionForm ({ settings, catalog, submit, busy }: { settings: PositionWarmSettings, catalog: Source[], submit: Submit, busy: boolean }): ReactElement {
  const [enabled, setEnabled] = useState(settings.enabled)
  const [sources, setSources] = useState(settings.sources)
  const [fields, setFields] = useState<Record<string, string>>({
    'Radius (m)': String(settings.radiusMeters),
    'Move threshold (m)': String(settings.moveThresholdMeters),
    'Interval (s)': String(settings.intervalSecs),
    'Base zoom': String(settings.baseZoom)
  })
  return (
    <Stack gap={2}>
      <Checkbox label='Warm charts around the boat' checked={enabled} onChange={event => setEnabled(event.currentTarget.checked)} />
      <Fields values={fields} update={setFields} />
      <Sources catalog={catalog} selection={sources} change={setSources} />
      <Button
        disabled={busy || Object.values(fields).some(value => !value.trim())} onClick={() => submit('/position-warm/config', {
          positionWarm: { enabled, sources, radiusMeters: Number(fields['Radius (m)']), moveThresholdMeters: Number(fields['Move threshold (m)']), intervalSecs: Number(fields['Interval (s)']), baseZoom: Number(fields['Base zoom']) }
        })}
      >Apply position warming
      </Button>
    </Stack>
  )
}

function ChartForm ({ chart, submit, busy }: { chart: Chart, submit: Submit, busy: boolean }): ReactElement {
  const [fields, setFields] = useState<Record<string, string>>({ Name: chart.name, Description: chart.description ?? '', Scale: String(chart.scale ?? '') })
  return (
    <Stack gap={2}>
      <Text>{chart.fileName}</Text>
      <Fields values={fields} update={setFields} />
      <Button
        disabled={busy} onClick={() => submit('/charts/' + encodeURIComponent(chart.identifier) + '/override', {
          name: fields.Name, description: fields.Description, ...(fields.Scale ? { scale: Number(fields.Scale) } : {})
        })}
      >Apply chart override
      </Button>
    </Stack>
  )
}

function Manager (): ReactElement {
  const fetcher = useAbortableFetch()
  const [regions, setRegions] = useState<Region[]>([])
  const [catalog, setCatalog] = useState<Source[]>([])
  const [charts, setCharts] = useState<Chart[]>([])
  const [position, setPosition] = useState<PositionWarmSettings>()
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [fields, setFields] = useState<Record<string, string>>({ 'Region name': '', West: '', South: '', East: '', North: '', 'Minimum zoom': '6', 'Maximum zoom': '12' })
  const [selected, setSelected] = useState<string[]>([])
  const [archive, setArchive] = useState('')
  const [confirm, setConfirm] = useState<string>()
  const [section, setSection] = useState('')
  const refresh = useCallback(async () => {
    const rows = await fetcher.fetchJson(api + '/regions')
    if (!Array.isArray(rows) || !rows.every(row => isRecord(row) && typeof row.id === 'string' && typeof row.name === 'string' && Array.isArray(row.sourceIds))) throw new Error('Invalid saved regions')
    if (!fetcher.canceled()) setRegions(rows as Region[])
  }, [fetcher])
  const failure = useCallback((error: unknown) => {
    if (!fetcher.abandoned(error)) setMessage('Request failed. ' + describeError(error))
  }, [fetcher])
  useEffect(() => {
    refresh().catch(failure)
    fetcher.fetchJson(api + '/sources').then(data => {
      if (!Array.isArray(data) || !data.every(item => isRecord(item) && typeof item.id === 'string' && typeof item.title === 'string')) throw new Error('Invalid source catalog')
      if (!fetcher.canceled()) setCatalog(data as Source[])
    }).catch(failure)
    fetcher.fetchJson(api + '/position-warm/config').then(data => {
      if (!isRecord(data) || !Array.isArray(data.sources)) throw new Error('Position settings unavailable')
      if (!fetcher.canceled()) setPosition(data as unknown as PositionWarmSettings)
    }).catch(failure)
  }, [fetcher, refresh, failure])
  useEffect(() => {
    if (section !== 'Chart overrides') return
    fetcher.fetchJson(api + '/charts').then(data => {
      if (isRecord(data) && Array.isArray(data.charts) && !fetcher.canceled()) setCharts(data.charts as Chart[])
    }).catch(failure)
  }, [section, fetcher, failure])
  useEffect(() => {
    if (!regions.some(row => row.status === 'downloading')) return
    const timer = setTimeout(() => { refresh().catch(failure) }, 2500)
    return () => clearTimeout(timer)
  }, [regions, refresh, failure])
  const submit: Submit = (path, data, method = 'POST') => {
    setBusy(true)
    setMessage('Working…')
    setConfirm(undefined)
    const init = data === undefined ? { method } : { method, body: JSON.stringify(data), headers: { 'Content-Type': 'application/json' } }
    fetcher.request(api + path, init, 610_000).then(async response => {
      const result: unknown = response.status === 204 ? null : await response.json()
      if (fetcher.canceled()) return
      if (isRecord(result) && typeof result.archive === 'string') {
        setArchive(result.archive)
        setMessage('Exported ' + result.archive + '.clr to the cache volume.')
      } else if (path === '/cache/integrity') {
        setMessage(isRecord(result) && result.ok === true ? 'Database integrity check passed.' : 'Integrity check failed. Preserve the database before recovery.')
      } else setMessage(response.status === 202 ? 'Download accepted. Waiting for status.' : 'Request completed.')
      if (path === '/position-warm/config' && isRecord(data)) setPosition(data.positionWarm as PositionWarmSettings)
      await refresh()
    }).catch(failure).finally(() => { if (!fetcher.canceled()) setBusy(false) })
  }
  return (
    <Stack gap={3}>
      <Text>These operations apply immediately. Closing this section discards edits you have not applied.</Text>
      <div role='status' style={{ overflowWrap: 'anywhere' }}>{message}</div>
      {regions.length === 0 && <Text>No saved regions found.</Text>}
      {regions.map(row => {
        const path = '/regions/' + encodeURIComponent(row.id)
        const downloading = row.status === 'downloading'
        return (
          <Stack key={row.id} gap={2}>
            <Cluster><Text>{row.name}</Text><Badge tone={row.status === 'ready' ? 'neutral' : 'warning'}>{row.stopReason === 'diskPressure' ? 'Low disk space' : row.stopReason ?? row.status}</Badge></Cluster>
            <Text>{row.sourceIds.join(', ')} · Zoom {row.minzoom}–{row.maxzoom} · {row.tileCount ?? 'Unknown'} tiles</Text>
            {row.oldestFetchedAt != null && <Text>Oldest tile checked <RelativeAge since={row.oldestFetchedAt * 1000} /></Text>}
            {row.lastAttemptAt != null && row.status !== 'ready' && <Text>Last attempt <RelativeAge since={row.lastAttemptAt * 1000} /></Text>}
            {row.lastDownloadedAt != null && <Text>Last complete download <RelativeAge since={row.lastDownloadedAt * 1000} /></Text>}
            <Cluster gap={3}>
              <Button disabled={busy} onClick={() => submit(path + (downloading ? '/cancel' : '/redownload'))}>{downloading ? 'Cancel download' : row.status === 'ready' ? 'Refresh region' : 'Resume download'}</Button>
              {row.status === 'ready' && <Button disabled={busy} onClick={() => submit(path + '/export')}>Export</Button>}
              <Button disabled={busy} onClick={() => confirm === row.id ? submit(path, undefined, 'DELETE') : setConfirm(row.id)}>{confirm === row.id ? 'Confirm delete' : 'Delete region'}</Button>
              {confirm === row.id && <Button onClick={() => setConfirm(undefined)}>Keep region</Button>}
            </Cluster>
          </Stack>
        )
      })}
      <Cluster gap={3}>
        {['New region', 'Position warming', 'Chart overrides', 'Import archive'].map(label =>
          <Button key={label} onClick={() => setSection(section === label ? '' : label)}>{label}</Button>
        )}
        <Button disabled={busy} onClick={() => submit('/cache/integrity')}>Check database</Button>
        <Button disabled={busy} onClick={() => { refresh().catch(failure) }}>Reload regions</Button>
      </Cluster>
      {section === 'New region' && (
        <Stack gap={2}>
          <Text>Enter bounds in decimal degrees. Use negative values for west and south.</Text>
          <Fields values={fields} update={setFields} />
          <Sources catalog={catalog} selection={selected} change={setSelected} />
          <Button
            variant='primary' disabled={busy || !selected.length || Object.values(fields).some(value => !value.trim())}
            onClick={() => submit('/regions', { name: fields['Region name'], bbox: [fields.West, fields.South, fields.East, fields.North].map(Number), minzoom: Number(fields['Minimum zoom']), maxzoom: Number(fields['Maximum zoom']), sourceIds: selected })}
          >Download region
          </Button>
        </Stack>
      )}
      {section === 'Position warming' && position !== undefined && <PositionForm settings={position} catalog={catalog} submit={submit} busy={busy} />}
      {section === 'Chart overrides' && charts.length === 0 && <Text>No local charts available.</Text>}
      {section === 'Chart overrides' && charts.map(chart => <ChartForm key={chart.identifier} chart={chart} busy={busy} submit={submit} />)}
      {section === 'Import archive' && (
        <Stack gap={2}>
          <Text>Copy the trusted .clr file beside cache.sqlite. Enter the filename without its extension.</Text>
          <LabeledField label='Archive ID'><TextInput value={archive} onChange={event => setArchive(event.currentTarget.value)} /></LabeledField>
          <Button disabled={busy || !archive.trim()} onClick={() => submit('/regions/import', { archive: archive.trim() })}>Import region</Button>
        </Stack>
      )}
    </Stack>
  )
}

export function OfflineControls (): ReactElement {
  const [open, setOpen] = useState(false)
  return <CollapsibleSection title='Saved regions and offline charts' open={open} onOpenChange={setOpen}>{open && <Manager />}</CollapsibleSection>
}
