/**
 * `@sandlada/document-context` — the root entry.
 *
 * Phase 1 operators are unbound. Phase 2 verbs delegate to a **lazy default** {@link Application}
 * (created on first Phase 2 call) — import never touches `document`. For isolation use
 * {@link createApplication}, {@link getDefaultApplication}, or `@sandlada/document-context/application`.
 *
 * @example
 * ```ts
 * import { createContext, defineToken, mount, pipe, provide, subscribe$, update } from '@sandlada/document-context'
 *
 * interface CounterState {
 *     count: number
 * }
 *
 * const countToken = defineToken<{ inc(): void }>('public')('app:count')
 * const blueprint = pipe(
 *     createContext<CounterState>({ count: 0 }),
 *     provide(countToken, ({ session }) => ({
 *         inc: () => update<CounterState>((state) => ({ ...state, count: state.count + 1 }))(session),
 *     })),
 * )
 *
 * const session = mount(blueprint)(document.getElementById('app')!)
 * await session.ready
 * subscribe$<CounterState>((state) => { console.log(state.count) })(session)
 * ```
 */

import type { Observable, Subscription } from 'rxjs'
import type { Blueprint } from './domain/model/blueprint'
import type { LateTarget, Session } from './domain/model/session'
import type { RegisteredService, TokenLike, UnbrandedTokenName } from './domain/model/token'
import type { SchedulerPort, SsrPort } from './domain'
import type { Application, AttachConfig, AttachHandle } from './application/application'
import { createApplication as createApplicationWithPorts } from './application/application'
import type { ApplicationLimits } from './application/context'
import type { MountOptions } from './application/api/mount'
import type { InjectOptions } from './application/api/inject'
import type { InjectAllOptions } from './application/api/inject-all'
import { createDomHostAdapter, type DomHost, type DomHostAdapter } from './infrastructure/dom/host-adapter'

// ---------------------------------------------------------------------------
// Phase 1 — pure blueprint operators. They are not bound to any application.
// ---------------------------------------------------------------------------

export { createContext, pipe } from './domain/model/blueprint'
export type {
    Blueprint,
    BlueprintOperator,
    Factory,
    FactoryTools,
    HookFn,
    HookRegistration,
    HookType,
    ProviderLifecycle,
    ProviderRegistration,
} from './domain/model/blueprint'

export { defineToken, isPrivateToken, isPublicToken, validateTokenName } from './domain/model/token'
export type {
    PrivateToken,
    RegisteredService,
    ServiceRegistry,
    Token,
    TokenLike,
    TokenVisibility,
} from './domain/model/token'

export { provide } from './application/api/provide'
export type { ProvideOptions } from './application/api/provide'
export { onAdopt, onDispose, onMount, onResume, onSuspend } from './application/api/hooks'
export { merge } from './application/api/merge'

export { DocumentContextError, isDocumentContextError } from './domain/model/errors'
export type { ErrorCode } from './domain/model/errors'

export { isSession } from './domain/model/session'
export type {
    Host,
    HostEvent,
    HostEventListener,
    HostKind,
    HostListenerOptions,
    LateTarget,
    MountTarget,
    ServerHost,
    Session,
} from './domain/model/session'

export type {
    DisposalReason,
    LifecycleEvent,
    LifecycleEventType,
    SessionStatus,
} from './domain/model/lifecycle'

export type {
    ConnectivityPort,
    HostAdapter,
    SchedulerPort,
    ScopeTransportPort,
    SsrPort,
    TokensPort,
} from './domain'

export type { Application, AttachConfig, AttachHandle } from './application/application'
export type { ApplicationLimits } from './application/context'
export type { MountOptions } from './application/api/mount'
export type { InjectOptions } from './application/api/inject'
export type { InjectAllOptions } from './application/api/inject-all'
export type { DomHost, DomHostAdapter } from './infrastructure/dom/host-adapter'

