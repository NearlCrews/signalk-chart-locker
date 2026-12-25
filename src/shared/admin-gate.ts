import type { ServerAPI } from '@signalk/server-api'

// Signal K mounts registerWithRouter's root under the server admin middleware.
// Only the unscoped root may authorize management registration. A scoped router
// or an incomplete host must never be used as the management fallback.
const registered = new WeakSet<object>()

export function bindAdminRouter (app: ServerAPI, router: object): void {
  const root = router as { access?: unknown, use?: unknown, route?: unknown }
  if (typeof root.access === 'function' || (typeof root.use === 'function' && typeof root.route === 'function')) {
    registered.add(app)
  } else {
    registered.delete(app)
  }
}

export function ensureApiAdminGate (app: ServerAPI): boolean {
  return registered.has(app)
}
