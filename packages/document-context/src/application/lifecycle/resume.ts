/**
 * Suspension and resuscitation.
 *
 * A keyed session that lost its host is suspended: the state, the scoped dependencies and the
 * open `state$` subscriptions survive. Within the TTL the same token may come back on another
 * connected host and resume.
 */

import { DocumentContextError } from '../../domain/model/errors'
import type { Host } from '../../domain/model/session'
import type { ApplicationRuntime } from '../context'
import type { SessionRuntime } from '../session'
import { schedulePendingRetry } from '../pending'
import { watchConnectivity } from './disconnect'
import { settleHooks } from './hooks'

/**
 * Keep a keyed session in the suspension table and arm its TTL.
 *
 * @param runtime - The application runtime.
 * @param session - The suspended session.
 */
function armSuspensionTimer(runtime: ApplicationRuntime, session: SessionRuntime<any>): void {
    const token = session.token
    if (token !== null && !runtime.keyed.has(token)) {
        runtime.keyed.set(token, session)
        runtime.suspendedOrder.push(token)
    }
    if (token === null || session.pinned) {
        enforceSuspensionCap(runtime)
        return
    }
    const cancel = runtime.ports.host.scheduler.timeout(() => {
        session.dispose('ttl')
        runtime.notifySessionsChanged()
    }, session.suspensionTtlMs)
    session.setSuspensionTimer(cancel)
    enforceSuspensionCap(runtime)
}

/**
 * Keep a keyed session suspended when resume cannot activate.
 *
 * The host disconnected before `active`. `onSuspend` for this departure already ran, or the session
 * was already suspended, so this does not run the hooks again.
 *
 * @param runtime - The application runtime.
 * @param session - The session that stays suspended.
 */
function staySuspended(runtime: ApplicationRuntime, session: SessionRuntime<any>): void {
    if (session.isDisposed) {
        return
    }
    if (session.status === 'active' || session.status === 'starting') {
        session.markSuspended()
    }
    armSuspensionTimer(runtime, session)
    runtime.notifySessionsChanged()
}

/**
 * Suspend a keyed session.
 *
 * @param runtime - The application runtime.
 * @param session - The session to suspend.
 */
export function suspendSession(runtime: ApplicationRuntime, session: SessionRuntime<any>): void {
    if (session.status !== 'active' && session.status !== 'starting') {
        return
    }
    if (session.token !== null && session.suspensionTtlMs === 0 && !session.pinned) {
        session.dispose('disconnect')
        return
    }
    if (suspending.has(session) || resuming.has(session)) {
        return
    }
    const token = session.token
    const host = session.adapterHost
    const finish = (): void => {
        suspending.delete(session)
        if (session.isDisposed || session.status === 'suspended' || session.status === 'disposed') {
            return
        }
        // The session stays `active` until the suspend hooks settle, and an active session still
        // answers `inject`. Hide it only when the status actually changes.
        if (session.adapterHost === host) {
            session.detachContextRequest()
            runtime.ports.host.scope.undeclare(host)
        }
        session.markSuspended()
        if (token !== null) {
            runtime.keyed.set(token, session)
            runtime.suspendedOrder.push(token)
        }
        armSuspensionTimer(runtime, session)
        runtime.notifySessionsChanged()
    }
    if (session.status !== 'active') {
        finish()
        return
    }
    const pending = settleHooks(session, 'suspend')
    if (pending === undefined) {
        finish()
        return
    }
    suspending.add(session)
    const gate: SuspendGate = { promise: pending, resumed: false }
    suspendGates.set(session, gate)
    void pending.then(() => {
        suspendGates.delete(session)
        if (gate.resumed) {
            suspending.delete(session)
            return
        }
        finish()
    }, () => {
        suspendGates.delete(session)
        if (gate.resumed) {
            suspending.delete(session)
            return
        }
        finish()
    })
}

/** Sessions whose `onSuspend` promises have not settled yet. */
const suspending = new WeakSet<SessionRuntime<any>>()

interface SuspendGate {
    /** Resolves when the `onSuspend` promises have settled. */
    readonly promise: Promise<void>
    /** Set when a resume takes over before the suspend transition finishes. */
    resumed: boolean
}

/** In-flight suspend transitions that a keyed resume may still claim. */
const suspendGates = new WeakMap<SessionRuntime<any>, SuspendGate>()

interface ResumeState {
    /** Monotonic token identifying the latest resume attempt for a session. */
    readonly nonce: number
    /** Settled promise of any in-flight `onResume` hooks from this resume attempt. */
    promise: Promise<void> | undefined
}

