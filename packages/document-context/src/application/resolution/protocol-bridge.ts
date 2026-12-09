/**
 * Context Protocol bridge for cross-bundle and interleaved resolution.
 *
 * Dispatches `context-request` events across the host scope, probes for nearer foreign single-value
 * providers, and captures interleaved local/foreign multi-value groups in DOM bubbling order.
 */

import type { ProviderRegistration } from '../../domain/model/blueprint'
import type { ContextRequestDetail } from '../../domain/ports/scope-transport'
import { contextRequestSource } from '../../domain/ports/scope-transport'
import type { Host } from '../../domain/model/session'
import type { TokenLike } from '../../domain/model/token'
import type {
    ApplicationRuntime,
    MultiCaptureGroup,
    MultiCaptureState,
    SingleProbeState,
} from '../context'
import type { SessionRuntime } from '../session'
import { chainFrom, joinsInFlight, type MultiGroup } from './locator'

/**
 * Dispatch a `context-request` through the Context Protocol bus.
 *
 * @param runtime - The application runtime.
 * @param from - The host the request originates from.
 * @param token - The token to request. Private tokens never leave the application.
 * @param multi - Whether every provider should answer.
 * @returns The values collected during the dispatch.
 */
export function dispatchRequest(
    runtime: ApplicationRuntime,
    from: Host,
    token: TokenLike,
    multi: boolean,
): unknown[] {
    if (typeof token !== 'string') {
        return []
    }
    const values: unknown[] = []
    const detail: ContextRequestDetail = {
        context: token,
        multi,
        callback: (value: unknown) => {
            values.push(value)
        },
    }
    runtime.ports.host.scope.request(from, detail)
    return values
}

/**
 * Dispatch a multi-value `context-request`, keeping each host's callbacks together.
 *
 * Reversing the result reverses host groups only. Values from one host stay in registration order.
 *
 * @param runtime - The application runtime.
 * @param from - The host the request originates from.
 * @param token - The token to request.
 * @returns The values grouped by host, nearest group first.
 */
export function dispatchMultiRequest(
    runtime: ApplicationRuntime,
    from: Host,
    token: TokenLike,
): unknown[][] {
    if (typeof token !== 'string') {
        return []
    }
    const groups: unknown[][] = []
    let currentSource: unknown
    let currentGroup: unknown[] | undefined
    const detail: ContextRequestDetail = {
        context: token,
        multi: true,
        callback: (value: unknown) => {
            const source = (detail as ContextRequestDetail & Record<symbol, unknown>)[
                contextRequestSource
            ]
            if (currentGroup === undefined || source === undefined || source !== currentSource) {
                currentGroup = [value]
                groups.push(currentGroup)
                currentSource = source
            } else {
                currentGroup.push(value)
            }
        },
    }
    runtime.ports.host.scope.request(from, detail)
    return groups
}

/**
 * Collect multi-value local and foreign provider groups in bottom-to-top DOM bubbling order.
 *
 * Authoritative scopes and private symbol tokens stay strictly local without dispatching DOM events.
 *
 * @param runtime - The application runtime.
 * @param from - The host the request originates from.
 * @param token - The token to collect.
 * @param origin - The session that started the resolution, if any.
 * @param allowInFlight - Whether `starting` ancestors with joinable in-flight factories qualify.
 * @returns Captured groups ordered from `from` upward along the scope chain.
 */