/** Options for creating a pre-wired DOM application via the root entry {@link createApplication}. */
export interface DomApplicationOptions {
    /** Overrides the ambient `document` used by the default DOM host adapter. */
    readonly document?: Document
    /** Custom scheduler port passed to the default DOM host adapter. */
    readonly scheduler?: SchedulerPort
    /** Custom pre-built host adapter; when omitted, an owned DOM host adapter is created. */
    readonly host?: DomHostAdapter
    /** Optional SSR support for placeholder hosts. */
    readonly ssr?: SsrPort
    /** Overrides for application-level limits. */
    readonly limits?: Partial<ApplicationLimits>
}

// ---------------------------------------------------------------------------
// Phase 2 — verbs bound to the default application.
// ---------------------------------------------------------------------------

let defaultApplication: Application<DomHost, Element> | null = null
/** The DOM adapter created for the lazy default application, when this module owns it. */
let ownedAdapter: DomHostAdapter | null = null

function createWiredDomApplication(options?: DomApplicationOptions): {
    application: Application<DomHost, Element>
    ownedAdapter: DomHostAdapter | null
} {
    const ownAdapter =
        options?.host === undefined
            ? createDomHostAdapter({
                  ...(options?.document !== undefined ? { document: options.document } : {}),
                  ...(options?.scheduler !== undefined ? { scheduler: options.scheduler } : {}),
              })
            : null
    const host = options?.host ?? ownAdapter!
    const application = createApplicationWithPorts<DomHost, Element>({
        host,
        ...(options?.ssr !== undefined ? { ssr: options.ssr } : {}),
        ...(options?.limits !== undefined ? { limits: options.limits } : {}),
    })
    return { application, ownedAdapter: ownAdapter }
}

/**
 * Create an isolated, pre-wired DOM {@link Application}.
 *
 * Owns a DOM host adapter when `host` is omitted; `release()` disposes sessions and releases the
 * adapter (removes `context-mount` listener). Singleton scope is **per application**, not per page JS.
 *
 * @example
 * ```ts
 * import { createApplication, createContext } from '@sandlada/document-context'
 *
 * const app = createApplication()
 * const session = app.mount(createContext({ count: 0 }))(document.getElementById('app')!)
 * await session.ready
 *
 * console.log(app.read((state: { count: number }) => state.count)(session)) // 0
 * app.release()
 * ```
 *
 * @param options - Optional DOM document, scheduler, custom host adapter, SSR port, or limits.
 * @returns The isolated application.
 */
export function createApplication(options?: DomApplicationOptions): Application<DomHost, Element> {
    const { application, ownedAdapter: ownAdapter } = createWiredDomApplication(options)
    if (ownAdapter === null) {
        return application
    }
    const baseRelease = application.release.bind(application)
    return Object.assign(application, {
        release(): void {
            try {
                baseRelease()
            } finally {
                ownAdapter.release()
            }
        },
    })
}

/**
 * The lazy default application used by root Phase 2 re-exports (`mount`, `inject`, …).
 *
 * Created on first access; in Node without `document`, first access throws `HOST_INVALID`.
 *
 * @example
 * ```ts
 * import { getDefaultApplication } from '@sandlada/document-context'
 *
 * const app = getDefaultApplication()
 * console.log(typeof app.mount) // 'function'
 * ```
 *
 * @returns The default application.
 */
export function getDefaultApplication(): Application<DomHost, Element> {
    if (defaultApplication === null) {
        const wired = createWiredDomApplication()
        ownedAdapter = wired.ownedAdapter
        defaultApplication = wired.application
    }
    return defaultApplication
}

/**
 * Replace the lazy default application.
 *
 * Releases the previous instance (sessions disposed, owned DOM adapter detached). Pass `null` to
 * rebuild on the next {@link getDefaultApplication} call.
 *
 * @example
 * ```ts
 * import { setDefaultApplication, getDefaultApplication, createApplication } from '@sandlada/document-context'
 *
 * // Reset or customize the default application
 * setDefaultApplication(createApplication())
 * const app = getDefaultApplication()
 * ```
 *
 * @param application - The application to use, or `null` to rebuild lazily.
 */
