import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { createContext, pipe, type HookFn } from '../../domain/model/blueprint'
import { onAdopt, onDispose, onMount, onResume, onSuspend } from '../api/hooks'
import type { SessionRuntime } from '../session'
import { createTestApplication } from '../testing/fakes'
import { runHooks, settleHooks } from './hooks'

describe('hook execution', () => {
    it('[LC #8] onMount FIFO / onDispose LIFO', async () => {
        const order: string[] = []
        const blueprint = pipe(
            createContext({ count: 0 }),
            onMount(() => {
                order.push('mount-1')
            }),
            onMount(() => {
                order.push('mount-2')
            }),
            onDispose(() => {
                order.push('dispose-1')
            }),
            onDispose(() => {
                order.push('dispose-2')
            }),
        )
        const { app, adapter } = createTestApplication()
        const session = app.mount(blueprint)(adapter.createHost())

        await session.ready
        expect(order).toEqual(['mount-1', 'mount-2'])

        app.dispose(session)
        expect(order).toEqual(['mount-1', 'mount-2', 'dispose-2', 'dispose-1'])
    })

    it('[LC #8] onDispose 回傳的函式會執行', async () => {
        const order: string[] = []
        const blueprint = pipe(
            createContext({ count: 0 }),
            onDispose(() => {
                order.push('dispose')
                return () => {
                    order.push('cleanup')
                }
            }),
        )
        const { app, adapter } = createTestApplication()
        const session = app.mount(blueprint)(adapter.createHost())
        await session.ready

        app.dispose(session)

        expect(order).toEqual(['dispose', 'cleanup'])
    })

    it('[LC #9][ERR #9] onDispose 的 Promise 拒絕進入 errors$', async () => {
        const { app, adapter } = createTestApplication()
        const session = app.mount(
            pipe(
                createContext({ count: 0 }),
                onDispose(() => Promise.reject(new Error('dispose failed'))),
            ),
        )(adapter.createHost())
        await session.ready

        const codes: string[] = []
        session.errors$.subscribe((error) => codes.push(error.code))
        app.dispose(session)
        await Promise.resolve()
        await Promise.resolve()

        expect(session.status).toBe('disposed')
        expect(codes).toContain('HOOK_ERROR')
    })

    it('[LC #9] 非同步銷毀等待另一個 realm 的 Promise 並回報拒絕', async () => {
        const { app, adapter } = createTestApplication()
        const failure = new Error('cross-realm dispose failed')
        let rejectHook!: (reason: Error) => void
        const result: Promise<void> = runInNewContext(
            'new Promise((resolve, reject) => capture(reject))',
            { capture: (reject: typeof rejectHook) => { rejectHook = reject } },
        )
        void result.catch(() => undefined)
        const session = app.mount(
            pipe(createContext({}), onDispose(() => result)),
        )(adapter.createHost())
        await session.ready

        const codes: string[] = []
        session.errors$.subscribe({
            next: (error) => codes.push(error.code),
            complete: () => codes.push('complete'),
        })
        const disposed = session[Symbol.asyncDispose]()
        expect(codes).toEqual([])
        rejectHook(failure)
        await disposed

        expect(codes).toEqual(['HOOK_ERROR', 'complete'])
    })

    it('[LC #8] 清理函式排在 onDispose 之前且不因暫停執行', async () => {
        const order: string[] = []
        const blueprint = pipe(
            createContext({ count: 0 }),
            onMount(() => {
                order.push('mount')
                return () => {
                    order.push('cleanup')
                }
            }),
            onSuspend(() => {
                order.push('suspend')
            }),
            onDispose(() => {
                order.push('dispose')
            }),
        )
        const { app, adapter } = createTestApplication()
        const host = adapter.createHost()
        const session = app.mount(blueprint, { token: 'app:cleanup' })(host)
        await session.ready

        adapter.setConnected(host, false)
        await adapter.clock.flushMicrotasks()

        expect(order).toEqual(['mount', 'suspend'])

        app.dispose(session)
        expect(order).toEqual(['mount', 'suspend', 'cleanup', 'dispose'])
    })

    it('[LC #9] onMount 失敗使 ready 拒絕且會話 disposed', async () => {
        const blueprint = pipe(
            createContext({ count: 0 }),
            onMount(() => {
                throw new Error('mount failed')
            }),
        )
        const { app, adapter } = createTestApplication()
        const session = app.mount(blueprint)(adapter.createHost())

        await expect(session.ready).rejects.toThrow('mount failed')
        expect(session.status).toBe('disposed')
    })

    it('[LC #9] onMount 從另一個 realm 回傳的 Promise 拒絕使 ready 失敗', async () => {
        const { app, adapter } = createTestApplication()
        const failure = new Error('cross-realm mount failed')
        const result: Promise<void> = runInNewContext('Promise.reject(failure)', { failure })
        // Keep the rejected promise handled even if the hook runner ignores it.
        void result.catch(() => undefined)
        const session = app.mount(
            pipe(createContext({}), onMount(() => result)),
        )(adapter.createHost())

        await expect(session.ready).rejects.toBe(failure)
        expect(session.status).toBe('disposed')
    })

    it('[LC #9] onMount 拋出的非 Error 原樣拒絕 ready', async () => {
        const { app, adapter } = createTestApplication()
        const session = app.mount(
            pipe(
                createContext({ count: 0 }),
                onMount(() => {
                    throw 'mount failed'
                }),
            ),
        )(adapter.createHost())

        await expect(session.ready).rejects.toBe('mount failed')
        expect(session.status).toBe('disposed')
    })

    it('[LC #9] onSuspend 失敗只進 errors$ 且其餘鉤子繼續', async () => {
        const order: string[] = []
        const blueprint = pipe(
            createContext({ count: 0 }),
            onSuspend(() => {
                throw new Error('suspend failed')
            }),
            onSuspend(() => {
                order.push('second-suspend')
            }),
        )
        const { app, adapter } = createTestApplication()
        const host = adapter.createHost()
        const session = app.mount(blueprint, { token: 'app:hook-error' })(host)
        await session.ready

        const codes: string[] = []
        session.errors$.subscribe((error) => codes.push(error.code))

        adapter.setConnected(host, false)
        await adapter.clock.flushMicrotasks()

        expect(codes).toContain('HOOK_ERROR')
        expect(order).toEqual(['second-suspend'])
    })

    it.each([
        { hook: onSuspend, trigger: 'disconnect' },
        { hook: onAdopt, trigger: 'adopt' },
    ] as const)('[LC #8] $trigger 等待另一個 realm 的 Promise 後才執行下一個鉤子', async ({ hook, trigger }) => {
        const { app, adapter } = createTestApplication()
        const host = adapter.createHost()
        const order: string[] = []
        let finish!: () => void
        let secondRan!: () => void
        const completed = new Promise<void>((resolve) => { secondRan = resolve })
        const result: Promise<void> = runInNewContext(
            'new Promise((resolve) => capture(resolve))',
            { capture: (resolve: () => void) => { finish = resolve } },
        )
        const session = app.mount(
            pipe(
                createContext({}),
                hook(() => {
                    order.push('first')
                    return result
                }),
                hook(() => {
                    order.push('second')
                    secondRan()
                }),
            ),
            { token: 'app:cross-realm-hook' },
        )(host)
        await session.ready

        if (trigger === 'disconnect') {
            adapter.setConnected(host, false)
        } else {
            adapter.adopt(host, {})
        }
        await adapter.clock.flushMicrotasks()
        expect(order).toEqual(['first'])

        finish()
        await completed
        expect(order).toEqual(['first', 'second'])
    })

    it('[LC #8] 會話已 disposed 後不再跑後續 onSuspend', async () => {
        const order: string[] = []
        const { app, adapter } = createTestApplication()
        const host = adapter.createHost()
        const session = app.mount(
            pipe(
                createContext({ count: 0 }),
                onSuspend((current) => {
                    order.push('suspend')
                    app.dispose(current)
                }),
                onSuspend(() => {
                    order.push('suspend-again')
                }),
                onDispose(() => {
                    order.push('dispose')
                }),
            ),
            { token: 'app:suspend-dispose' },
        )(host)
        await session.ready

        adapter.setConnected(host, false)
        await adapter.clock.flushMicrotasks()

        expect(order).toEqual(['suspend', 'dispose'])
        expect(session.status).toBe('disposed')
    })

    it('[LC #8] onSuspend / onResume / onAdopt 回傳的函式不註冊為 cleanup', async () => {
        let nonMountCleanups = 0
        const spuriousCleanup = (): (() => void) => {
            return () => {
                nonMountCleanups += 1
            }
        }
        const blueprint = pipe(
            createContext({ count: 0 }),
            onSuspend(spuriousCleanup as unknown as HookFn),
            onResume(spuriousCleanup as unknown as HookFn),
            onAdopt(spuriousCleanup as unknown as HookFn),
        )

        const { app, adapter } = createTestApplication()
        const host = adapter.createHost()
        const session = app.mount(blueprint, { token: 'app:no-spurious-cleanup' })(host)
        await session.ready

        for (let cycle = 0; cycle < 3; cycle += 1) {
            adapter.setConnected(host, false)
            await adapter.clock.flushMicrotasks()
            expect(session.status).toBe('suspended')

            adapter.setConnected(host, true)
            app.mount(blueprint, { token: 'app:no-spurious-cleanup' })(host)
            await Promise.resolve()
            expect(session.status).toBe('active')
        }

        host.setParent(adapter.createHost())
        await Promise.resolve()

        app.dispose(session)
        expect(nonMountCleanups).toBe(0)
    })

    it('[LC #9] onSuspend 非同步拒絕回報 HOOK_ERROR 並繼續執行後續鉤子', async () => {
        const order: string[] = []
        const { app, adapter } = createTestApplication()
        const host = adapter.createHost()
        const session = app.mount(
            pipe(
                createContext({ count: 0 }),
                onSuspend(() => Promise.reject(new Error('async suspend failed'))),
                onSuspend(() => {
                    order.push('second-suspend')
                }),
            ),
            { token: 'app:async-suspend-reject' },
        )(host)
        await session.ready

        const codes: string[] = []
        session.errors$.subscribe((error) => codes.push(error.code))

        adapter.setConnected(host, false)
        await adapter.clock.flushMicrotasks()
        await Promise.resolve()
        await Promise.resolve()

        expect(codes).toContain('HOOK_ERROR')
        expect(order).toEqual(['second-suspend'])
    })

    it('[LC #8] 非同步 onSuspend 期間會話被銷毀時不再執行後續鉤子', async () => {
        const order: string[] = []
        let resolveSuspend!: () => void
        let rejectSuspend!: (reason: Error) => void
        const { app, adapter } = createTestApplication()
        const host1 = adapter.createHost()
        const session1 = app.mount(
            pipe(
                createContext({ count: 0 }),
                onSuspend(
                    () =>
                        new Promise<void>((resolve) => {
                            resolveSuspend = resolve
                        }),
                ),
                onSuspend(() => {
                    order.push('after-resolve')
                }),
            ),
            { token: 'app:dispose-during-resolve' },
        )(host1)
        await session1.ready

        adapter.setConnected(host1, false)
        await adapter.clock.flushMicrotasks()
        app.dispose(session1)
        resolveSuspend()
        await Promise.resolve()
        await Promise.resolve()

        expect(order).toEqual([])

        const host2 = adapter.createHost()
        const session2 = app.mount(
            pipe(
                createContext({ count: 0 }),
                onSuspend(
                    () =>
                        new Promise<void>((_resolve, reject) => {
                            rejectSuspend = reject
                        }),
                ),
                onSuspend(() => {
                    order.push('after-reject')
                }),
            ),
            { token: 'app:dispose-during-reject' },
        )(host2)
        await session2.ready

        adapter.setConnected(host2, false)
        await adapter.clock.flushMicrotasks()
        app.dispose(session2)
        rejectSuspend(new Error('late reject'))
        await Promise.resolve()
        await Promise.resolve()

        expect(order).toEqual([])
    })

    it('[LC #8] onMount 途中會話被銷毀時跳過後續 onMount 鉤子', async () => {
        const order: string[] = []
        const { app, adapter } = createTestApplication()
        const session = app.mount(
            pipe(
                createContext({ count: 0 }),
                onMount((current) => {
                    order.push('first-mount')
                    app.dispose(current)
                }),
                onMount(() => {
                    order.push('second-mount')
                }),
            ),
        )(adapter.createHost())

        await expect(session.ready).rejects.toMatchObject({ code: 'DISPOSED_SESSION' })
        expect(order).toEqual(['first-mount'])
        expect(session.status).toBe('disposed')
    })

    it('[LC #9] cleanup、同步 onDispose 與 dispose cleanup 拋錯皆回報 HOOK_ERROR 且不中斷其餘清理', async () => {
        const order: string[] = []
        const { app, adapter } = createTestApplication()
        const session = app.mount(
            pipe(
                createContext({ count: 0 }),
                onMount(() => () => {
                    order.push('cleanup-1')
                }),
                onMount(() => () => {
                    throw new Error('cleanup boom')
                }),
                onDispose(() => {
                    order.push('dispose-1')
                }),
                onDispose(() => {
                    throw new Error('dispose boom')
                }),
                onDispose(() => () => {
                    throw new Error('dispose cleanup boom')
                }),
            ),
        )(adapter.createHost())
        await session.ready

        const messages: string[] = []
        session.errors$.subscribe((error) => messages.push(error.message))

        app.dispose(session)

        expect(order).toEqual(['cleanup-1', 'dispose-1'])
        expect(messages).toEqual([
            'Cleanup failed.',
            'Dispose cleanup failed.',
            'Dispose hook failed.',
        ])
    })

    it('[LC #8][LC #9] runHooks 與 settleHooks 直接呼叫涵蓋 fatal、non-fatal 與 cleanup 分支', async () => {
        const { app, adapter } = createTestApplication()
        const cleanupCalls: string[] = []
        const session = app.mount(createContext({ count: 0 }))(adapter.createHost())
        await session.ready
        const runtime = session as unknown as SessionRuntime<{ count: number }>

        const codes: string[] = []
        session.errors$.subscribe((error) => codes.push(error.code))

        // Non-mount runHooks: allowCleanup = false, fatal = false
        const suspendBlueprint = pipe(
            createContext({ count: 0 }),
            onMount(() => undefined),
            onSuspend((() => () => {
                cleanupCalls.push('spurious')
            }) as unknown as HookFn),
            onSuspend(async () => {
                await Promise.resolve()
            }),
            onSuspend(() => {
                throw new Error('non-fatal suspend error')
            }),
        )
        const runtimeWithSuspend = Object.create(runtime, {
            blueprint: { value: suspendBlueprint },
        }) as SessionRuntime<{ count: number }>
        await runHooks(runtimeWithSuspend, 'suspend')
        expect(codes).toContain('HOOK_ERROR')
        expect(runtime.cleanups).toHaveLength(0)

        // settleHooks with type === 'mount' registers cleanup
        const mountCleanupBlueprint = pipe(
            createContext({ count: 0 }),
            onMount(() => () => {
                cleanupCalls.push('from-settle')
            }),
        )
        const runtimeWithMount = Object.create(runtime, {
            blueprint: { value: mountCleanupBlueprint },
        }) as SessionRuntime<{ count: number }>
        settleHooks(runtimeWithMount, 'mount')
        expect(runtime.cleanups).toHaveLength(1)

        // runHooks('mount') when status === 'starting' covers allowCleanup = true, fatal = true, and early return
        const startingRuntime = Object.create(runtime, {
            status: { value: 'starting', writable: true },
            blueprint: {
                value: pipe(
                    createContext({ count: 0 }),
                    onDispose(() => undefined),
                    onMount(() => () => {
                        cleanupCalls.push('from-run')
                    }),
                    onMount(async () => {
                        await Promise.resolve()
                    }),
                    onMount(() => {
                        throw new Error('fatal mount error')
                    }),
                ),
            },
        }) as SessionRuntime<{ count: number }>
        await expect(runHooks(startingRuntime, 'mount')).rejects.toThrow('fatal mount error')
        expect(runtime.cleanups).toHaveLength(2)

        // runHooks('mount') returns immediately when status !== 'starting'
        await runHooks(runtimeWithMount, 'mount')
        expect(runtime.cleanups).toHaveLength(2)

        app.dispose(session)
        expect(cleanupCalls).toEqual(['from-run', 'from-settle'])
    })
})
