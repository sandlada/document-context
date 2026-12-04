import { DocumentContextError } from '../../domain/model/errors'
import type { Host } from '../../domain/model/session'
import type { ApplicationRuntime } from '../context'
import { schedulePendingRetry } from '../pending'
import type { SessionRuntime } from '../session'
import { watchConnectivity } from './disconnect'
import { settleHooks } from './hooks'

interface Resuming {
    readonly kind: 'resuming'
    wait: Promise<void> | undefined
}

/** Each transition record identifies one attempt. A newer attempt supersedes it. */
export type KeyedTransition = { readonly kind: 'suspending'; readonly wait: Promise<void> } | Resuming

function hookGate(): { wait: Promise<void>; finish: () => void } {
    let finish!: () => void
    const wait = new Promise<void>((resolve) => {
        finish = resolve
    })
    return { wait, finish }
}

function enterSuspension(runtime: ApplicationRuntime, session: SessionRuntime): void {
    const retention = session.keyed?.retention
    if (retention?.kind === 'timed') {
        runtime.suspensions.park(session, runtime.ports.host.scheduler, retention.ttlMs)
    }
    // Publish after recording the timer, so a subscriber can immediately resume or dispose.
    session.markSuspended()
    runtime.suspensions.enforceLimit(runtime.limits.maxSuspendedSessions)
    runtime.notifySessionsChanged()
}

/** Confirm a keyed disconnect after its suspend hooks have settled. */
export function suspendSession(runtime: ApplicationRuntime, session: SessionRuntime): void {
    const retention = session.keyed?.retention
    if (retention === undefined) {
        return
    }
    const transition = session.keyedTransition
    if (session.status === 'suspended') {
        if (transition?.kind === 'resuming') {
            const wait = transition.wait
            // Keep any in-flight hooks serialized without letting the old recovery activate.
            session.keyedTransition = wait === undefined ? undefined : { kind: 'suspending', wait }
            enterSuspension(runtime, session)
        }
        return
    }
    if (transition !== undefined) {
        return
    }
    if (session.status !== 'active' && session.status !== 'starting') {
        return
    }
    if (retention.kind === 'timed' && retention.ttlMs === 0) {
        session.dispose('disconnect')
        return
    }
    const host = session.adapterHost
    const finish = (): void => {
        session.detachContextRequest()
        runtime.ports.host.scope.undeclare(host)
        enterSuspension(runtime, session)
    }
    if (session.status === 'starting') {
        finish()
        return
    }
    const gate = hookGate()
    const attempt: KeyedTransition = { kind: 'suspending', wait: gate.wait }
    session.keyedTransition = attempt
    const hooks = settleHooks(session, 'suspend')
    const afterHooks = (): void => {
        gate.finish()
        if (session.keyedTransition !== attempt) {
            return
        }
        session.keyedTransition = undefined
        finish()
    }
    if (hooks === undefined) {
        afterHooks()
    } else {
        void hooks.then(afterHooks, afterHooks)
    }
}

/** Whether mounting the same identity can recover this session, including on its current host. */
export function isRecovering(session: SessionRuntime): boolean {
    return session.status === 'suspended' || session.keyedTransition !== undefined
}

/** Move a live keyed session to a connected host, preserving its state and provider caches. */
export function restoreKeyedSession(
    runtime: ApplicationRuntime,
    session: SessionRuntime,
    host: Host,
): void {
    if (!isRecovering(session)) {
        // A move before the disconnect microtask leaves the lifecycle and hooks in place.
        rebind(runtime, session, host)
        if (session.status === 'active') {
            const scope = runtime.ports.host.scope
            scope.declare(host, session.declarations())
            session.attachContextRequest()
            scope.announce(host, 'mount', session.token)
            schedulePendingRetry(runtime)
        }
        runtime.notifySessionsChanged()
        return
    }
    const previous = session.keyedTransition
    if (previous?.kind === 'resuming' && session.adapterHost === host) {
        return
    }
    const attempt: Resuming = { kind: 'resuming', wait: previous?.wait }
    session.keyedTransition = attempt
    runtime.suspensions.remove(session)
    rebind(runtime, session, host)
    runtime.notifySessionsChanged()
    const resume = (): void => {
        if (session.keyedTransition === attempt) {
            resumeAfterRebind(runtime, session, attempt)
        }
    }
    if (attempt.wait === undefined) {
        resume()
    } else {
        void attempt.wait.then(resume)
    }
}

function rebind(runtime: ApplicationRuntime, session: SessionRuntime, host: Host): void {
    const previous = session.adapterHost
    const token = session.token
    const { scope, tokens } = runtime.ports.host
    session.detachContextRequest()
    scope.undeclare(previous)
    if (token !== null) {
        tokens.remove(previous, token)
    }
    runtime.rebindSession(session, host)
    if (token !== null) {
        tokens.write(host, token)
    }
    session.setConnectivityWatcher(watchConnectivity(runtime, session))
}

function resumeAfterRebind(
    runtime: ApplicationRuntime,
    session: SessionRuntime,
    attempt: Resuming,
): void {
    const canContinue = (): boolean => {
        if (session.keyedTransition !== attempt) {
            return false
        }
        if (runtime.ports.host.connectivity.isConnected(session.adapterHost)) {
            return true
        }
        session.keyedTransition = undefined
        enterSuspension(runtime, session)
        return false
    }
    const activate = (): void => {
        if (canContinue()) {
            session.keyedTransition = undefined
            session.activate(true)
        }
    }
    const runResumeHooks = (): void => {
        if (!canContinue()) {
            return
        }
        const gate = hookGate()
        attempt.wait = gate.wait
        const hooks = settleHooks(session, 'resume')
        const afterHooks = (): void => {
            gate.finish()
            activate()
        }
        if (hooks === undefined) {
            afterHooks()
        } else {
            void hooks.then(afterHooks, afterHooks)
        }
    }
    const failMount = (error: unknown): void => {
        if (session.keyedTransition !== attempt) {
            return
        }
        if (!session.fail(error)) {
            session.reportError(
                new DocumentContextError('HOOK_ERROR', 'Hook failed.', { details: { cause: error } }),
            )
        }
        session.dispose('explicit')
    }
    const runMountHooks = (): void => {
        if (!canContinue()) {
            return
        }
        try {
            const mountHooks = session.runMountHooksSync()
            if (mountHooks === undefined) {
                runResumeHooks()
            } else {
                void mountHooks.then(runResumeHooks, failMount)
            }
        } catch (error) {
            failMount(error)
        }
    }
    const failPreparation = (error: unknown): void => {
        if (session.keyedTransition === attempt) {
            session.fail(error)
            session.dispose('explicit')
        }
    }
    try {
        const preparation = session.prepareProviders()
        if (preparation === undefined) {
            runMountHooks()
        } else {
            void preparation.then(runMountHooks, failPreparation)
        }
    } catch (error) {
        failPreparation(error)
    }
}