export function setDefaultApplication(application: Application<DomHost, Element> | null): void {
    const previous = defaultApplication
    if (previous !== null && previous !== application) {
        previous.release()
        ownedAdapter?.release()
        ownedAdapter = null
    }
    defaultApplication = application
}

/**
 * Mount a blueprint on the **default application**. Synchronous session; see {@link Session.ready}.
 * {@link MountOptions} control keyed identity and TTL. Delegates to {@link getDefaultApplication}.
 *
 * @example
 * ```ts
 * import { createContext, mount, update, read } from '@sandlada/document-context'
 *
 * interface CounterState {
 *     count: number
 * }
 * const counterBlueprint = createContext<CounterState>({ count: 10 })
 *
 * const host = document.getElementById('counter-container')!
 * const session = mount(counterBlueprint, { token: 'app:counter-widget' })(host)
 * await session.ready
 *
 * update<CounterState>((s) => ({ count: s.count + 1 }))(session)
 * console.log(read<CounterState, number>((s) => s.count)(session)) // 11
 * ```
 *
 * @param blueprint - The blueprint to mount.
 * @param options - The mount options.
 * @returns A function that takes the mount target and returns the session.
 * @throws {@link DocumentContextError} with code `KEYED_CONFLICT` when another connected host
 *   holds the token, including while it resumes, or when the same-host conflict policy is `throw`.
 * @throws {@link DocumentContextError} for an invalid or disconnected host, token, or mount option.
 */
export function mount<S>(
    blueprint: Blueprint<S>,
    options?: MountOptions,
): (target: Element) => Session<S, DomHost> {
    return getDefaultApplication().mount(blueprint, options)
}

/**
 * Nearest-wins single-value injection on the default application. See {@link Application.inject}.
 *
 * @example
 * ```ts
 * import { createContext, defineToken, pipe, provide, mount, inject } from '@sandlada/document-context'
 *
 * interface LoggerService {
 *     log(msg: string): void
 * }
 * const loggerToken = defineToken<LoggerService>('public')('app:logger')
 *
 * const blueprint = pipe(
 *     createContext({}),
 *     provide(loggerToken, () => ({ log: (m) => console.log(`[LOG]: ${m}`) })),
 * )
 *
 * const host = document.getElementById('app-root')!
 * const childButton = document.getElementById('submit-btn')!
 * const session = mount(blueprint)(host)
 * await session.ready
 *
 * // Child component resolves service from ancestor hierarchy
 * const logger = await inject(loggerToken)(childButton)
 * logger.log('Button clicked')
 * ```
 *
 * @param token - The token to resolve.
 * @param options - The injection options.
 * @returns A function that takes the injection target.
 */
export function inject<T>(token: TokenLike<T>, options?: InjectOptions): (target: LateTarget<Element>) => Promise<T>
/**
 * Resolve a single dependency.
 *
 * @param token - The token name.
 * @param options - The injection options.
 * @returns A function that takes the injection target.
 */
export function inject<K extends string>(
    token: K & UnbrandedTokenName,
    options?: InjectOptions,
): (target: LateTarget<Element>) => Promise<RegisteredService<K>>
/**
 * Resolve a single dependency.
 *
 * @param token - The token name.
 * @param options - The injection options.
 * @returns A function that takes the injection target.
 */
export function inject<T>(token: TokenLike<T> | UnbrandedTokenName, options?: InjectOptions): (target: LateTarget<Element>) => Promise<T>
export function inject(
    token: TokenLike<any> | string,
    options?: InjectOptions,
): (target: LateTarget<Element>) => Promise<any> {
    return getDefaultApplication().inject(token as TokenLike<any>, options)
}

