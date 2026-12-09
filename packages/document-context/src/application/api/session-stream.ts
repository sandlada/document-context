/**
 * `sessionAt` / `session$` — nearest session lookup (internal).
 *
 * Only `active` + connected hosts. Not visible during `starting`. `session$` is cold (RX #8): emits
 * current match on subscribe, follows reparenting inside the document without treating it as
 * disconnect.
 *
 * @see Application.sessionAt
 * @see Application.session$
 */

import { Observable } from 'rxjs'
import type { Session } from '../../domain/model/session'
import type { ApplicationRuntime } from '../context'
import { chainFrom } from '../resolution/locator'

/** @see Application.sessionAt */
export function sessionAt(
    runtime: ApplicationRuntime,
    target: unknown,
): Session<any, any> | null {
    const host = runtime.ports.host.scope.hostOf(target)
    if (host === null) {
        return null
    }
    for (const candidate of chainFrom(host)) {
        const session = runtime.sessions.get(candidate)
        if (session === undefined || session.status !== 'active') {
            continue
        }
        if (!runtime.ports.host.connectivity.isConnected(candidate)) {
            continue
        }
        return session
    }
    return null
}

/** @see Application.session$ */
export function sessionStream(
    runtime: ApplicationRuntime,
    target: unknown,
): Observable<Session<any, any> | null> {
    return new Observable<Session<any, any> | null>((subscriber) => {
        let current: Session<any, any> | null = null
        let first = true
        let watching = false
        const stops: (() => void)[] = []
        const watchChain = (): void => {
            for (const stop of stops.splice(0)) {
                stop()
            }
            const host = runtime.ports.host.scope.hostOf(target)
            if (host === null) {
                return
            }
            for (const candidate of chainFrom(host)) {
                stops.push(
                    runtime.ports.host.connectivity.subscribe(candidate, () => {
                        emit()
                    }),
                )
                stops.push(
                    runtime.ports.host.connectivity.subscribeStructure(candidate, () => {
                        emit()
                    }),
                )
            }
        }
        const emit = (): void => {
            const next = sessionAt(runtime, target)
            if (first || next !== current) {
                first = false
                current = next
                subscriber.next(next)
            }
            if (!watching) {
                watching = true
                try {
                    watchChain()
                } finally {
                    watching = false
                }
            }
        }
        const stopSessions = runtime.onSessionsChanged(emit)
        emit()
        return () => {
            stopSessions()
            for (const stop of stops) {
                stop()
            }
        }
    })
}
