/**
 * Stream and readiness bundle owned by a session runtime.
 */

import type { Observable } from 'rxjs'
import type { DocumentContextError } from '../../domain/model/errors'
import type { LifecycleEvent } from '../../domain/model/lifecycle'
import { createErrorStream, type ErrorStream } from './errors'
import { createLifecycleStream, type LifecycleStream } from './lifecycle'
import { createStateStream, type StateStream } from './state'

/**
 * Coordinates a session's state, error, and lifecycle streams alongside its `ready` promise.
 */
export class SessionStreams<S> {
    private readonly stateStream: StateStream<S>
    private readonly errorStream: ErrorStream
    private readonly lifecycleStream: LifecycleStream
    readonly ready: Promise<void>
    private settleReady: (() => void) | null = null
    private failReady: ((error: unknown) => void) | null = null

    constructor(initialState: S) {
        this.stateStream = createStateStream(initialState)
        this.errorStream = createErrorStream()
        this.lifecycleStream = createLifecycleStream()
        this.ready = new Promise<void>((resolve, reject) => {
            this.settleReady = resolve
            this.failReady = reject
        })
        // Never surface an unhandled rejection when nobody awaits `ready`.
        this.ready.catch(() => undefined)
    }

    /** The state stream. */
    get state$(): Observable<S> {
        return this.stateStream.observable
    }

    /** The error stream. */
    get errors$(): Observable<DocumentContextError> {
        return this.errorStream.observable
    }

    /** The lifecycle stream. */
    get lifecycle$(): Observable<LifecycleEvent> {
        return this.lifecycleStream.observable
    }

    /** The current state snapshot. */
    snapshot(): S {
        return this.stateStream.current()
    }

    /** Apply a synchronous state update. */
    applyUpdate(updater: (state: S) => S): void {
        this.stateStream.push(updater(this.stateStream.current()))
    }

    /** Push a non-fatal error into `errors$`. */
    reportError(error: DocumentContextError): void {
        this.errorStream.push(error)
    }

    /** Stop buffering initialization errors once `starting` ends. */
    stopErrorBuffering(): void {
        this.errorStream.stopBuffering()
    }

    /** Emit a lifecycle transition. */
    transition(current: LifecycleEvent, next: LifecycleEvent): void {
        this.lifecycleStream.transition(current, next)
    }

    /** Mark the session as ready. */
    markReady(): void {
        this.settleReady?.()
        this.settleReady = null
        this.failReady = null
    }

    /**
     * Fail the session readiness gate.
     *
     * @param error - The initialization failure reason.
     * @returns `true` if `ready` had not settled yet and received the failure, `false` otherwise.
     */
    fail(error: unknown): boolean {
        const hadPendingReady = this.failReady !== null
        this.failReady?.(error)
        this.failReady = null
        this.settleReady = null
        return hadPendingReady
    }

    /** Complete streams upon disposal, waiting for async cleanups before completing `errors$`. */
    complete(reason: Extract<LifecycleEvent, { type: 'disposed' }>['reason'], pendingCleanups: readonly Promise<unknown>[]): void {
        this.stateStream.complete()
        this.lifecycleStream.transition(
            { type: 'disposed', reason },
            { type: 'disposed', reason },
        )
        this.lifecycleStream.complete()

        if (pendingCleanups.length === 0) {
            this.errorStream.complete()
        } else {
            void Promise.allSettled(pendingCleanups).then(() => {
                this.errorStream.complete()
            })
        }
    }
}