/**
 * One-shot `inject` as Observable on the default application. Unsubscribe = cancel.
 *
 * @example
 * ```ts
 * import { createContext, defineToken, pipe, provide, mount, inject$ } from '@sandlada/document-context'
 *
 * interface ConfigService {
 *     version: string
 * }
 * const configToken = defineToken<ConfigService>('public')('app:config')
 *
 * const blueprint = pipe(
 *     createContext({}),
 *     provide(configToken, () => ({ version: '1.0.0' })),
 * )
 *
 * const host = document.getElementById('app-root')!
 * const session = mount(blueprint)(host)
 * await session.ready
 *
 * const sub = inject$(configToken)(host).subscribe((cfg) => {
 *     console.log('App version:', cfg.version) // '1.0.0'
 * })
 * sub.unsubscribe()
 * ```
 *
 * @param token - The token to resolve.
 * @param options - The injection options.
 * @returns A function that takes the injection target.
 */
export function inject$<T>(
    token: TokenLike<T>,
    options?: InjectOptions,
): (target: LateTarget<Element>) => Observable<T>
/**
 * Resolve a single dependency as a stream.
 *
 * @param token - The token name.
 * @param options - The injection options.
 * @returns A function that takes the injection target.
 */
export function inject$<K extends string>(
    token: K & UnbrandedTokenName,
    options?: InjectOptions,
): (target: LateTarget<Element>) => Observable<RegisteredService<K>>
/**
 * Resolve a single dependency as a stream.
 *
 * @param token - The token name.
 * @param options - The injection options.
 * @returns A function that takes the injection target.
 */
export function inject$<T>(
    token: TokenLike<T> | UnbrandedTokenName,
    options?: InjectOptions,
): (target: LateTarget<Element>) => Observable<T>
export function inject$(
    token: TokenLike<any> | string,
    options?: InjectOptions,
): (target: LateTarget<Element>) => Observable<any> {
    return getDefaultApplication().inject$(token as TokenLike<any>, options)
}

/**
 * Collect `multi: true` providers on the default application. See {@link Application.injectAll}.
 *
 * @example
 * ```ts
 * import { createContext, defineToken, pipe, provide, mount, injectAll } from '@sandlada/document-context'
 *
 * interface Validator {
 *     name: string
 *     validate(val: string): boolean
 * }
 * const validatorToken = defineToken<Validator>('public')('app:validator')
 *
 * const formBlueprint = pipe(
 *     createContext({}),
 *     provide(validatorToken, () => ({ name: 'required', validate: (v) => v.length > 0 }), { multi: true }),
 *     provide(validatorToken, () => ({ name: 'email', validate: (v) => v.includes('@') }), { multi: true }),
 * )
 *
 * const formEl = document.getElementById('signup-form')!
 * const inputEl = document.getElementById('email-input')!
 * const session = mount(formBlueprint)(formEl)
 * await session.ready
 *
 * const validators = await injectAll(validatorToken)(inputEl)
 * const isValid = validators.every((v) => v.validate('user@example.com'))
 * console.log(isValid) // true
 * ```
 *
 * @param token - The token to collect.
 * @param options - The injection options.
 * @returns A function that takes the injection target.
 */
export function injectAll<T>(
    token: TokenLike<T>,
    options?: InjectAllOptions,
): (target: LateTarget<Element>) => Promise<T[]>
/**
 * Collect every multi-value provider of a token.
 *
 * @param token - The token name.
 * @param options - The injection options.
 * @returns A function that takes the injection target.
 */
export function injectAll<K extends string>(
    token: K & UnbrandedTokenName,
    options?: InjectAllOptions,
): (target: LateTarget<Element>) => Promise<RegisteredService<K>[]>
/**
 * Collect every multi-value provider of a token.
 *
 * @param token - The token name.
 * @param options - The injection options.
 * @returns A function that takes the injection target.
 */
export function injectAll<T>(
    token: TokenLike<T> | UnbrandedTokenName,
    options?: InjectAllOptions,
): (target: LateTarget<Element>) => Promise<T[]>
export function injectAll(
    token: TokenLike<any> | string,
    options?: InjectAllOptions,
): (target: LateTarget<Element>) => Promise<any[]> {
    return getDefaultApplication().injectAll(token as TokenLike<any>, options)
}

