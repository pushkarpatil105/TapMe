import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isAllowedFrontendRoute, resolveFrontendRoute } from './route-guard.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

describe('TapMe Phase 1C.2.9 — Unknown Route Protection & 404 Handling', () => {
  describe('1. Explicit Frontend Route Guard', () => {
    it('allows root path / to mount AuthProvider and AuthFlow', () => {
      assert.strictEqual(isAllowedFrontendRoute('/'), true)
      const resolved = resolveFrontendRoute('/')
      assert.deepStrictEqual(resolved, { view: 'auth_flow', shouldCheckAuth: true })
    })

    it('routes /:random-token to NotFoundPage without checking auth (authenticated or not)', () => {
      const tokenPaths = ['/abc123def456ghi789', '/u4W7r-k0b8s_k9A1B2C3D4E5', '/some-token']
      for (const path of tokenPaths) {
        assert.strictEqual(isAllowedFrontendRoute(path), false)
        const resolved = resolveFrontendRoute(path)
        assert.deepStrictEqual(resolved, { view: 'not_found', shouldCheckAuth: false })
      }
    })

    it('routes unknown nested paths and unsupported routes to NotFoundPage', () => {
      const unknownPaths = [
        '/unknown/path',
        '/dashboard',
        '/login',
        '/admin/settings',
        '/r/missing-proxy',
        '/index.html',
        '',
        null,
        undefined,
      ]
      for (const path of unknownPaths) {
        assert.strictEqual(isAllowedFrontendRoute(path), false)
        const resolved = resolveFrontendRoute(path)
        assert.strictEqual(resolved.view, 'not_found')
        assert.strictEqual(resolved.shouldCheckAuth, false)
      }
    })

    it('checks pathname in App.jsx before mounting AuthProvider so /api/auth/me is never called on unknown routes', () => {
      const appSource = readFileSync(resolve(__dirname, '../App.jsx'), 'utf-8')
      const guardCallIdx = appSource.indexOf('isAllowedFrontendRoute(')
      const authProviderIdx = appSource.indexOf('<AuthProvider>')
      const notFoundIdx = appSource.indexOf('<NotFoundPage />')

      assert.ok(guardCallIdx !== -1, 'App.jsx must call isAllowedFrontendRoute')
      assert.ok(authProviderIdx !== -1, 'App.jsx must render AuthProvider for root')
      assert.ok(notFoundIdx !== -1, 'App.jsx must render NotFoundPage for unknown routes')
      assert.ok(
        guardCallIdx < authProviderIdx,
        'Pathname guard must run before AuthProvider is mounted'
      )
    })
  })

  describe('2. NotFoundPage & Static 404.html Safety', () => {
    it('NotFoundPage renders 404 and Page not found with no home link or navigation button', () => {
      const notFoundSource = readFileSync(
        resolve(__dirname, '../components/NotFoundPage.jsx'),
        'utf-8'
      )
      assert.match(notFoundSource, /404/)
      assert.match(notFoundSource, /Page not found/)
      assert.doesNotMatch(notFoundSource, /href\s*=/)
      assert.doesNotMatch(notFoundSource, /<a[\s>]/i)
      assert.doesNotMatch(notFoundSource, /<button[\s>]/i)
      assert.doesNotMatch(notFoundSource, /Return to Home/i)
      assert.doesNotMatch(notFoundSource, /\/api\//)
      assert.doesNotMatch(notFoundSource, /tapme_session/)
    })

    it('frontend/public/404.html exists with clean 404 content and no home link or navigation button', () => {
      const public404Path = resolve(__dirname, '../../public/404.html')
      assert.strictEqual(existsSync(public404Path), true, 'frontend/public/404.html must exist')

      const html = readFileSync(public404Path, 'utf-8')
      assert.match(html, /404/)
      assert.match(html, /Page not found/)
      assert.doesNotMatch(html, /href\s*=/)
      assert.doesNotMatch(html, /<a[\s>]/i)
      assert.doesNotMatch(html, /<button[\s>]/i)
      assert.doesNotMatch(html, /Return to Home/i)
      assert.doesNotMatch(html, /http-equiv\s*=\s*["']refresh["']/i)
      assert.doesNotMatch(html, /\/api\//)
      assert.doesNotMatch(html, /tapme_session/)
    })
  })

  describe('3. Production Build Output Verification', () => {
    it('copies 404.html and preserves _routes.json in frontend/dist when built', () => {
      const distDir = resolve(__dirname, '../../dist')
      if (!existsSync(distDir)) {
        // Dist may not exist before build in a clean checkout
        return
      }
      const dist404Path = resolve(distDir, '404.html')
      const distRoutesPath = resolve(distDir, '_routes.json')

      assert.strictEqual(existsSync(dist404Path), true, 'frontend/dist/404.html must exist')
      assert.strictEqual(existsSync(distRoutesPath), true, 'frontend/dist/_routes.json must exist')

      const routes = JSON.parse(readFileSync(distRoutesPath, 'utf-8'))
      assert.deepStrictEqual(routes.include, ['/api/*', '/api', '/r/*', '/r'])
    })
  })
})
