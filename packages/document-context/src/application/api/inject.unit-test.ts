import { describe, expect, it } from 'vitest'
import { createContext, pipe } from '../../domain/model/blueprint'
import { defineToken } from '../../domain/model/token'
import { DocumentContextError } from '../../domain/model/errors'
import { onMount } from './hooks'
import { provide } from './provide'
import { createTestApplication } from '../testing/fakes'

const themeToken = defineToken<string>('public')('app:theme')
const missingToken = defineToken<string>('public')('app:missing')

describe('inject', () => {
    it('[API #13] 非法公開名的 inject 拋 TOKEN_INVALID', () => {
        const { app, adapter } = createTestApplication()
        const host = adapter.createHost()
        expect(() => app.inject('no-namespace')(host)).toThrowError(DocumentContextError)
        try {
            app.inject('no-namespace')(host)
        } catch (error) {
            expect((error as DocumentContextError).code).toBe('TOKEN_INVALID')
        }
    })

    it.each(['inject$', 'injectAll$'] as const)('[RX #6] %s 遇到非法公開名時送出錯誤並關閉訂閱', (verb) => {
        const { app, adapter } = createTestApplication()
        const notifications: unknown[] = []
        const host = adapter.createHost()
        const stream = verb === 'inject$'
            ? app.inject$('no-namespace')(host)
            : app.injectAll$('no-namespace')(host)
        const subscription = stream.subscribe({
            next: (value: unknown) => notifications.push(value),
            error: (error: unknown) => notifications.push(error),
            complete: () => notifications.push('complete'),
        })

        expect(notifications).toEqual([expect.objectContaining({ code: 'TOKEN_INVALID' })])
        expect(subscription.closed).toBe(true)
    })

    it('[API #10] inject 不接受 timeoutMs 或 signal', () => {
        const { app } = createTestApplication()
        app.inject(themeToken, {
            // @ts-expect-error API #10：inject 沒有 timeoutMs
            timeoutMs: 1,
        })
        app.inject(themeToken, {
            // @ts-expect-error API #10：inject 沒有 signal
            signal: new AbortController().signal,
        })
    })

    it('[SCOPE #1] 單值注入近者勝', async () => {
        const { app, adapter } = createTestApplication()
        const outer = adapter.createHost()
        const inner = adapter.createHost()
        inner.setParent(outer)

        const outerSession = app.mount(
            pipe(createContext({}), provide(themeToken, () => 'outer')),
        )(outer)
        const innerSession = app.mount(
            pipe(createContext({}), provide(themeToken, () => 'inner')),
        )(inner)
        await outerSession.ready
        await innerSession.ready

        await expect(app.inject(themeToken)(inner)).resolves.toBe('inner')
    })

    it('[SCOPE #12] Session 目標無提供者時立即拒絕', async () => {
        const { app, adapter } = createTestApplication()
        const session = app.mount(createContext({}))(adapter.createHost())
        await session.ready

        await expect(app.inject(missingToken)(session)).rejects.toMatchObject({
            code: 'UNKNOWN_SERVICE',
        })
    })

    it('[ERR #1] 元素 pending 確認斷線以 UNCONNECTED_HOST 拒絕且不寫入 errors$', async () => {
        const { app, adapter } = createTestApplication()
        const host = adapter.createHost()
        const session = app.mount(createContext({}))(adapter.createHost())
        await session.ready

        const errors: string[] = []
        session.errors$.subscribe((error) => errors.push(error.code))

        const disconnected = app.inject(themeToken)(host)
        adapter.setConnected(host, false)
        await adapter.clock.flushMicrotasks()

        await expect(disconnected).rejects.toMatchObject({ code: 'UNCONNECTED_HOST' })
        expect(errors).toEqual([])
    })

    it('[ERR #1] 注入當下未連線要等微任務確認，期間接回則繼續', async () => {
        const { app, adapter } = createTestApplication()
        const providerHost = adapter.createHost()
        const leaf = adapter.createHost()
        const provider = app.mount(
            pipe(createContext({}), provide(themeToken, () => 'dark')),
        )(providerHost)
        await provider.ready

        adapter.setConnected(leaf, false)
        const pending = app.inject(themeToken)(leaf)
        leaf.setParent(providerHost)
        adapter.setConnected(leaf, true)
        await adapter.clock.flushMicrotasks()

        await expect(pending).resolves.toBe('dark')
    })

    it('[ERR #1] 注入當下未連線且微任務後仍不在，才拒絕', async () => {
        const { app, adapter } = createTestApplication()
        const leaf = adapter.createHost()
        adapter.setConnected(leaf, false)

        let settled = false
        const pending = app.inject(themeToken)(leaf).then(
            () => {
                settled = true
                return 'fulfilled'
            },
            (error: unknown) => {
                settled = true
                return error
            },
        )
        await Promise.resolve()
        expect(settled).toBe(false)

        await adapter.clock.flushMicrotasks()
        await expect(pending).resolves.toMatchObject({ code: 'UNCONNECTED_HOST' })
    })

    it('[ERR #8] Session 目標等待在會話 dispose 後以 DISPOSED_SESSION 拒絕', async () => {
        const { app, adapter } = createTestApplication()
        const session = app.mount(createContext({}))(adapter.createHost())
        await session.ready

        const waiting = app.inject(missingToken, { wait: true })(session)
        app.dispose(session)

        await expect(waiting).rejects.toMatchObject({ code: 'DISPOSED_SESSION' })
    })

    it('[RX #7] 釋放 Application 時未決的元素注入以 DISPOSED_SESSION 結束', async () => {
        const { app, adapter } = createTestApplication()
        const host = adapter.createHost()
        const pending = app.inject(themeToken)(host)

        app.release()
        app.release()

        await expect(pending).rejects.toMatchObject({ code: 'DISPOSED_SESSION' })
        expect(() => app.mount(createContext({}))(host)).toThrowError(DocumentContextError)
    })

    it('[SCOPE #12] 元素目標在提供者出現前保持 pending', async () => {
        const { app, adapter } = createTestApplication()
        const host = adapter.createHost()
        let settled = false
        const pending = app.inject(themeToken)(host).then((value) => {
            settled = true
            return value
        })

        await Promise.resolve()
        expect(settled).toBe(false)

        const provider = app.mount(
            pipe(createContext({}), provide(themeToken, () => 'late')),
        )(host)
        await provider.ready
        await adapter.clock.flushMicrotasks()

        await expect(pending).resolves.toBe('late')
    })

    it('[ERR #8] 元素搬離原會話後，舊會話銷毀不再結束等待', async () => {
        const { app, adapter } = createTestApplication()
        const previous = adapter.createHost()
        const next = adapter.createHost()
        const leaf = adapter.createHost()
        leaf.setParent(previous)
        const owner = app.mount(createContext({}))(previous)
        await owner.ready
        const provider = app.mount(
            pipe(createContext({}), provide(themeToken, () => 'dark')),
        )(next)
        await provider.ready

        const pending = app.inject(themeToken)(leaf)
        leaf.setParent(next)
        app.dispose(owner)
        await adapter.clock.flushMicrotasks()

        await expect(pending).resolves.toBe('dark')
    })

    it('[ERR #8] 元素搬到新會話後，由新會話的銷毀結束等待', async () => {
        const { app, adapter } = createTestApplication()
        const previous = adapter.createHost()
        const next = adapter.createHost()
        const leaf = adapter.createHost()
        leaf.setParent(previous)
        const owner = app.mount(createContext({}))(previous)
        await owner.ready
        const moved = app.mount(createContext({}))(next)
        await moved.ready

        let outcome: unknown = 'pending'
        const pending = app.inject(missingToken)(leaf).then(
            () => {
                outcome = 'fulfilled'
            },
            (error: unknown) => {
                outcome = error
            },
        )
        leaf.setParent(next)
        app.dispose(owner)
        await adapter.clock.flushMicrotasks()
        await Promise.resolve()

        expect(outcome).toBe('pending')

        app.dispose(moved)
        await pending
        expect(outcome).toMatchObject({ code: 'DISPOSED_SESSION' })
    })

    it('[ERR #8] 元素 pending 在所屬會話銷毀後以 DISPOSED_SESSION 結束', async () => {
        const { app, adapter } = createTestApplication()
        const host = adapter.createHost()
        const session = app.mount(createContext({}))(host)
        await session.ready

        const pending = app.inject(missingToken)(host)
        const settled = pending.then(
            () => 'fulfilled',
            (error: unknown) => error,
        )
        app.dispose(session)

        let timer: ReturnType<typeof setTimeout> | undefined
        const outcome = await Promise.race([
            settled,
            new Promise<string>((resolve) => {
                timer = setTimeout(() => resolve('timeout'), 300)
            }),
        ])
        if (timer !== undefined) {
            clearTimeout(timer)
        }

        expect(host.isConnected).toBe(true)
        expect(outcome).toMatchObject({ code: 'DISPOSED_SESSION' })
    })

    it('[SCOPE #13][ERR #13] pending 溢位以 PENDING_LIMIT_EXCEEDED 拒絕', async () => {
        const { app, adapter } = createTestApplication({ limits: { maxPendingInjections: 1 } })
        const first = adapter.createHost()
        const second = adapter.createHost()

        void app.inject(missingToken)(first).catch(() => undefined)
        await expect(app.inject(missingToken)(second)).rejects.toMatchObject({
            code: 'PENDING_LIMIT_EXCEEDED',
        })
    })

    it('[API #18] 對 disposed 會話注入以 DISPOSED_SESSION 拒絕', async () => {
        const { app, adapter } = createTestApplication()
        const session = app.mount(createContext({}))(adapter.createHost())
        await session.ready
        app.dispose(session)

        await expect(app.inject(themeToken)(session)).rejects.toMatchObject({
            code: 'DISPOSED_SESSION',
        })
    })

    it('[API #18] disposed 會話的 update 回傳 false', async () => {
        const { app, adapter } = createTestApplication()
        const session = app.mount(createContext({ count: 0 }))(adapter.createHost())
        await session.ready
        app.dispose(session)

        expect(app.update((state) => ({ count: state.count + 1 }))(session)).toBe(false)
    })

    it('[RX #10] 取消不寫入 errors$', async () => {
        const { app, adapter } = createTestApplication()
        const host = adapter.createHost()
        const session = app.mount(createContext({}))(host)
        await session.ready

        const errors: string[] = []
        session.errors$.subscribe((error) => errors.push(error.code))

        let failed = false
        const subscription = app.inject$(missingToken)(host).subscribe({
            error: () => {
                failed = true
            },
        })
        subscription.unsubscribe()

        expect(failed).toBe(false)
        expect(errors).toEqual([])
    })

    it('[RX #10] 退訂 inject$ 使串流 complete 且不送錯誤', async () => {
        const { app, adapter } = createTestApplication()
        const host = adapter.createHost()
        const session = app.mount(createContext({}))(host)
        await session.ready

        const errors: string[] = []
        session.errors$.subscribe((error) => errors.push(error.code))

        let completed = false
        let failed = false
        const subscription = app.inject$(missingToken)(host).subscribe({
            error: () => {
                failed = true
            },
            complete: () => {
                completed = true
            },
        })
        subscription.unsubscribe()

        expect(completed).toBe(true)
        expect(failed).toBe(false)
        expect(errors).toEqual([])
    })

    it('[API #11] inject$ 送出一筆後 complete', async () => {
        const { app, adapter } = createTestApplication()
        const host = adapter.createHost()
        const session = app.mount(
            pipe(createContext({}), provide(themeToken, () => 'dark')),
        )(host)
        await session.ready

        const values: string[] = []
        let completed = false
        await new Promise<void>((resolve) => {
            app.inject$(themeToken)(host).subscribe({
                next: (value) => values.push(value),
                complete: () => {
                    completed = true
                    resolve()
                },
            })
        })

        expect(values).toEqual(['dark'])
        expect(completed).toBe(true)
    })

    it('[SCOPE #1] 存在 multi 註冊時單值注入仍 nearest-wins', async () => {
        const { app, adapter } = createTestApplication()
        const outer = adapter.createHost()
        const inner = adapter.createHost()
        inner.setParent(outer)

        const outerSession = app.mount(
            pipe(createContext({}), provide(themeToken, () => 'outer', { multi: true })),
        )(outer)
        const innerSession = app.mount(
            pipe(createContext({}), provide(themeToken, () => 'inner')),
        )(inner)
        await outerSession.ready
        await innerSession.ready

        await expect(app.inject(themeToken)(inner)).resolves.toBe('inner')
    })

    it('[LC #10] 進行中的工廠等待在 dispose 時以 DISPOSED_SESSION 結束', async () => {
        const { app, adapter } = createTestApplication()
        let release: (() => void) | undefined
        const session = app.mount(
            pipe(
                createContext({}),
                provide(themeToken, () => new Promise<string>((resolve) => {
                    release = () => resolve('late')
                })),
            ),
        )(adapter.createHost())
        await session.ready

        const pending = app.inject(themeToken)(session)
        const settled = pending.then(
            () => 'fulfilled',
            (error: unknown) => error,
        )
        app.dispose(session)

        let timer: ReturnType<typeof setTimeout> | undefined
        const outcome = await Promise.race([
            settled,
            new Promise<string>((resolve) => {
                timer = setTimeout(() => resolve('timeout'), 300)
            }),
        ])
        if (timer !== undefined) {
            clearTimeout(timer)
        }
        release?.()

        expect(outcome).toMatchObject({ code: 'DISPOSED_SESSION' })
    })

    it('[API #11] inject$ 轉發工廠拋出的值，不改寫成 UNKNOWN_SERVICE', async () => {
        const { app, adapter } = createTestApplication()
        const host = adapter.createHost()
        const session = app.mount(
            pipe(
                createContext({}),
                provide(themeToken, () => {
                    throw 'boom'
                }),
            ),
        )(host)
        await session.ready

        const promiseError = await app.inject(themeToken)(session).then(
            () => undefined,
            (error: unknown) => error,
        )
        const streamError = await new Promise<unknown>((resolve) => {
            app.inject$(themeToken)(session).subscribe({
                error: (error: unknown) => resolve(error),
            })
        })

        expect(promiseError).toBe('boom')
        expect(streamError).toBe('boom')
    })

    it('[API #11] 等待中的元素注入轉發工廠拋出的值', async () => {
        const { app, adapter } = createTestApplication()
        const host = adapter.createHost()
        const pending = app.inject(themeToken)(host)
        const provider = app.mount(
            pipe(
                createContext({}),
                provide(themeToken, () => {
                    throw 'boom'
                }),
            ),
        )(host)
        await provider.ready
        await adapter.clock.flushMicrotasks()

        await expect(pending).rejects.toBe('boom')
    })

    it('[LC #2] 元素 inject 不加入仍在 starting 的進行中工廠', async () => {
        const { app, adapter } = createTestApplication()
        let releaseFactory: () => void = () => undefined
        const factoryGate = new Promise<void>((resolve) => {
            releaseFactory = resolve
        })
        let releaseMount: () => void = () => undefined
        const mountGate = new Promise<void>((resolve) => {
            releaseMount = resolve
        })
        const parent = adapter.createHost()
        const child = adapter.createHost()
        child.setParent(parent)
        const session = app.mount(
            pipe(
                createContext({}),
                provide(
                    themeToken,
                    async () => {
                        await factoryGate
                        return 'dark'
                    },
                    { eager: true },
                ),
                onMount(() => mountGate),
            ),
        )(parent)
        for (let step = 0; step < 4; step += 1) {
            await Promise.resolve()
        }
        expect(session.status).toBe('starting')

        let settled = false
        const pending = app.inject(themeToken)(child).then((value) => {
            settled = true
            return value
        })
        for (let step = 0; step < 4; step += 1) {
            await Promise.resolve()
        }
        expect(settled).toBe(false)

        releaseFactory()
        for (let step = 0; step < 6; step += 1) {
            await Promise.resolve()
        }
        expect(session.status).toBe('starting')
        expect(settled).toBe(false)

        releaseMount()
        await session.ready
        await adapter.clock.flushMicrotasks()
        await expect(pending).resolves.toBe('dark')
    })

    it('[PERF/RACE] 等待中的元素 inject 在非同步 transient 工廠解析期間不重複呼叫工廠', async () => {
        const { app, adapter } = createTestApplication()
        const host = adapter.createHost()
        const unrelated = adapter.createHost()
        let calls = 0
        let releaseFactory: () => void = () => undefined
        const gate = new Promise<void>((resolve) => {
            releaseFactory = resolve
        })

        const pending = app.inject(themeToken)(host)
        const provider = app.mount(
            pipe(
                createContext({}),
                provide(
                    themeToken,
                    async () => {
                        calls += 1
                        await gate
                        return `v-${calls}`
                    },
                    { lifecycle: 'transient' },
                ),
            ),
        )(host)
        await provider.ready
        await adapter.clock.flushMicrotasks()
        expect(calls).toBe(1)

        // 另一不相關宿主掛載會再次排程 pending 重試，不應重跑已在途中的 transient 工廠
        const other = app.mount(createContext({}))(unrelated)
        await other.ready
        await adapter.clock.flushMicrotasks()
        expect(calls).toBe(1)

        releaseFactory()
        await expect(pending).resolves.toBe('v-1')
        expect(calls).toBe(1)
    })

    it('[RACE] 更近的非同步提供者後來掛載時取代舊在途嘗試，且舊嘗試拒絕不誤殺請求', async () => {
        const { app, adapter } = createTestApplication()
        const outer = adapter.createHost()
        const inner = adapter.createHost()
        const leaf = adapter.createHost()
        inner.setParent(outer)
        leaf.setParent(inner)

        let rejectOuter: (reason?: unknown) => void = () => undefined
        const outerGate = new Promise<string>((_, reject) => {
            rejectOuter = reject
        })
        let resolveInner: (value: string) => void = () => undefined
        const innerGate = new Promise<string>((resolve) => {
            resolveInner = resolve
        })

        const pending = app.inject(themeToken)(leaf)

        const outerSession = app.mount(
            pipe(
                createContext({}),
                provide(themeToken, () => outerGate),
            ),
        )(outer)
        await outerSession.ready
        await adapter.clock.flushMicrotasks()

        const innerSession = app.mount(
            pipe(
                createContext({}),
                provide(themeToken, () => innerGate),
            ),
        )(inner)
        await innerSession.ready
        await adapter.clock.flushMicrotasks()

        // 外層較遠的舊嘗試先 reject，不應拒絕已改由 inner 解析中的請求
        rejectOuter(new Error('stale outer error'))
        await Promise.resolve()
        await Promise.resolve()

        resolveInner('inner')
        await expect(pending).resolves.toBe('inner')
    })

    it('[SCOPE #8] 超過 stackTraceLimit 的深層非同步 inject 環仍以 CIRCULAR_DEPENDENCY 拒絕', async () => {
        const a = defineToken<string>('public')('app:deep-async-a')
        const b = defineToken<string>('public')('app:deep-async-b')
        const { app, adapter } = createTestApplication()
        const session = app.mount(
            pipe(
                createContext({}),
                provide(
                    a,
                    async ({ inject }) => {
                        for (let step = 0; step < 16; step += 1) {
                            await Promise.resolve()
                        }
                        return inject(b)
                    },
                    { eager: true },
                ),
                provide(b, async ({ inject }) => {
                    for (let step = 0; step < 16; step += 1) {
                        await Promise.resolve()
                    }
                    return inject(a)
                }),
            ),
        )(adapter.createHost())

        await expect(session.ready).rejects.toMatchObject({ code: 'CIRCULAR_DEPENDENCY' })
    })

    it('[SCOPE #8] transient 與 prototype 重疊呼叫各自完成，但自身動態環仍以 CIRCULAR_DEPENDENCY 拒絕', async () => {
        const transientToken = defineToken<number>('public')('app:inject-overlap-transient')
        const prototypeToken = defineToken<number>('public')('app:inject-overlap-prototype')
        const cyclicTransient = defineToken<string>('public')('app:cyclic-transient')
        const { app, adapter } = createTestApplication()
        let transientCalls = 0
        let prototypeCalls = 0
        let release: () => void = () => undefined
        const gate = new Promise<void>((resolve) => {
            release = resolve
        })

        const host = adapter.createHost()
        const session = app.mount(
            pipe(
                createContext({}),
                provide(transientToken, async () => {
                    transientCalls += 1
                    const id = transientCalls
                    await gate
                    return id
                }, { lifecycle: 'transient' }),
                provide(prototypeToken, async () => {
                    prototypeCalls += 1
                    const id = prototypeCalls
                    await gate
                    return id
                }, { lifecycle: 'prototype' }),
                provide(
                    cyclicTransient,
                    async ({ inject }) => {
                        await Promise.resolve()
                        return inject(cyclicTransient)
                    },
                    { lifecycle: 'transient' },
                ),
            ),
        )(host)
        await session.ready

        const t1 = app.inject(transientToken)(host)
        const t2 = app.inject(transientToken)(host)
        const p1 = app.inject(prototypeToken)(host)
        const p2 = app.inject(prototypeToken)(host)
        release()

        await expect(Promise.all([t1, t2])).resolves.toEqual([1, 2])
        await expect(Promise.all([p1, p2])).resolves.toEqual([1, 2])
        await expect(app.inject(cyclicTransient)(host)).rejects.toMatchObject({
            code: 'CIRCULAR_DEPENDENCY',
        })
    })

    it('[SCOPE #8] Error.stack 不可用時工廠動態 inject 環仍以 CIRCULAR_DEPENDENCY 拒絕', async () => {
        const a = defineToken<string>('public')('app:nostack-a')
        const b = defineToken<string>('public')('app:nostack-b')
        const { app, adapter } = createTestApplication()
        const errorCtor = Error as ErrorConstructor & { prepareStackTrace?: unknown; stackTraceLimit?: number }
        const hadPrepare = Object.prototype.hasOwnProperty.call(errorCtor, 'prepareStackTrace')
        const prevPrepare = errorCtor.prepareStackTrace
        const prevLimit = errorCtor.stackTraceLimit

        try {
            errorCtor.prepareStackTrace = () => undefined
            errorCtor.stackTraceLimit = 0

            const session = app.mount(
                pipe(
                    createContext({}),
                    provide(
                        a,
                        async ({ inject }) => {
                            await Promise.resolve()
                            return inject(b)
                        },
                        { eager: true },
                    ),
                    provide(b, async ({ inject }) => {
                        await Promise.resolve()
                        return inject(a)
                    }),
                ),
            )(adapter.createHost())

            await expect(session.ready).rejects.toMatchObject({ code: 'CIRCULAR_DEPENDENCY' })
        } finally {
            if (hadPrepare) {
                errorCtor.prepareStackTrace = prevPrepare
            } else {
                Reflect.deleteProperty(errorCtor, 'prepareStackTrace')
            }
            errorCtor.stackTraceLimit = prevLimit
        }
    })
})