/**
 * One-shot {@link injectAll} as Observable on the default application.
 *
 * @example
 * ```ts
 * import { createContext, defineToken, pipe, provide, mount, injectAll$ } from '@sandlada/document-context'
 *
 * interface Plugin {
 *     name: string
 * }
 * const pluginToken = defineToken<Plugin>('public')('app:plugin')
 *
 * const blueprint = pipe(
 *     createContext({}),
 *     provide(pluginToken, () => ({ name: 'theme-ext' }), { multi: true }),
 * )
 *
 * const host = document.getElementById('toolbar')!
 * const session = mount(blueprint)(host)
 * await session.ready
 *
 * const sub = injectAll$(pluginToken)(host).subscribe((plugins) => {
 *     console.log('Active plugins:', plugins.map((p) => p.name))
 * })
 * sub.unsubscribe()
 * ```
 *
 * @param token - The token to collect.
 * @param options - The injection options.
 * @returns A function that takes the injection target.
 */
export function injectAll$<T>(
    token: TokenLike<T>,
    options?: InjectAllOptions,
): (target: LateTarget<Element>) => Observable<T[]>
/**
 * Collect every multi-value provider of a token as a stream.
 *
 * @param token - The token name.
 * @param options - The injection options.
 * @returns A function that takes the injection target.
 */
export function injectAll$<K extends string>(
    token: K & UnbrandedTokenName,
    options?: InjectAllOptions,
): (target: LateTarget<Element>) => Observable<RegisteredService<K>[]>
/**
 * Collect every multi-value provider of a token as a stream.
 *
 * @param token - The token name.
 * @param options - The injection options.
 * @returns A function that takes the injection target.
 */
export function injectAll$<T>(
    token: TokenLike<T> | UnbrandedTokenName,
    options?: InjectAllOptions,
): (target: LateTarget<Element>) => Observable<T[]>
export function injectAll$(
    token: TokenLike<any> | string,
    options?: InjectAllOptions,
): (target: LateTarget<Element>) => Observable<any[]> {
    return getDefaultApplication().injectAll$(token as TokenLike<any>, options)
}

/**
 * Synchronous snapshot read via the default application. See {@link Application.read}.
 *
 * @example
 * ```ts
 * import { createContext, mount, read } from '@sandlada/document-context'
 *
 * interface UserState {
 *     name: string
 *     unreadCount: number
 * }
 * const userBlueprint = createContext<UserState>({ name: 'Ada', unreadCount: 3 })
 *
 * const host = document.getElementById('user-badge')!
 * const session = mount(userBlueprint)(host)
 * await session.ready
 *
 * const unread = read<UserState, number>((s) => s.unreadCount)(session)
 * console.log(unread) // 3
 * ```
 *
 * @param selector - The projection applied to the snapshot.
 * @returns A function that takes the session.
 */
export function read<S, R>(selector: (state: S) => R): (session: Session<S, any>) => R {
    return getDefaultApplication().read(selector)
}

/**
 * Whole-snapshot replace via the default application. Returns `false` when disposed.
 *
 * @example
 * ```ts
 * import { createContext, mount, update, read } from '@sandlada/document-context'
 *
 * interface CounterState {
 *     count: number
 * }
 * const blueprint = createContext<CounterState>({ count: 0 })
 *
 * const host = document.getElementById('counter')!
 * const session = mount(blueprint)(host)
 * await session.ready
 *
 * const ok = update<CounterState>((state) => ({ count: state.count + 1 }))(session)
 * console.log(ok) // true (returns false if session was disposed)
 * console.log(read<CounterState, number>((s) => s.count)(session)) // 1
 * ```
 *
 * @param updater - The next snapshot, or a synchronous function that returns it.
 * @returns A function that takes the session.
 */
export function update<S>(updater: S | ((state: S) => S)): (session: Session<S, any>) => boolean {
    return getDefaultApplication().update(updater)
}

