/**
 * `dispose` — destroy a session (internal).
 *
 * Synchronous: abort signal, mount cleanups (LIFO), `onDispose` hooks (LIFO), completes streams.
 * Use `session[Symbol.asyncDispose]()` to await async dispose hooks.
 *
 * @see Application.dispose
 */

import type { Session } from '../../domain/model/session'
import type { ApplicationRuntime } from '../context'
import { assertOwnedSession } from '../application/isolation'

/** @see Application.dispose */
export function disposeSession(runtime: ApplicationRuntime, session: Session<any, any>): void {
    const owned = assertOwnedSession(runtime, session)
    owned.dispose('explicit')
}
