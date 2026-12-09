/**
 * The session runtime.
 *
 * A runtime session owns the state snapshot, the dependency caches, the streams, the hooks and the
 * lifecycle transitions. It is created by `mount` and disposed exactly once.
 */

import { DocumentContextError } from '../domain/model/errors'
import type { Blueprint, ProviderRegistration } from '../domain/model/blueprint'
import type { ProviderDeclaration } from '../domain/ports/scope-transport'
import { sessionBrand, type Host, type Session } from '../domain/model/session'
import type { DisposalReason, LifecycleEvent, SessionStatus } from '../domain/model/lifecycle'
import type { TokenLike } from '../domain/model/token'
import type { Observable } from 'rxjs'
import { runCleanups, runDisposeHooks, runHooks } from './lifecycle/hooks'
import { SessionHostBinding } from './lifecycle/host-binding'
import { MountHookRunner } from './lifecycle/mount-hook-runner'
import { ProviderPreparationRunner } from './lifecycle/provider-preparation'
import type { KeyedTransition } from './lifecycle/resume'
import type { KeyedSession } from './lifecycle/suspensions'
import { ProviderCache } from './scopes/provider-cache'
import type { ProviderWait } from './scopes/provider-waits'
import { SessionStreams } from './streams/session-streams'
import type { ApplicationRuntime } from './context'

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
    private readonly hostBinding: SessionHostBinding
    private readonly providerPreparation: ProviderPreparationRunner
    private readonly mountHookRunner: MountHookRunner
    private readonly streams: SessionStreams<S>
    private currentStatus: SessionStatus = 'starting'
    /** Identity and retention of a keyed session. */
    readonly keyed: KeyedSession | null
    /** In-flight hooks from a keyed suspend or resume. */
    keyedTransition: KeyedTransition | undefined
    private readonly leaveStartingCleanups: (() => void)[] = []

    constructor(
        runtime: ApplicationRuntime,
        blueprint: Blueprint<S>,
        rawHost: Host,
        keyed: KeyedSession | null,
    ) {
        this.runtime = runtime
        this.blueprint = blueprint
        this.hostBinding = new SessionHostBinding(runtime, rawHost)
        this.providerPreparation = new ProviderPreparationRunner(this)
        this.mountHookRunner = new MountHookRunner(this)
        this.streams = new SessionStreams(blueprint.state)
        this.keyed = keyed
    }

    /** The public session handle. */
    get session(): Session<S, Host> {
        return this
    }

    /** The stable host facade. */
    get host(): Host {
        return this.hostBinding.facade
    }

    /** The adapter host the session is currently bound to. */
    get adapterHost(): Host {
        return this.hostBinding.adapterHost
    }

    /** Keep the last connected environment across adoption and suspension. */
    rememberConnectedOwner(): void {
        this.hostBinding.rememberConnectedOwner()
    }

    /** Check whether a replacement is in the same environment as the last connected host. */
    canRecoverOn(host: Host): boolean {
        return this.hostBinding.canRecoverOn(host)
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
        return this.streams.ready
    }

    /** The state stream. */
    get state$(): Observable<S> {
        return this.streams.state$
    }

    /** The error stream. */
    get errors$(): Observable<DocumentContextError> {
        return this.streams.errors$
    }

    /** The lifecycle stream. */
    get lifecycle$(): Observable<LifecycleEvent> {
        return this.streams.lifecycle$
    }

    /** The abort signal of this session. */
    get abortSignal(): AbortSignal {
        return this.abortController.signal
    }

    /** The marker that identifies this object as a session. */
    readonly [sessionBrand] = true

    /** The current state snapshot. */
    snapshot(): S {
        return this.streams.snapshot()
    }

    /**
     * Apply an update.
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

    /** Apply an update immediately, bypassing the `starting` queue. */
    applyUpdate(updater: (state: S) => S): void {
        this.streams.applyUpdate(updater)
    }

    /** Push a non-fatal error into `errors$`. */
    reportError(error: DocumentContextError): void {
        this.streams.reportError(error)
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
        return this.providerPreparation.prepare()
    }

    /** Run the `onMount` hooks once during initial `starting` phase. */
    async runMountHooks(): Promise<void> {
        await this.mountHookRunner.runWhileStarting()
    }

    /** Run any skipped or in-flight `onMount` hooks at most once. */
    runMountHooksSync(): Promise<void> | undefined {
        return this.mountHookRunner.runRemainingSync()
    }

    /** Whether all `onMount` hooks have finished running. */
    get didRunMountHooks(): boolean {
        return this.mountHookRunner.didFinish
    }

    /** Run the `onSuspend` hooks. */
    async runSuspendHooks(): Promise<void> {
        await runHooks(this, 'suspend')
    }

    /** Run the `onResume` hooks. */
    async runResumeHooks(): Promise<void> {
        await runHooks(this, 'resume')
    }

    /** Run the `onAdopt` hooks. */
    async runAdoptHooks(): Promise<void> {
        if (this.currentStatus !== 'active') {
            return
        }
        this.streams.transition({ type: 'active' }, { type: 'adopted' })
        await runHooks(this, 'adopt')
    }

    /** Mark the session as ready. */
    markReady(): void {
        this.streams.markReady()
    }

    /**
     * Fail the session.
     *
     * @param error - The reason the initialization failed.
     * @returns `true` if `ready` had not settled yet and received the failure, `false` otherwise.
     */
    fail(error: unknown): boolean {
        return this.streams.fail(error)
    }

    /** Bind the session to a different host (keyed resuscitation). */
    rebind(host: Host): void {
        this.hostBinding.rebind(host)
    }

    /** The provider declarations of this session for the Context Protocol bus. */
    declarations(): readonly ProviderDeclaration[] {
        return this.blueprint.providers.map((registration) => ({
            token: registration.token,
            owner: this.runtime,
            multi: registration.multi,
        }))
    }

    /** Make the session answer `context-request` events. */
    attachContextRequest(): void {
        this.hostBinding.attachContextRequest(this)
    }

    /** Stop answering `context-request` events. */
    detachContextRequest(): void {
        this.hostBinding.detachContextRequest()
    }

    /** Move the session to `suspended`. */
    markSuspended(): void {
        if (this.currentStatus !== 'active' && this.currentStatus !== 'starting') {
            return
        }
        this.currentStatus = 'suspended'
        this.runLeaveStartingCleanups()
        this.streams.transition({ type: 'suspended' }, { type: 'suspended' })
    }

    /**
     * Move the session to `active` and announce it on the Context Protocol bus.
     *
     * @param resumed - Whether the session resumes from a suspension.
     */
    activate(resumed = false): void {
        this.currentStatus = 'active'
        this.runLeaveStartingCleanups()
        this.streams.transition(
            { type: 'active' },
            resumed ? { type: 'resumed' } : { type: 'active' },
        )
        if (this.isDisposed) {
            return
        }
        const scope = this.runtime.ports.host.scope
        scope.declare(this.adapterHost, this.declarations())
        this.attachContextRequest()
        scope.announce(this.adapterHost, 'mount', this.token)
        this.runtime.notifySessionsChanged()
    }

    /** Remember the cancellation handle of the connectivity watcher. */
    setConnectivityWatcher(cancel: () => void): void {
        this.hostBinding.setConnectivityWatcher(cancel)
    }

    /** Register a cleanup that runs when the session leaves the `starting` status. */
    onLeaveStarting(cleanup: () => void): void {
        this.leaveStartingCleanups.push(cleanup)
    }

    private runLeaveStartingCleanups(): void {
        // Initialization buffering ends with `starting`. A subscriber that attaches afterwards
        // only sees new errors.
        this.streams.stopErrorBuffering()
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
        this.hostBinding.dispose()

        const scope = this.runtime.ports.host.scope
        scope.undeclare(this.adapterHost)
        scope.announce(this.adapterHost, 'dispose', this.token)

        this.runtime.unregisterSession(this)
        this.runtime.singletons.remove(this)
        this.providerCache.clear()
        for (const wait of this.providerWaits.values()) {
            wait.dependencies.clear()
        }
        this.providerWaits.clear()
        if (this.token !== null) {
            this.runtime.ports.host.tokens.remove(this.adapterHost, this.token)
        }

        // Cleanups first (LIFO), then the dispose hooks (LIFO).
        runCleanups(this)
        runDisposeHooks(this)

        this.streams.complete(reason, this.pendingCleanups)
        this.runtime.notifySessionsChanged()
    }

    /** Wait for the asynchronous cleanup of this session to settle. */
    async waitForCleanup(): Promise<void> {
        await Promise.allSettled(this.pendingCleanups)
    }

    /** Register the disposal hook of this session with the runtime. */
    [Symbol.asyncDispose](): Promise<void> {
        this.dispose('explicit')
        return this.waitForCleanup()
    }
}