/** Sessions whose resume hooks (`onMount` continuation / `onResume`) have not settled yet. */
const resuming = new WeakMap<SessionRuntime<any>, ResumeState>()
let resumeSerial = 0

/**
 * Whether a resume transition is still awaiting its deferred `onMount` or async `onResume` hooks.
 *
 * @param session - The session to test.
 * @returns `true` when the resume transition is still in flight.
 */
export function isResuming(session: SessionRuntime<any>): boolean {
    return resuming.has(session)
}

/**
 * The session whose resume hooks are still running for a token.
 *
 * @param runtime - The application runtime.
 * @param token - The keyed identity.
 * @returns The session, or `undefined`.
 */
export function findResumingSession(
    runtime: ApplicationRuntime,
    token: string,
): SessionRuntime<any> | undefined {
    for (const session of runtime.sessions.values()) {
        if (session.token === token && resuming.has(session)) {
            return session
        }
    }
    return undefined
}

/**
 * Whether a confirmed disconnect is still waiting for `onSuspend` promises.
 *
 * The session stays `active` until those promises settle, but it is no longer a connected mount.
 * A new mount of the same token resumes it instead of raising `KEYED_CONFLICT`.
 *
 * @param session - The session to test.
 * @returns `true` when the suspend hooks are still running.
 */
export function isSuspending(session: SessionRuntime<any>): boolean {
    return suspending.has(session)
}

/**
 * The session whose `onSuspend` promises are still running for a token.
 *
 * @param runtime - The application runtime.
 * @param token - The keyed identity.
 * @returns The session, or `undefined`.
 */
export function findSuspendingSession(
    runtime: ApplicationRuntime,
    token: string,
): SessionRuntime<any> | undefined {
    for (const session of runtime.sessions.values()) {
        if (session.token === token && suspending.has(session)) {
            return session
        }
    }
    return undefined
}

/**
 * A keyed session whose host is already disconnected, before the confirm microtask suspends it.
 *
 * @param runtime - The application runtime.
 * @param token - The keyed identity.
 * @returns The session, or `undefined`.
 */
export function findUnconfirmedDisconnect(
    runtime: ApplicationRuntime,
    token: string,
): SessionRuntime<any> | undefined {
    for (const session of runtime.sessions.values()) {
        if (session.token !== token) {
            continue
        }
        if (suspending.has(session) || resuming.has(session)) {
            continue
        }
        if (session.status !== 'active' && session.status !== 'starting') {
            continue
        }
        if (runtime.ports.host.connectivity.isConnected(session.adapterHost)) {
            continue
        }
        return session
    }
    return undefined
}

/**
 * Move a session that is still `active` or `starting` onto another connected host.
 *
 * The disconnect was not confirmed, so this is not a suspend/resume. Hooks stay as they are.
 *
 * @param runtime - The application runtime.
 * @param session - The session to move.
 * @param host - The new host.
 */
export function moveConnectedSession(
    runtime: ApplicationRuntime,
    session: SessionRuntime<any>,
    host: Host,
): void {
    const token = session.token
    const previous = session.adapterHost
    session.detachContextRequest()
    runtime.ports.host.scope.undeclare(previous)
    if (token !== null) {
        runtime.ports.host.tokens.remove(previous, token)
    }
    runtime.unregisterSession(session)
    session.rebind(host)
    if (runtime.ports.host.connectivity.isConnected(host)) {
        session.clearDisconnected()
    }
    runtime.registerSession(session)
    if (token !== null) {
        runtime.ports.host.tokens.write(host, token)
    }
    session.setConnectivityWatcher(watchConnectivity(runtime, session))
    // Only an active session is visible. A `starting` session publishes when initialization
    // finishes, on whichever host it is bound to then.
    if (session.status === 'active') {
        runtime.ports.host.scope.declare(host, session.declarations())
        session.attachContextRequest()
        runtime.ports.host.scope.announce(host, 'mount', token)
        schedulePendingRetry(runtime)
    }
}

/**
 * Resume a suspended session on a new host.
 *
 * The `onMount` hooks that were skipped during initialization run first, then the `onResume`
 * hooks. The state is preserved.
 *
 * @param runtime - The application runtime.
 * @param session - The suspended session.
 * @param host - The new host.
 */
