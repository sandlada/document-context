/**
 * SSR port.
 *
 * Placeholder hosts are **always connected** for lifecycle purposes: no suspend/resume, no
 * `context-request` bus. Request end → `dispose(session)` → `Application.release()`. One
 * `createApplication` per HTTP request so singletons never leak across requests.
 */

import type { ServerHost } from '../model/session'

export interface SsrPort {
    /**
     * Create a placeholder host for one request.
     *
     * @returns A placeholder host that can be passed to `mount`.
     */
    createHost(): ServerHost
}
