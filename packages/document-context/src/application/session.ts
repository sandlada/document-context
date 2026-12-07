/**
 * The session runtime.
 *
 * A runtime session owns the state snapshot, the dependency caches, the streams, the hooks and the
 * lifecycle transitions. It is created by `mount` and disposed exactly once.
 */

import { DocumentContextError } from '../domain/model/errors'
import type { Blueprint, HookRegistration, ProviderRegistration } from '../domain/model/blueprint'
import type { ProviderDeclaration } from '../domain/ports/scope-transport'
import { sessionBrand, type Host, type Session } from '../domain/model/session'
import type { DisposalReason, LifecycleEvent, SessionStatus } from '../domain/model/lifecycle'
import type { TokenLike } from '../domain/model/token'
import type { Observable } from 'rxjs'
import { createStateStream, type StateStream } from './streams/state'
import { createErrorStream, type ErrorStream } from './streams/errors'
import { createLifecycleStream, type LifecycleStream } from './streams/lifecycle'
import { runCleanups, runDisposeHooks, runHooks } from './lifecycle/hooks'
import type { KeyedTransition } from './lifecycle/resume'
import type { KeyedSession } from './lifecycle/suspensions'
import { assertUsesResolvable, createRequestHandler, detectUsesCycle, resolveProviderValue } from './resolver'
import { ProviderCache } from './scopes/provider-cache'
import type { ProviderWait } from './scopes/provider-waits'
import type { ApplicationRuntime } from './context'

type ProviderPreparationStage =
    | { kind: 'idle' }
    | { kind: 'waiting'; done: Promise<void> }
    | { kind: 'failed'; error: unknown }

interface ProviderPreparation {
    readonly eager: readonly ProviderRegistration[]
    next: number
    stage: ProviderPreparationStage
}

/**
 * The internal session object.
 *
 * It implements the public {@link Session} contract and adds the machinery the runtime needs.
 */
export class SessionRuntime<S = any> implements Session<S, Host> {
    /** The blueprint this session was mounted from. */
    readonly blueprint: Blueprint<S>
    /** Aborts when the session is disposed. */
    readonly abortController = new AbortController()
    /** Cached values of the scoped and singleton providers owned by this session. */
    readonly providerCache = new ProviderCache()
    /** Registrations whose factory is currently running. Used to detect dependency cycles. */
    readonly resolving = new Set<ProviderRegistration>()
    /**
     * How many factories of a registration are running.
     *
     * Transient and prototype factories may overlap. The set above stays occupied until the last
     * one finishes, so a later call can still tell a cycle from a second injection.
     */
    readonly resolvingDepth = new Map<ProviderRegistration, number>()
    /**
     * Values of `uses` dependencies, created once per registration.
     *
     * Transient factories run again on every injection, but their declared dependencies do not.
     */
    readonly usedValues = new Map<ProviderRegistration, ReadonlyMap<TokenLike, unknown>>()
    /**
     * In-flight `uses` resolution for a registration.
     *
     * Published before the first await so an overlapping injection shares one creation.
     */
    readonly pendingUses = new Map<ProviderRegistration, Promise<ReadonlyMap<TokenLike, unknown>>>()
    private readonly providerWaits = new Map<ProviderRegistration, ProviderWait>()
    /** Cleanup callbacks returned by `onMount` hooks. */
    readonly cleanups: (() => void)[] = []
    /** Promises returned by disposal hooks. */
    readonly pendingCleanups: Promise<unknown>[] = []