export function resumeSession(
    runtime: ApplicationRuntime,
    session: SessionRuntime<any>,
    host: Host,
): void {
    const token = session.token
    const previous = session.adapterHost
    session.detachContextRequest()
    runtime.ports.host.scope.undeclare(previous)
    if (token !== null) {
        runtime.ports.host.tokens.remove(previous, token)
    }
    runtime.unregisterSession(session)
    session.rebind(host)
    if (runtime.ports.host.connectivity.isConnected(host)) {
        session.clearDisconnected()
    }
    runtime.registerSession(session)
    if (token !== null) {
        runtime.ports.host.tokens.write(host, token)
        runtime.keyed.delete(token)
        const index = runtime.suspendedOrder.indexOf(token)
        if (index >= 0) {
            runtime.suspendedOrder.splice(index, 1)
        }
    }
    session.setSuspensionTimer(() => undefined)
    session.setConnectivityWatcher(watchConnectivity(runtime, session))
    const gate = suspendGates.get(session)
    if (gate !== undefined) {
        gate.resumed = true
    }
    const priorResume = resuming.get(session)?.promise
    resumeSerial += 1
    const nonce = resumeSerial
    const state: ResumeState = { nonce, promise: priorResume }
    resuming.set(session, state)
    const continueResume = (): void => {
        if (session.isDisposed || resuming.get(session)?.nonce !== nonce) {
            return
        }
        resumeAfterRebind(runtime, session, nonce, state)
    }
    if (gate !== undefined) {
        const afterGate =
            priorResume === undefined
                ? gate.promise
                : Promise.all([gate.promise, priorResume]).then(() => undefined, () => undefined)
        void afterGate.then(continueResume, continueResume)
        return
    }
    if (priorResume !== undefined) {
        void priorResume.then(continueResume, continueResume)
        return
    }
    continueResume()
}

function failDeferredMount(
    session: SessionRuntime<any>,
    error: unknown,
    nonce: number,
): void {
    if (resuming.get(session)?.nonce === nonce) {
        resuming.delete(session)
    }
    if (session.isDisposed) {
        return
    }
    if (!session.fail(error)) {
        session.reportError(
            new DocumentContextError('HOOK_ERROR', 'Hook failed.', {
                details: { cause: error },
            }),
        )
    }
    session.dispose('explicit')
}

/**
 * Run the resume hooks after the session is bound to its new host.
 *
 * @param runtime - The application runtime.
 * @param session - The session being resumed.
 * @param nonce - The monotonic resume token guarding against superseded resumptions.
 * @param state - The current resume state record.
 */
function resumeAfterRebind(
    runtime: ApplicationRuntime,
    session: SessionRuntime<any>,
    nonce: number,
    state: ResumeState,
): void {
    const isCurrent = (): boolean => !session.isDisposed && resuming.get(session)?.nonce === nonce
    const finishResuming = (): void => {
        if (resuming.get(session)?.nonce === nonce) {
            resuming.delete(session)
        }
    }
    let pending: Promise<void> | undefined
    try {
        pending = session.runMountHooksSync()
    } catch (error) {
        failDeferredMount(session, error, nonce)
        return
    }
    const finish = (): void => {
        if (!isCurrent()) {
            return
        }
        if (!runtime.ports.host.connectivity.isConnected(session.adapterHost)) {
            finishResuming()
            staySuspended(runtime, session)
            return
        }
        const resumePending = settleHooks(session, 'resume')
        if (resumePending !== undefined) {
            state.promise = resumePending
        }
        const activate = (): void => {
            if (!isCurrent()) {
                return
            }
            finishResuming()
            if (!runtime.ports.host.connectivity.isConnected(session.adapterHost)) {
                staySuspended(runtime, session)
                return
            }
            session.activate(true)
        }
        if (resumePending === undefined) {
            activate()
            return
        }
        void resumePending.then(activate, activate)
    }
    if (pending === undefined) {
        finish()
        return
    }
    void pending.then(finish, (error: unknown) => {
        if (isCurrent()) {
            failDeferredMount(session, error, nonce)
        }
    })
}

/**
 * The suspended session of a token, when it may still be resumed.
 *
 * @param runtime - The application runtime.
 * @param token - The keyed identity.
 * @returns The suspended session, or `undefined`.
 */
export function findSuspendedSession(
    runtime: ApplicationRuntime,
    token: string,
): SessionRuntime<any> | undefined {
    return runtime.keyed.get(token)
}

/**
 * Enforce the application level cap of suspended sessions.
 *
 * The oldest suspended session is disposed with reason `cap`. Pinned sessions are not counted.
 *
 * @param runtime - The application runtime.
 */
export function enforceSuspensionCap(runtime: ApplicationRuntime): void {
    const limit = runtime.limits.maxSuspendedSessions
    const candidates = runtime.suspendedOrder
        .map((token) => runtime.keyed.get(token))
        .filter(
            (session): session is SessionRuntime<any> =>
                session !== undefined && !session.pinned,
        )
    while (candidates.length > limit) {
        const oldest = candidates.shift()
        oldest?.dispose('cap')
    }
}