/**
 * Subscribe to {@link Session.state$} via the default application.
 *
 * @example
 * ```ts
 * import { createContext, mount, update, subscribe$ } from '@sandlada/document-context'
 *
 * interface CounterState {
 *     count: number
 * }
 * const blueprint = createContext<CounterState>({ count: 10 })
 *
 * const host = document.getElementById('widget')!
 * const label = document.getElementById('label')!
 * const session = mount(blueprint)(host)
 * await session.ready
 *
 * const sub = subscribe$<CounterState>((state) => {
 *     label.textContent = `Count: ${state.count}`
 * })(session)
 *
 * update<CounterState>((s) => ({ count: s.count + 1 }))(session)
 * // label.textContent updated to "Count: 11"
 *
 * sub.unsubscribe()
 * ```
 *
 * @param listener - The listener.
 * @returns A function that takes the session.
 */
export function subscribe$<S>(listener: (state: S) => void): (session: Session<S, any>) => Subscription {
    return getDefaultApplication().subscribe$(listener)
}

/**
 * Nearest active session lookup on the default application. Hidden during peer `starting`.
 *
 * @example
 * ```ts
 * import { createContext, mount, sessionAt } from '@sandlada/document-context'
 *
 * const blueprint = createContext({ area: 'settings' })
 * const host = document.getElementById('settings-panel')!
 * const innerButton = document.getElementById('save-btn')!
 *
 * const session = mount(blueprint)(host)
 * await session.ready
 *
 * const nearest = sessionAt(innerButton)
 * console.log(nearest === session) // true
 * ```
 *
 * @param target - The element.
 * @returns The session, or `null`.
 */
export function sessionAt(target: Element): Session<any, DomHost> | null {
    return getDefaultApplication().sessionAt(target)
}

/**
 * Cold nearest-session stream on the default application (follows in-document reparenting).
 *
 * @example
 * ```ts
 * import { createContext, mount, session$ } from '@sandlada/document-context'
 *
 * const blueprint = createContext({ panel: 'dashboard' })
 * const host = document.getElementById('dashboard-container')!
 * const card = document.getElementById('widget-card')!
 *
 * const session = mount(blueprint)(host)
 * await session.ready
 *
 * const sub = session$(card).subscribe((nearestSession) => {
 *     console.log('Nearest session status:', nearestSession?.status)
 * })
 * sub.unsubscribe()
 * ```
 *
 * @param target - The element.
 * @returns The observable.
 */
export function session$(target: Element): Observable<Session<any, DomHost> | null> {
    return getDefaultApplication().session$(target)
}

/**
 * Dispose via the default application. Must be the same app that mounted the session.
 *
 * @example
 * ```ts
 * import { createContext, pipe, onDispose, mount, dispose, update } from '@sandlada/document-context'
 *
 * const blueprint = pipe(
 *     createContext({ active: true }),
 *     onDispose((session) => {
 *         console.log('Teardown resources for session:', session.status)
 *     }),
 * )
 *
 * const host = document.getElementById('modal-root')!
 * const session = mount(blueprint)(host)
 * await session.ready
 *
 * dispose(session)
 * console.log(session.status) // 'disposed'
 *
 * const ok = update((s: any) => ({ ...s, active: false }))(session)
 * console.log(ok) // false (updates on disposed sessions are safely rejected)
 * ```
 *
 * @param session - The session.
 */
export function dispose(session: Session<any, any>): void {
    getDefaultApplication().dispose(session)
}

/**
 * User callbacks for session connectivity ({@link AttachConfig}) on the default application.
 *
 * @example
 * ```ts
 * import { createContext, mount, attach } from '@sandlada/document-context'
 *
 * const blueprint = createContext({ status: 'connected' })
 * const host = document.getElementById('custom-host')!
 * const session = mount(blueprint)(host)
 * await session.ready
 *
 * const handle = attach({
 *     onConnect: () => console.log('Host connected to DOM'),
 *     onDisconnect: () => console.log('Host disconnected from DOM'),
 * })(session)
 *
 * // Stop tracking when no longer needed
 * handle.detach()
 * ```
 *
 * @param config - The callbacks.
 * @returns A function that takes the session.
 */
export function attach(config: AttachConfig): (session: Session<any, any>) => AttachHandle {
    return getDefaultApplication().attach(config)
}