    private readonly runtime: ApplicationRuntime
    private readonly hostFacade: Host
    private rawHost: Host
    private connectedOwner: object | undefined
    private currentStatus: SessionStatus = 'starting'
    /** Identity and retention of a keyed session. */
    readonly keyed: KeyedSession | null
    /** In-flight hooks from a keyed suspend or resume. */
    keyedTransition: KeyedTransition | undefined
    private readonly stateStream: StateStream<S>
    private readonly errorStream: ErrorStream
    private readonly lifecycleStream: LifecycleStream
    private readonly readyPromise: Promise<void>
    private settleReady: (() => void) | null = null
    private failReady: ((error: unknown) => void) | null = null
    private providerPreparation: ProviderPreparation | undefined
    private readonly mountHooks: readonly HookRegistration[]
    private mountHookIndex = 0
    private inFlightMount: Promise<void> | null = null
    private hasMountFailure = false
    private mountFailureError: unknown = undefined
    private detachConnectivity: (() => void) | null = null
    private detachRequestHandler: (() => void) | null = null
    private readonly leaveStartingCleanups: (() => void)[] = []

    constructor(
        runtime: ApplicationRuntime,
        blueprint: Blueprint<S>,
        rawHost: Host,
        keyed: KeyedSession | null,
    ) {
        this.runtime = runtime
        this.blueprint = blueprint
        this.mountHooks = blueprint.hooks.filter((hook) => hook.type === 'mount')
        this.rawHost = rawHost
        this.rememberConnectedOwner()
        this.keyed = keyed
        this.stateStream = createStateStream(blueprint.state)
        this.errorStream = createErrorStream()
        this.lifecycleStream = createLifecycleStream()
        this.readyPromise = new Promise<void>((resolve, reject) => {
            this.settleReady = resolve
            this.failReady = reject
        })
        // Never surface an unhandled rejection when nobody awaits `ready`.
        this.readyPromise.catch(() => undefined)

        const self = this
        this.hostFacade = {
            kind: rawHost.kind,
            get isConnected(): boolean {
                return self.rawHost.isConnected
            },
            get parent(): Host | null {
                return self.rawHost.parent
            },
            native: () => self.rawHost.native(),
            on: (type, listener, options) => self.rawHost.on(type, listener, options),
        }
    }

    /** The public session handle. */
    get session(): Session<S, Host> {
        return this
    }

    /** The stable host facade. */
    get host(): Host {
        return this.hostFacade
    }

    /** The adapter host the session is currently bound to. */
    get adapterHost(): Host {
        return this.rawHost
    }

    /** Keep the last connected environment across adoption and suspension. */
    rememberConnectedOwner(): void {
        this.connectedOwner = this.runtime.ports.host.connectivity.ownerOf?.(this.rawHost)
    }

    /** Check whether a replacement is in the same environment as the last connected host. */
    canRecoverOn(host: Host): boolean {
        const owner = this.runtime.ports.host.connectivity.ownerOf?.(host)
        return this.connectedOwner === undefined || owner === undefined || this.connectedOwner === owner
    }

    /** The application runtime that owns this session. */
    get owner(): ApplicationRuntime {
        return this.runtime
    }

    /** The keyed identity, or `null`. */
    get token(): string | null {
        return this.keyed?.token ?? null
    }

    /** The current status. */
    get status(): SessionStatus {
        return this.currentStatus
    }

