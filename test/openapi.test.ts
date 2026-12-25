import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPlugin } from '../src/plugin/plugin.js'
import { PLUGIN_MOUNT_PATH } from '../src/shared/plugin-id.js'
import { fakeApp } from './helpers.js'

interface Operation {
  summary?: string
  parameters?: Array<{ name: string, in: string }>
  requestBody?: unknown
  responses: Record<string, unknown>
}

interface OpenApiDocument {
  openapi: string
  servers: Array<{ url: string }>
  paths: Record<string, Record<string, Operation>>
}

function describePlugin (): { document: OpenApiDocument, mounted: string[] } {
  const plugin = createPlugin(fakeApp() as never)
  const mounted: string[] = []
  const record = (method: string) => (path: string) => {
    mounted.push(`${method} ${path.replace(/:(\w+)/g, '{$1}').replace(/\*/g, '{path}')}`)
  }
  plugin.registerWithRouter?.({ use () {}, route () {}, get: record('get'), post: record('post'), delete: record('delete') } as never)
  return { document: plugin.getOpenApi?.() as OpenApiDocument, mounted }
}

test('the API description covers exactly the routes the plugin mounts', () => {
  const { document, mounted } = describePlugin()
  assert.match(document.openapi, /^3\./)
  assert.deepEqual(document.servers, [{ url: PLUGIN_MOUNT_PATH }])
  const described = Object.entries(document.paths)
    .flatMap(([path, operations]) => Object.keys(operations).map((method) => `${method} ${path}`))
  assert.deepEqual(described.sort(), mounted.sort())
})

test('every described operation declares its path parameters and a success response', () => {
  const { document } = describePlugin()
  for (const [path, operations] of Object.entries(document.paths)) {
    const expected = [...path.matchAll(/\{(\w+)\}/g)].map((match) => match[1])
    for (const [method, operation] of Object.entries(operations)) {
      const label = `${method} ${path}`
      const declared = (operation.parameters ?? []).filter((parameter) => parameter.in === 'path').map((parameter) => parameter.name)
      assert.deepEqual(declared, expected, label)
      assert.ok(operation.summary, label)
      assert.ok(Object.keys(operation.responses).some((status) => status.startsWith('2')), label)
    }
  }
})
