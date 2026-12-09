/**
 * Context Protocol request handler for active sessions.
 */

import type { ContextRequestDetail } from '../../domain/ports/scope-transport'
import type { TokenLike } from '../../domain/model/token'
import type { ApplicationRuntime } from '../context'
import type { SessionRuntime } from '../session'
import { resolveProviderValue } from './factory-runner'
import { lastSingleRegistration } from './locator'
import { recordLocalMultiCapture } from './protocol-bridge'

/**
 * Create the Context Protocol request handler of an active session.
 *
 * The handler answers `context-request` events for the public tokens this session provides. A
 * single-value request sets `detail.resolved` so that farther providers skip it — nearest-wins
 * never depends on `stopPropagation()`.
 *
 * @param runtime - The application runtime.
 * @param session - The session that owns the handler.
 * @returns The handler.
 */
export function createRequestHandler(
    runtime: ApplicationRuntime,
    session: SessionRuntime<any>,
): (detail: ContextRequestDetail) => void {
    return (detail: ContextRequestDetail): void => {
        const token = detail.context as TokenLike
        if (detail.multi === true) {
            const registrations = session.blueprint.providers.filter(
                (registration) =>
                    registration.token === token &&
                    registration.multi &&
                    runtime.singletons.accepts(session, registration),
            )
            const capture = runtime.activeMultiCaptures.get(detail)
            if (capture !== undefined) {
                recordLocalMultiCapture(capture, session, registrations, detail)
                return
            }
            for (const registration of registrations) {
                detail.callback(resolveProviderValue(runtime, session, registration))
            }
            return
        }
        if (detail.resolved === true) {
            return
        }
        const probe = runtime.activeSingleProbes.get(detail)
        if (probe !== undefined && probe.stopAt === session) {
            probe.reachedLocal = true
            detail.resolved = true
            return
        }
        const registration = lastSingleRegistration(session, token)
        if (registration === undefined) {
            return
        }
        const owned = runtime.singletons.resolveSingle(session, registration)
        if (owned === undefined || owned.session.status !== 'active') {
            return
        }
        detail.callback(resolveProviderValue(runtime, owned.session, owned.registration))
        detail.resolved = true
    }
}