    /** Resolves once initialization finished. */
    get ready(): Promise<void> {
        return this.readyPromise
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

    /** The abort signal of this session. */
    get abortSignal(): AbortSignal {
        return this.abortController.signal
    }

    /** The marker that identifies this object as a session. */
    readonly [sessionBrand] = true

    /** The current state snapshot. */
    snapshot(): S {
        return this.stateStream.current()
    }

    /**
     * Apply an update.
     *
     * During `starting` the update is applied immediately: the seed already landed when the
     * session was mounted, so the new snapshot is ordered after the seed and before the eager
     * dependencies.
     *
     * @param updater - The updater. Must be synchronous.
     * @returns `false` when the session is disposed, `true` otherwise.
     */
    update(updater: (state: S) => S): boolean {
        if (this.isDisposed) {
            return false
        }
        this.applyUpdate(updater)
        return true
    }

    /**
     * Apply an update immediately, bypassing the `starting` queue.
     *
     * @param updater - The updater.
     */
    applyUpdate(updater: (state: S) => S): void {
        const next = updater(this.stateStream.current())
        this.stateStream.push(next)
    }

    /** Push a non-fatal error into `errors$`. */
    reportError(error: DocumentContextError): void {
        this.errorStream.push(error)
    }

    /** The dependency node for one registration in this session. */
    providerWait(registration: ProviderRegistration): ProviderWait {
        let node = this.providerWaits.get(registration)
        if (node === undefined) {
            node = { token: registration.token, dependencies: new Map() }
            this.providerWaits.set(registration, node)
        }
        return node
    }

    /** Prepare providers in order, sharing work already started before a host change. */
    prepareProviders(): Promise<void> | undefined {
        if (!this.canPrepareProviders()) {
            return undefined
        }
        const preparation = this.providerPreparation ??= this.planProviders()
        if (preparation.stage.kind === 'failed') {
            throw preparation.stage.error
        }
        if (preparation.stage.kind === 'waiting') {
            return preparation.stage.done.then(() => this.prepareProviders())
        }
        if (preparation.next === preparation.eager.length) {
            return undefined
        }
        const done = this.prepareEagerProviders(preparation).then(
            () => { preparation.stage = { kind: 'idle' } },
            (error: unknown) => {
                preparation.stage = { kind: 'failed', error }
                throw error
            },
        )
        preparation.stage = { kind: 'waiting', done }
        return done
    }

    private planProviders(): ProviderPreparation {
        if (detectUsesCycle(this.blueprint.providers)) {
            throw new DocumentContextError(
                'CIRCULAR_DEPENDENCY',
                'The declared dependencies of this blueprint contain a cycle.',
            )
        }
        assertUsesResolvable(this.runtime, this)
        return {
            eager: this.blueprint.providers.filter((registration) => registration.eager),
            next: 0,
            stage: { kind: 'idle' },
        }
    }

    private canPrepareProviders(): boolean {
        return !this.isDisposed
            && (this.status !== 'suspended' || this.keyedTransition?.kind === 'resuming')
            && this.runtime.ports.host.connectivity.isConnected(this.rawHost)
    }

    private async prepareEagerProviders(preparation: ProviderPreparation): Promise<void> {
        while (this.canPrepareProviders()) {
            const registration = preparation.eager[preparation.next]
            if (registration === undefined) {
                return
            }
            if (this.runtime.singletons.accepts(this, registration)) {
                await resolveProviderValue(this.runtime, this, registration)
            }
            preparation.next += 1
        }
    }

    /**
     * Run the `onMount` hooks once during initial `starting` phase.
     *
     * @returns A promise that settles when every hook settled or initialization left `starting`.
     */
    async runMountHooks(): Promise<void> {
        const pending = this.stepMountHooks(true)
        if (pending !== undefined) {
            await pending
        }
    }

    /**
     * Run any skipped or in-flight `onMount` hooks at most once.
     *
     * Synchronous hooks finish before this returns. An already in-flight or newly started async
     * hook is awaited before the next hook starts, keeping registration order.
     *
     * @returns A promise when a hook returned or is still awaiting one. `undefined` when every
     * hook has already finished.
     * @throws The synchronous or prior deferred error from a hook.
     */
    runMountHooksSync(): Promise<void> | undefined {
        return this.stepMountHooks(false)
    }

    private stepMountHooks(onlyWhileStarting: boolean): Promise<void> | undefined {
        if (this.hasMountFailure) {
            throw this.mountFailureError
        }
        if (this.inFlightMount !== null) {
            return this.inFlightMount.then(() => this.advanceMountHooks(onlyWhileStarting))
        }
        return this.advanceMountHooks(onlyWhileStarting)
    }

    private advanceMountHooks(onlyWhileStarting: boolean): Promise<void> | undefined {
        while (this.mountHookIndex < this.mountHooks.length) {
            if (this.isDisposed || (onlyWhileStarting && this.currentStatus !== 'starting')) {
                return undefined
            }
            const registration = this.mountHooks[this.mountHookIndex]
            this.mountHookIndex += 1
            if (registration === undefined) {
                continue
            }
            const result = registration.hook(this)
            if (typeof result === 'function') {
                this.cleanups.push(result)
                continue
            }
            if (typeof result?.then === 'function') {
                const tracked: Promise<void> = Promise.resolve(result).then(
                    () => {
                        if (this.inFlightMount === tracked) {
                            this.inFlightMount = null
                        }
                        return this.advanceMountHooks(onlyWhileStarting)
                    },
                    (error: unknown) => {
                        this.hasMountFailure = true
                        this.mountFailureError = error
                        if (this.inFlightMount === tracked) {
                            this.inFlightMount = null
                        }
                        throw error
                    },
                )
                this.inFlightMount = tracked
                return tracked
            }
        }
        return undefined
    }

    /** Whether all `onMount` hooks have finished running. */
    get didRunMountHooks(): boolean {
        return this.mountHookIndex >= this.mountHooks.length && this.inFlightMount === null
    }

    /**
     * Run the `onSuspend` hooks.
     *
     * @returns A promise that settles when every hook settled.
     */
    async runSuspendHooks(): Promise<void> {
        await runHooks(this, 'suspend')
    }

    /**
     * Run the `onResume` hooks.
     *
     * @returns A promise that settles when every hook settled.
     */
    async runResumeHooks(): Promise<void> {
        await runHooks(this, 'resume')
    }

    /**
     * Run the `onAdopt` hooks.
     *
     * @returns A promise that settles when every hook settled.
     */
    async runAdoptHooks(): Promise<void> {
        if (this.currentStatus !== 'active') {
            return
        }
        this.lifecycleStream.transition({ type: 'active' }, { type: 'adopted' })
        await runHooks(this, 'adopt')
    }

    /**
     * Mark the session as ready.
     */
    markReady(): void {
        this.settleReady?.()
        this.settleReady = null
        this.failReady = null
    }

    /**
     * Fail the session.
     *
     * @param error - The reason the initialization failed.
     * @returns `true` if `ready` had not settled yet and received the failure, `false` otherwise.
     */
    fail(error: unknown): boolean {
        const hadPendingReady = this.failReady !== null
        this.failReady?.(error)
        this.failReady = null
        this.settleReady = null
        return hadPendingReady
    }

    /**
     * Bind the session to a different host (keyed resuscitation).
     *
     * @param host - The new adapter host.
     */
    rebind(host: Host): void {
        this.rawHost = host
        this.rememberConnectedOwner()
    }

    /**
     * The provider declarations of this session for the Context Protocol bus.
     *
     * @returns The declarations.
     */
    declarations(): readonly ProviderDeclaration[] {
        return this.blueprint.providers.map((registration) => ({
            token: registration.token,
            owner: this.runtime,
            multi: registration.multi,
        }))
    }

    /**
     * Make the session answer `context-request` events.
     */
    attachContextRequest(): void {
        this.detachContextRequest()
        this.detachRequestHandler = this.runtime.ports.host.scope.onRequest(
            this.rawHost,
            createRequestHandler(this.runtime, this),
        )
    }

    /**
     * Stop answering `context-request` events.
     */
    detachContextRequest(): void {
        this.detachRequestHandler?.()
        this.detachRequestHandler = null
    }

    /**
     * Move the session to `suspended`.
     */
    markSuspended(): void {
        if (this.currentStatus !== 'active' && this.currentStatus !== 'starting') {
            return
        }
        this.currentStatus = 'suspended'
        this.runLeaveStartingCleanups()
        this.lifecycleStream.transition({ type: 'suspended' }, { type: 'suspended' })
    }

    /**
     * Move the session to `active` and announce it on the Context Protocol bus.
     *
     * @param resumed - Whether the session resumes from a suspension.
     */
    activate(resumed = false): void {
        this.currentStatus = 'active'
        this.runLeaveStartingCleanups()
        this.lifecycleStream.transition(
            { type: 'active' },
            resumed ? { type: 'resumed' } : { type: 'active' },
        )
        if (this.isDisposed) {
            return
        }
        const scope = this.runtime.ports.host.scope
        scope.declare(this.rawHost, this.declarations())
        this.attachContextRequest()
        scope.announce(this.rawHost, 'mount', this.token)
        this.runtime.notifySessionsChanged()
    }

    /**
     * Remember the cancellation handle of the connectivity watcher.
     *
     * @param cancel - The cancellation handle.
     */
    setConnectivityWatcher(cancel: () => void): void {
        this.detachConnectivity?.()
        this.detachConnectivity = cancel
    }

    /**
     * Register a cleanup that runs when the session leaves the `starting` status.
     *
     * @param cleanup - The cleanup callback.
     */
    onLeaveStarting(cleanup: () => void): void {
        this.leaveStartingCleanups.push(cleanup)
    }

    private runLeaveStartingCleanups(): void {
        // Initialization buffering ends with `starting`. A subscriber that attaches afterwards
        // only sees new errors.
        this.errorStream.stopBuffering()
        for (const cleanup of this.leaveStartingCleanups.splice(0)) {
            cleanup()
        }
    }

    /** Whether the session was disposed. */
    get isDisposed(): boolean {
        return this.currentStatus === 'disposed'
    }

    /**
     * Dispose the session.
     *
     * @param reason - Why the session is disposed.
     */
    dispose(reason: DisposalReason): void {
        if (this.isDisposed) {
            return
        }
        const wasStarting = this.currentStatus === 'starting'
        this.currentStatus = 'disposed'
        this.keyedTransition = undefined
        this.runtime.suspensions.remove(this)
        this.runLeaveStartingCleanups()
        if (wasStarting) {
            this.fail(
                reason === 'disconnect'
                    ? new DocumentContextError(
                          'UNCONNECTED_HOST',
                          'The host was disconnected while the session was initializing.',
                      )
                    : new DocumentContextError(
                          'DISPOSED_SESSION',
                          'The session was disposed while it was initializing.',
                      ),
            )
        }
        this.abortController.abort(
            new DocumentContextError('DISPOSED_SESSION', 'The session was disposed.'),
        )
        this.detachConnectivity?.()
        this.detachConnectivity = null
        this.detachContextRequest()

        const scope = this.runtime.ports.host.scope
        scope.undeclare(this.rawHost)
        scope.announce(this.rawHost, 'dispose', this.token)

        this.runtime.unregisterSession(this)
        this.runtime.singletons.remove(this)
        this.providerCache.clear()
        for (const wait of this.providerWaits.values()) {
            wait.dependencies.clear()
        }
        this.providerWaits.clear()
        if (this.token !== null) {
            this.runtime.ports.host.tokens.remove(this.rawHost, this.token)
        }

        // Cleanups first (LIFO), then the dispose hooks (LIFO).
        runCleanups(this)
        runDisposeHooks(this)

        this.stateStream.complete()
        this.lifecycleStream.transition(
            { type: 'disposed', reason },
            { type: 'disposed', reason },
        )
        this.lifecycleStream.complete()

        if (this.pendingCleanups.length === 0) {
            this.errorStream.complete()
        } else {
            void Promise.allSettled(this.pendingCleanups).then(() => {
                this.errorStream.complete()
            })
        }

        this.runtime.notifySessionsChanged()
    }

    /**
     * Wait for the asynchronous cleanup of this session to settle.
     */
    async waitForCleanup(): Promise<void> {
        await Promise.allSettled(this.pendingCleanups)
    }

    /**
     * Register the disposal hook of this session with the runtime.
     */
    [Symbol.asyncDispose](): Promise<void> {
        this.dispose('explicit')
        return this.waitForCleanup()
    }

    /**
     * The provider registrations of this session for a token, last registration first.
     *
     * @param token - The token.
     * @returns The matching registrations in blueprint order.
     */
    registrationsFor(token: TokenLike): readonly ProviderRegistration[] {
        return this.blueprint.providers.filter(
            (registration) => registration.token === token,
        )
    }
}
