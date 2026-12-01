/**
 * Validates whether a frontend pathname is an allowed application route.
 * Only the root path `/` is supported for the TapMe admin application.
 * Any other pathname (such as an accidental `/:public_token` missing `/r/`)
 * must render the 404 page without initializing authentication.
 *
 * @param {string} pathname
 * @returns {boolean}
 */
export function isAllowedFrontendRoute(pathname) {
  return pathname === '/'
}

/**
 * Resolves the top-level frontend route state for a given pathname.
 * Ensures unknown paths never mount AuthProvider or trigger /api/auth/me.
 *
 * @param {string} pathname
 * @returns {{ view: 'auth_flow' | 'not_found', shouldCheckAuth: boolean }}
 */
export function resolveFrontendRoute(pathname) {
  if (isAllowedFrontendRoute(pathname)) {
    return { view: 'auth_flow', shouldCheckAuth: true }
  }
  return { view: 'not_found', shouldCheckAuth: false }
}