export function collectInterleavedMultiGroups(
    runtime: ApplicationRuntime,
    from: Host,
    token: TokenLike,
    origin: SessionRuntime<any> | null,
    allowInFlight = false,
): MultiCaptureGroup[] {
    const localGroups: MultiGroup[] = []
    for (const host of chainFrom(from)) {
        const session = runtime.sessions.get(host)
        if (session === undefined || session.isDisposed) {
            continue
        }
        const isOriginOrActive = session.status === 'active' || session === origin
        if (!isOriginOrActive && !(allowInFlight && session.status === 'starting')) {
            continue
        }
        const registrations = session.blueprint.providers.filter(
            (registration) =>
                registration.token === token &&
                registration.multi &&
                runtime.singletons.accepts(session, registration) &&
                (isOriginOrActive ||
                    (session.resolving.has(registration) && joinsInFlight(session, registration))),
        )
        if (registrations.length === 0) {
            continue
        }
        if (!localGroups.some((group) => group.session === session)) {
            localGroups.push({ session, registrations })
        }
    }
    if (runtime.ports.host.scope.authoritative || typeof token !== 'string') {
        return localGroups.map(
            (group): MultiCaptureGroup => ({
                kind: 'local',
                session: group.session,
                registrations: group.registrations,
            }),
        )
    }

    const capture: MultiCaptureState = {
        groups: [],
        visitedLocalSessions: new Set(),
        foreignBySource: new Map(),
    }
    const detail: ContextRequestDetail = {
        context: token,
        multi: true,
        callback: (value: unknown) => {
            const source = (detail as ContextRequestDetail & Record<symbol, unknown>)[
                contextRequestSource
            ]
            if (source !== undefined) {
                let existing = capture.foreignBySource.get(source)
                if (existing === undefined) {
                    existing = { kind: 'foreign', source, values: [value] }
                    capture.foreignBySource.set(source, existing)
                    capture.groups.push(existing)
                } else {
                    existing.values.push(value)
                }
            } else {
                capture.groups.push({ kind: 'foreign', source: undefined, values: [value] })
            }
        },
    }
    runtime.activeMultiCaptures.set(detail, capture)
    const tempDetaches: (() => void)[] = []
    for (const group of localGroups) {
        if (group.session.status !== 'starting') {
            continue
        }
        const detach = runtime.ports.host.scope.onRequest(
            group.session.adapterHost,
            (incoming) => {
                if (incoming !== detail) {
                    return
                }
                recordLocalMultiCapture(capture, group.session, group.registrations, incoming)
            },
        )
        tempDetaches.push(detach)
    }
    try {
        runtime.ports.host.scope.request(from, detail)
    } finally {
        for (const detach of tempDetaches) {
            detach()
        }
        runtime.activeMultiCaptures.delete(detail)
    }
    for (const group of localGroups) {
        if (!capture.visitedLocalSessions.has(group.session)) {
            capture.visitedLocalSessions.add(group.session)
            capture.groups.push({
                kind: 'local',
                session: group.session,
                registrations: group.registrations,
            })
        }
    }
    return capture.groups
}

/**
 * Record a local session's multi-value registrations during an active interleaved capture.
 *
 * @param capture - The active multi-capture state.
 * @param session - The local session reached by the request.
 * @param registrations - The matching multi-value registrations on that session.
 * @param detail - The in-flight context request detail.
 */
export function recordLocalMultiCapture(
    capture: MultiCaptureState,
    session: SessionRuntime<any>,
    registrations: readonly ProviderRegistration[],
    detail: ContextRequestDetail,
): void {
    if (!capture.visitedLocalSessions.has(session)) {
        capture.visitedLocalSessions.add(session)
        if (registrations.length > 0) {
            capture.groups.push({ kind: 'local', session, registrations })
        }
    }
    ;(detail as ContextRequestDetail & Record<symbol, unknown>)[contextRequestSource] = undefined
}

/**
 * Probe the DOM scope chain between `from` and `stopAt` to see whether an external Context
 * Protocol listener intercepts a single-value request before it reaches the local provider.
 *
 * @param runtime - The application runtime.
 * @param from - The host the request originates from.
 * @param stopAt - The nearest local session along `from`'s scope chain.
 * @param token - The token to probe.
 * @returns The first external answer if intercepted before `stopAt`, otherwise `{ answered: false }`.
 */
export function probeForeignBeforeLocal(
    runtime: ApplicationRuntime,
    from: Host,
    stopAt: SessionRuntime<any>,
    token: TokenLike,
): { readonly answered: true; readonly value: unknown } | { readonly answered: false } {
    if (
        runtime.ports.host.scope.authoritative ||
        typeof token !== 'string' ||
        stopAt.adapterHost === from
    ) {
        return { answered: false }
    }
    const values: unknown[] = []
    const probe: SingleProbeState = { stopAt, reachedLocal: false }
    const detail: ContextRequestDetail = {
        context: token,
        multi: false,
        callback: (value: unknown) => {
            if (!probe.reachedLocal) {
                values.push(value)
            }
        },
    }
    runtime.activeSingleProbes.set(detail, probe)
    let detachTemp: (() => void) | undefined
    if (stopAt.status === 'starting') {
        detachTemp = runtime.ports.host.scope.onRequest(stopAt.adapterHost, (incoming) => {
            if (incoming === detail) {
                probe.reachedLocal = true
                incoming.resolved = true
            }
        })
    }
    try {
        runtime.ports.host.scope.request(from, detail)
    } finally {
        detachTemp?.()
        runtime.activeSingleProbes.delete(detail)
    }
    if (values.length > 0) {
        return { answered: true, value: values[0] }
    }
    return { answered: false }
}
