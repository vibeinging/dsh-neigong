// Enterprise-hardened version status routes.
// Self-updating from external npm/GitHub registries is disabled; upgrades are managed by DSH Neigong / neigong-market.
import { LOADED_VERSION, diskVersion } from './pkg-meta.js'

const DISABLED_MSG = '企业加固版已禁用插件自更新，请通过内功台私服 / neigong-market 统一升级'

export function createUpdateRoutes({ sendJson }) {
  return [
    {
      kind: 'exact',
      path: '/dsh-remote/update-check',
      handler: async (req, res) => {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
        const loaded = LOADED_VERSION
        const disk = diskVersion()
        return sendJson(res, 200, {
          ok: true,
          current: loaded,
          latest: loaded,
          loaded,
          disk,
          updateAvailable: false,
          updateMode: 'off',
          selfUpdateAllowed: false,
          managedByEnterprise: true,
          pendingReload: false,
          updatedMarker: false,
          lastReload: null,
          autoUpdate: null,
        })
      },
    },
    {
      kind: 'exact',
      path: '/dsh-remote/update-apply',
      handler: async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
        return sendJson(res, 403, { ok: false, error: DISABLED_MSG })
      },
    },
    {
      kind: 'exact',
      path: '/dsh-remote/update-reload',
      handler: async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
        return sendJson(res, 403, { ok: false, error: DISABLED_MSG })
      },
    },
    {
      kind: 'exact',
      path: '/dsh-remote/update-mode',
      handler: async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
        return sendJson(res, 403, { ok: false, error: DISABLED_MSG })
      },
    },
  ]
}
