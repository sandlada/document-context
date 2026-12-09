/**
 * Sequential `onMount` hook runner with resume replay support.
 */

import type { HookRegistration } from '../../domain/model/blueprint'
import type { SessionRuntime } from '../session'

/**
 * Executes `onMount` hooks in registration order and tracks partial progress across suspensions.
 */
export class MountHookRunner {
    private readonly hooks: readonly HookRegistration[]
    private index = 0
    private inFlight: Promise<void> | null = null
    private hasFailure = false
    private failureError: unknown = undefined

    constructor(private readonly session: SessionRuntime<any>) {
        this.hooks = session.blueprint.hooks.filter((hook) => hook.type === 'mount')
    }

    /** Whether all `onMount` hooks have finished running. */
    get didFinish(): boolean {
        return this.index >= this.hooks.length && this.inFlight === null
    }

    /**
     * Run `onMount` hooks while the session remains in `starting`.
     *
     * @returns A promise that settles when every hook settled or initialization left `starting`.
     */
    async runWhileStarting(): Promise<void> {
        const pending = this.step(true)
        if (pending !== undefined) {
            await pending
        }
    }

    /**
     * Run any skipped or in-flight `onMount` hooks at most once.
     *
     * @returns A promise when a hook returned or is still awaiting one, or `undefined` when done.
     * @throws The synchronous or prior deferred error from a hook.
     */
    runRemainingSync(): Promise<void> | undefined {
        return this.step(false)
    }

    private step(onlyWhileStarting: boolean): Promise<void> | undefined {
        if (this.hasFailure) {
            throw this.failureError
        }
        if (this.inFlight !== null) {
            return this.inFlight.then(() => this.advance(onlyWhileStarting))
        }
        return this.advance(onlyWhileStarting)
    }

    private advance(onlyWhileStarting: boolean): Promise<void> | undefined {
        while (this.index < this.hooks.length) {
            if (
                this.session.isDisposed ||
                (onlyWhileStarting && this.session.status !== 'starting')
            ) {
                return undefined
            }
            const registration = this.hooks[this.index]
            this.index += 1
            if (registration === undefined) {
                continue
            }
            const result = registration.hook(this.session)
            if (typeof result === 'function') {
                this.session.cleanups.push(result)
                continue
            }
            if (typeof result?.then === 'function') {
                const tracked: Promise<void> = Promise.resolve(result).then(
                    () => {
                        if (this.inFlight === tracked) {
                            this.inFlight = null
                        }
                        return this.advance(onlyWhileStarting)
                    },
                    (error: unknown) => {
                        this.hasFailure = true
                        this.failureError = error
                        if (this.inFlight === tracked) {
                            this.inFlight = null
                        }
                        throw error
                    },
                )
                this.inFlight = tracked
                return tracked
            }
        }
        return undefined
    }
}
