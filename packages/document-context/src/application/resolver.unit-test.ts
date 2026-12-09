import { describe, expect, it } from 'vitest'
import { createContext, pipe } from '../domain/model/blueprint'
import { defineToken } from '../domain/model/token'
import type { ContextRequestDetail } from '../domain/ports/scope-transport'
import { provide } from './api/provide'
import { resolveProviderValue, resolveUsedValue } from './resolution/factory-runner'
import { joinsInFlight } from './resolution/locator'
import { createRequestHandler } from './resolution/request-handler'
import { detectUsesCycle } from './resolution/uses-graph'
import type { SessionRuntime } from './session'
import { createTestApplication } from './testing/fakes'

const themeToken = defineToken<string>('public')('app:theme')

describe('context request handler', () => {
    it('[SCOPE #4] callback 丟錯時不設 resolved', async () => {
        const { app, adapter } = createTestApplication()
        const session = app.mount(
            pipe(createContext({}), provide(themeToken, () => 'near')),
        )(adapter.createHost()) as SessionRuntime
        await session.ready

        const detail: ContextRequestDetail = {
            context: 'app:theme',
            callback: () => {
                throw new Error('boom')
            },
        }

        expect(() => createRequestHandler(session.owner, session)(detail)).toThrow('boom')
        expect(detail.resolved).toBeUndefined()
    })

    it('[SCOPE #4] callback 成功後才設 resolved', async () => {
        const { app, adapter } = createTestApplication()
        const session = app.mount(
            pipe(createContext({}), provide(themeToken, () => 'near')),
        )(adapter.createHost()) as SessionRuntime
        await session.ready

        let resolvedDuringCallback: boolean | undefined
        const detail: ContextRequestDetail = {
            context: 'app:theme',
            callback: () => {
                resolvedDuringCallback = detail.resolved
            },
        }

        createRequestHandler(session.owner, session)(detail)

        expect(resolvedDuringCallback).toBeUndefined()
        expect(detail.resolved).toBe(true)
    })

    it('[SCOPE #9] 落敗的單值 singleton 不回答 context-request', async () => {
        const { app, adapter } = createTestApplication()
        const token = defineToken<string>('public')('app:handler-singleton')
        let calls = 0
        const owner = app.mount(
            pipe(
                createContext({}),
                provide(token, () => 'multi', { lifecycle: 'singleton', multi: true }),
            ),
        )(adapter.createHost())
        await owner.ready
        const session = app.mount(
            pipe(
                createContext({}),
                provide(token, () => {
                    calls += 1
                    return 'single'
                }, { lifecycle: 'singleton' }),
            ),
        )(adapter.createHost()) as SessionRuntime
        await session.ready

        const values: unknown[] = []
        const detail: ContextRequestDetail = {
            context: 'app:handler-singleton',
            callback: (value: unknown) => {
                values.push(value)
            },
        }
        createRequestHandler(session.owner, session)(detail)
        await Promise.resolve()

        expect(values).toEqual([])
        expect(detail.resolved).toBeUndefined()
        expect(calls).toBe(0)
    })

    it('[SCOPE #8] detectUsesCycle 不讓同 token 的 multi 覆蓋單值註冊圖', () => {
        const tokenA = defineToken<string>('public')('app:cycle-a')
        const tokenB = defineToken<string>('public')('app:cycle-b')

        const falseCycleBlueprint = pipe(
            createContext({}),
            provide(tokenB, () => 'b'),
            provide(tokenA, ({ use }) => use(tokenB), { uses: [tokenB] }),
            provide(tokenA, ({ use }) => `${use(tokenA)}-multi`, { multi: true, uses: [tokenA] }),
        )
        expect(detectUsesCycle(falseCycleBlueprint.providers)).toBe(false)

        const hiddenCycleBlueprint = pipe(
            createContext({}),
            provide(tokenA, ({ use }) => String(use(tokenB)), { uses: [tokenB] }),
            provide(tokenB, ({ use }) => use(tokenA), { uses: [tokenA] }),
            provide(tokenA, () => 'multi', { multi: true }),
        )
        expect(detectUsesCycle(hiddenCycleBlueprint.providers)).toBe(true)
    })

    it('[SCOPE #7] assertUsesResolvable 忽略已 suspended 的祖先會話', async () => {
        const { app, adapter } = createTestApplication()
        const parentHost = adapter.createHost()
        const childHost = adapter.createHost()
        childHost.setParent(parentHost)

        const parentSession = app.mount(
            pipe(createContext({}), provide(themeToken, () => 'parked')),
            { token: 'app:parked-parent' },
        )(parentHost)
        await parentSession.ready

        adapter.setConnected(parentHost, false)
        await adapter.clock.flushMicrotasks()
        expect(parentSession.status).toBe('suspended')

        const derivedToken = defineToken<string>('public')('app:derived')
        const childSession = app.mount(
            pipe(
                createContext({}),
                provide(derivedToken, ({ use }) => use(themeToken), { uses: [themeToken] }),
            ),
        )(childHost)

        await expect(childSession.ready).rejects.toMatchObject({ code: 'UNKNOWN_SERVICE' })
    })

    it('[SCOPE #8] joinsInFlight 依明確的 ancestors 集合判斷 starting 會話是否可加入', async () => {
        const { app, adapter } = createTestApplication()
        let releaseMount: () => void = () => undefined
        const mountGate = new Promise<void>((resolve) => {
            releaseMount = resolve
        })
        const token = defineToken<string>('public')('app:inflight-ancestors')
        const startingHost = adapter.createHost()
        const startingSession = app.mount(
            pipe(
                createContext({}),
                provide(token, async () => {
                    await mountGate
                    return 'starting-value'
                }, { eager: true }),
            ),
        )(startingHost) as SessionRuntime
        await Promise.resolve()
        expect(startingSession.status).toBe('starting')

        const registration = startingSession.blueprint.providers[0]!
        expect(joinsInFlight(startingSession, registration)).toBe(false)
        expect(joinsInFlight(startingSession, registration, new Set([registration]))).toBe(true)

        releaseMount()
        await startingSession.ready
    })

    it('[SCOPE #8] Error.stack 不可用時 resolveUsedValue 仍以 ancestors 偵測環', async () => {
        const { app, adapter } = createTestApplication()
        const token = defineToken<string>('public')('app:no-stack-cycle')
        const host = adapter.createHost()
        let releaseFactory: () => void = () => undefined
        const gate = new Promise<void>((resolve) => {
            releaseFactory = resolve
        })
        const session = app.mount(
            pipe(
                createContext({}),
                provide(token, async () => {
                    await gate
                    return 'ok'
                }),
            ),
        )(host) as SessionRuntime
        await session.ready

        const registration = session.blueprint.providers[0]!
        const pending = app.inject(token)(session)
        await Promise.resolve()

        const errorCtor = Error as ErrorConstructor & { prepareStackTrace?: unknown; stackTraceLimit?: number }
        const hadPrepare = Object.prototype.hasOwnProperty.call(errorCtor, 'prepareStackTrace')
        const prevPrepare = errorCtor.prepareStackTrace
        const prevLimit = errorCtor.stackTraceLimit
        try {
            errorCtor.prepareStackTrace = () => undefined
            errorCtor.stackTraceLimit = 0
            await expect(
                resolveUsedValue(
                    session.owner,
                    session,
                    token,
                    undefined,
                    new Set([registration]),
                ),
            ).rejects.toMatchObject({ code: 'CIRCULAR_DEPENDENCY' })
        } finally {
            if (hadPrepare) {
                errorCtor.prepareStackTrace = prevPrepare
            } else {
                Reflect.deleteProperty(errorCtor, 'prepareStackTrace')
            }
            errorCtor.stackTraceLimit = prevLimit
            releaseFactory()
            await pending
        }
    })

    it('[SCOPE #8] transient 與 prototype 工廠在無環重疊呼叫時可並行，含於 ancestors 時拒絕環', async () => {
        const { app, adapter } = createTestApplication()
        const transientToken = defineToken<number>('public')('app:overlap-transient')
        const prototypeToken = defineToken<number>('public')('app:overlap-prototype')
        let transientCalls = 0
        let prototypeCalls = 0
        let releaseTransient: () => void = () => undefined
        let releasePrototype: () => void = () => undefined
        const transientGate = new Promise<void>((resolve) => {
            releaseTransient = resolve
        })
        const prototypeGate = new Promise<void>((resolve) => {
            releasePrototype = resolve
        })

        const session = app.mount(
            pipe(
                createContext({}),
                provide(transientToken, async () => {
                    transientCalls += 1
                    const current = transientCalls
                    await transientGate
                    return current
                }, { lifecycle: 'transient' }),
                provide(prototypeToken, async () => {
                    prototypeCalls += 1
                    const current = prototypeCalls
                    await prototypeGate
                    return current
                }, { lifecycle: 'prototype' }),
            ),
        )(adapter.createHost()) as SessionRuntime
        await session.ready

        const transientReg = session.blueprint.providers[0]!
        const prototypeReg = session.blueprint.providers[1]!

        const t1 = resolveProviderValue(session.owner, session, transientReg)
        const t2 = resolveProviderValue(session.owner, session, transientReg)
        const p1 = resolveProviderValue(session.owner, session, prototypeReg)
        const p2 = resolveProviderValue(session.owner, session, prototypeReg)

        await expect(
            resolveProviderValue(session.owner, session, transientReg, undefined, new Set([transientReg])),
        ).rejects.toMatchObject({ code: 'CIRCULAR_DEPENDENCY' })
        await expect(
            resolveProviderValue(session.owner, session, prototypeReg, undefined, new Set([prototypeReg])),
        ).rejects.toMatchObject({ code: 'CIRCULAR_DEPENDENCY' })

        releaseTransient()
        releasePrototype()
        await expect(Promise.all([t1, t2])).resolves.toEqual([1, 2])
        await expect(Promise.all([p1, p2])).resolves.toEqual([1, 2])
    })
})
