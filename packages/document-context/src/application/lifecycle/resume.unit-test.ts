import { filter, firstValueFrom } from 'rxjs'
import { describe, expect, it } from 'vitest'
import { createContext, pipe } from '../../domain/model/blueprint'
import { defineToken } from '../../domain/model/token'
import { onDispose, onMount, onResume, onSuspend } from '../api/hooks'
import { provide } from '../api/provide'
import { createApplication } from '../application'
import { createTestApplication } from '../testing/fakes'

interface CounterState {
    count: number
}

describe('resume', () => {
    it('[API #17][ERR #4] 恢復中的已連線宿主仍持有 keyed token', async () => {
        const { app, adapter } = createTestApplication()
        const resume = Promise.withResolvers<void>()
        const blueprint = pipe(createContext({ count: 1 }), onResume(() => resume.promise))
        const options = { token: 'app:resume-conflict', onConflict: 'replace' } as const
        const first = adapter.createHost()
        const session = app.mount(blueprint, options)(first)
        await session.ready

        adapter.setConnected(first, false)
        await adapter.clock.flushMicrotasks()
        const second = adapter.createHost()
        expect(app.mount(blueprint, options)(second)).toBe(session)
        expect(session.status).toBe('suspended')

        expect(() => app.mount(blueprint, options)(adapter.createHost())).toThrow(
            expect.objectContaining({ code: 'KEYED_CONFLICT' }),
        )

        resume.resolve()
        await adapter.clock.flushMicrotasks()
        expect(app.sessionAt(second)).toBe(session)
    })

    it('[LC #5][LC #6] 在 suspended 通知中立即恢復會取消此次 TTL', async () => {
        const { app, adapter } = createTestApplication()
        const blueprint = createContext({ count: 1 })
        const options = { token: 'app:resume-in-event', suspensionTtlMs: 10 }
        const first = adapter.createHost()
        const second = adapter.createHost()
        const session = app.mount(blueprint, options)(first)
        await session.ready

        const resumed = Promise.withResolvers<typeof session>()
        session.lifecycle$.subscribe((event) => {
            if (event.type === 'suspended') {
                resumed.resolve(app.mount(blueprint, options)(second))
            }
        })
        adapter.setConnected(first, false)
        await adapter.clock.flushMicrotasks()

        await expect(resumed.promise).resolves.toBe(session)
        adapter.clock.advance(10)
        expect(session.status).toBe('active')
        expect(app.sessionAt(second)).toBe(session)
    })

    it('[LC #5][LC #8] 在 onSuspend 中重新掛載會等鉤子落定再恢復', async () => {
        const { app, adapter } = createTestApplication()
        const gate = Promise.withResolvers<void>()
        const order: string[] = []
        const first = adapter.createHost()
        const second = adapter.createHost()
        const options = { token: 'app:remount-in-hook' }
        const remounted = Promise.withResolvers<unknown>()
        const blueprint = pipe(
            createContext({ count: 1 }),
            onSuspend(() => {
                remounted.resolve(app.mount(blueprint, options)(second))
                return gate.promise.then(() => {
                    order.push('suspend')
                })
            }),
            onResume(() => {
                order.push('resume')
            }),
        )
        const session = app.mount(blueprint, options)(first)
        await session.ready

        adapter.setConnected(first, false)
        await adapter.clock.flushMicrotasks()

        await expect(remounted.promise).resolves.toBe(session)
        expect(order).toEqual([])
        const resumed = firstValueFrom(session.lifecycle$.pipe(filter((event) => event.type === 'resumed')))
        gate.resolve()
        await resumed
        expect(order).toEqual(['suspend', 'resume'])
        expect(app.sessionAt(second)).toBe(session)
    })

    it('[LC #5] TTL 內同 token 回到新宿主可恢復且狀態保留', async () => {
        const { app, adapter } = createTestApplication()
        const blueprint = pipe(
            createContext({ count: 0 }),
            onResume(() => undefined),
        )
        const first = adapter.createHost()
        const session = app.mount(blueprint, { token: 'app:resume' })(first)
        await session.ready
        app.update((state: CounterState) => ({ count: state.count + 4 }))(session)

        adapter.setConnected(first, false)
        await adapter.clock.flushMicrotasks()
        expect(session.status).toBe('suspended')

        const second = adapter.createHost()
        const resumed = app.mount(blueprint, { token: 'app:resume' })(second)

        expect(resumed).toBe(session)
        expect(resumed.status).toBe('active')
        expect(app.read((state: CounterState) => state.count)(resumed)).toBe(4)
    })

    it('[LC #5] 恢復時執行 onResume', async () => {
        const resumed: string[] = []
        const { app, adapter } = createTestApplication()
        const blueprint = pipe(
            createContext({ count: 0 }),
            onResume(() => {
                resumed.push('resume')
            }),
        )
        const first = adapter.createHost()
        const session = app.mount(blueprint, { token: 'app:resume-hook' })(first)
        await session.ready

        adapter.setConnected(first, false)
        await adapter.clock.flushMicrotasks()
        app.mount(blueprint, { token: 'app:resume-hook' })(adapter.createHost())

        expect(resumed).toEqual(['resume'])
    })

    it('[SCOPE #11] 恢復時把 keyed 身分搬到新宿主', async () => {
        const { app, adapter } = createTestApplication()
        const first = adapter.createHost()
        const session = app.mount(createContext({ count: 0 }), { token: 'app:moved' })(first)
        await session.ready
        expect(adapter.tokens.read(first)).toBe('app:moved')

        adapter.setConnected(first, false)
        await adapter.clock.flushMicrotasks()

        const second = adapter.createHost()
        app.mount(createContext({ count: 0 }), { token: 'app:moved' })(second)

        expect(session.status).toBe('active')
        expect(adapter.tokens.read(second)).toBe('app:moved')
        expect(adapter.tokens.read(first)).toBeNull()
    })

    it('[LC #8] 恢復時不重複執行已跑過的 onMount', async () => {
        const order: string[] = []
        const { app, adapter } = createTestApplication()
        const blueprint = pipe(
            createContext({ count: 0 }),
            onMount(() => {
                order.push('mount')
            }),
            onResume(() => {
                order.push('resume')
            }),
        )
        const first = adapter.createHost()
        const session = app.mount(blueprint, { token: 'app:mount-once' })(first)
        await session.ready
        expect(order).toEqual(['mount'])

        adapter.setConnected(first, false)
        await adapter.clock.flushMicrotasks()
        const second = adapter.createHost()
        app.mount(blueprint, { token: 'app:mount-once' })(second)
        expect(order).toEqual(['mount', 'resume'])
    })

    it('[LC #2] 初始化期 suspended 首次恢復補跑 onMount', async () => {
        const order: string[] = []
        const { app, adapter } = createTestApplication()
        const blueprint = pipe(
            createContext({ count: 0 }),
            onMount(() => {
                order.push('mount')
            }),
            onResume(() => {
                order.push('resume')
            }),
        )
        const first = adapter.createHost()
        const session = app.mount(blueprint, { token: 'app:deferred-mount' })(first)
        adapter.setConnected(first, false)
        await adapter.clock.flushMicrotasks()
        await session.ready
        expect(session.status).toBe('suspended')
        expect(order).toEqual([])

        const second = adapter.createHost()
        app.mount(blueprint, { token: 'app:deferred-mount' })(second)
        expect(order).toEqual(['mount', 'resume'])
        expect(session.status).toBe('active')
    })

    it('[LC #2] 補跑的 onMount Promise 落定後才 onResume', async () => {
        const order: string[] = []
        let resolveMount: () => void = () => undefined
        const { app, adapter } = createTestApplication()
        const blueprint = pipe(
            createContext({ count: 0 }),
            onMount(
                () =>
                    new Promise<void>((resolve) => {
                        resolveMount = () => {
                            order.push('mount')
                            resolve()
                        }
                    }),
            ),
            onResume(() => {
                order.push('resume')
            }),
        )
        const first = adapter.createHost()
        const session = app.mount(blueprint, { token: 'app:async-mount' })(first)
        adapter.setConnected(first, false)
        await adapter.clock.flushMicrotasks()
        await session.ready
        expect(session.status).toBe('suspended')

        app.mount(blueprint, { token: 'app:async-mount' })(adapter.createHost())
        expect(order).toEqual([])
        expect(session.status).toBe('suspended')

        resolveMount()
        await Promise.resolve()
        await Promise.resolve()

        expect(order).toEqual(['mount', 'resume'])
        expect(session.status).toBe('active')
    })

    it('[LC #9] 補跑的 onMount Promise 拒絕時不進入 active', async () => {
        const { app, adapter } = createTestApplication()
        const blueprint = pipe(
            createContext({ count: 0 }),
            onMount(() => Promise.reject(new Error('mount failed'))),
        )
        const first = adapter.createHost()
        const session = app.mount(blueprint, { token: 'app:async-mount-fail' })(first)
        adapter.setConnected(first, false)
        await adapter.clock.flushMicrotasks()
        await session.ready

        app.mount(blueprint, { token: 'app:async-mount-fail' })(adapter.createHost())
        await Promise.resolve()
        await Promise.resolve()

        expect(session.status).toBe('disposed')
    })

    it('[LC #2] 補跑 onMount 期間宿主又斷線則不進入 active', async () => {
        const order: string[] = []
        let resolveMount: () => void = () => undefined
        const { app, adapter } = createTestApplication()
        const blueprint = pipe(
            createContext({ count: 0 }),
            onMount(
                () =>
                    new Promise<void>((resolve) => {
                        resolveMount = resolve
                    }),
            ),
            onResume(() => {
                order.push('resume')
            }),
        )
        const first = adapter.createHost()
        const session = app.mount(blueprint, { token: 'app:async-disconnect' })(first)
        adapter.setConnected(first, false)
        await adapter.clock.flushMicrotasks()
        await session.ready

        const second = adapter.createHost()
        app.mount(blueprint, { token: 'app:async-disconnect' })(second)
        adapter.setConnected(second, false)
        await adapter.clock.flushMicrotasks()
        resolveMount()
        await Promise.resolve()
        await Promise.resolve()

        expect(order).toEqual([])
        expect(session.status).toBe('suspended')

        const third = adapter.createHost()
        const resumed = app.mount(blueprint, { token: 'app:async-disconnect' })(third)
        expect(resumed).toBe(session)
        resolveMount()
        await Promise.resolve()
        await Promise.resolve()
        expect(session.status).toBe('active')
    })

    it('[LC #8] 恢復時 onMount 清理函式只登記一次', async () => {
        let cleanupRuns = 0
        const { app, adapter } = createTestApplication()
        const blueprint = pipe(
            createContext({ count: 0 }),
            onMount(() => {
                return () => {
                    cleanupRuns += 1
                }
            }),
            onResume(() => undefined),
        )
        const first = adapter.createHost()
        const session = app.mount(blueprint, { token: 'app:cleanup-once' })(first)
        await session.ready

        adapter.setConnected(first, false)
        await adapter.clock.flushMicrotasks()
        app.mount(blueprint, { token: 'app:cleanup-once' })(adapter.createHost())

        app.dispose(session)
        expect(cleanupRuns).toBe(1)
    })

    it('[LC #6] TTL 到期以 reason ttl 銷毀', async () => {
        const { app, adapter } = createTestApplication()
        const host = adapter.createHost()
        const session = app.mount(createContext({ count: 0 }), { token: 'app:ttl' })(host)
        await session.ready

        const reasons: string[] = []
        session.lifecycle$.subscribe((event) => {
            if (event.type === 'disposed') {
                reasons.push(event.reason)
            }
        })

        adapter.setConnected(host, false)
        await adapter.clock.flushMicrotasks()
        expect(session.status).toBe('suspended')

        adapter.clock.advance(4999)
        expect(session.status).toBe('suspended')

        adapter.clock.advance(1)
        expect(session.status).toBe('disposed')
        expect(reasons).toEqual(['ttl'])
    })

    it('[LC #6] suspensionTtlMs 為 0 時確認斷線直接銷毀且不暫停', async () => {
        const { app, adapter } = createTestApplication()
        const host = adapter.createHost()
        const hooks: string[] = []
        const session = app.mount(
            pipe(
                createContext({ count: 0 }),
                onSuspend(() => {
                    hooks.push('suspend')
                }),
            ),
            { token: 'app:zero-ttl', suspensionTtlMs: 0 },
        )(host)
        await session.ready

        const events: string[] = []
        session.lifecycle$.subscribe((event) => {
            events.push(event.type === 'disposed' ? `disposed:${event.reason}` : event.type)
        })

        adapter.setConnected(host, false)
        await adapter.clock.flushMicrotasks()

        expect(session.status).toBe('disposed')
        expect(hooks).toEqual([])
        expect(events).toEqual(['active', 'disposed:disconnect'])
    })

    it('[LC #6] pinned 不受 TTL 影響', async () => {
        const { app, adapter } = createTestApplication()
        const host = adapter.createHost()
        const session = app.mount(createContext({ count: 0 }), {
            token: 'app:pinned',
            retention: 'pinned',
        })(host)
        await session.ready

        adapter.setConnected(host, false)
        await adapter.clock.flushMicrotasks()

        adapter.clock.advance(100000)

        expect(session.status).toBe('suspended')
    })

    it('[LC #7] 暫停上限淘汰最舊的一份', async () => {
        const { app, adapter } = createTestApplication({ limits: { maxSuspendedSessions: 1 } })
        const first = adapter.createHost()
        const second = adapter.createHost()

        const oldest = app.mount(createContext({ count: 0 }), { token: 'app:old' })(first)
        const newer = app.mount(createContext({ count: 0 }), { token: 'app:new' })(second)
        await oldest.ready
        await newer.ready

        const reasons: string[] = []
        oldest.lifecycle$.subscribe((event) => {
            if (event.type === 'disposed') {
                reasons.push(event.reason)
            }
        })

        adapter.setConnected(first, false)
        await adapter.clock.flushMicrotasks()
        adapter.setConnected(second, false)
        await adapter.clock.flushMicrotasks()

        expect(oldest.status).toBe('disposed')
        expect(reasons).toEqual(['cap'])
        expect(newer.status).toBe('suspended')
    })

    it('[LC #7] pinned 會話不佔用暫停名額', async () => {
        const { app, adapter } = createTestApplication({ limits: { maxSuspendedSessions: 1 } })
        const pinnedHost = adapter.createHost()
        const timedHost = adapter.createHost()
        const blueprint = createContext({ count: 0 })
        const pinned = app.mount(blueprint, { token: 'app:pinned-cap', retention: 'pinned' })(pinnedHost)
        const timed = app.mount(blueprint, { token: 'app:timed-cap' })(timedHost)
        await Promise.all([pinned.ready, timed.ready])

        adapter.setConnected(pinnedHost, false)
        await adapter.clock.flushMicrotasks()
        adapter.setConnected(timedHost, false)
        await adapter.clock.flushMicrotasks()

        expect(pinned.status).toBe('suspended')
        expect(timed.status).toBe('suspended')
    })

    it('[LC #7] 暫停上限不跨 Application 合併計數', async () => {
        const { app, adapter, clock } = createTestApplication({
            limits: { maxSuspendedSessions: 1 },
        })
        const other = createApplication({
            host: adapter,
            limits: { maxSuspendedSessions: 1 },
        })

        const first = adapter.createHost()
        const second = adapter.createHost()

        const own = app.mount(createContext({ count: 0 }), { token: 'app:mine' })(first)
        const theirs = other.mount(createContext({ count: 0 }), { token: 'app:theirs' })(second)
        await own.ready
        await theirs.ready

        adapter.setConnected(first, false)
        await clock.flushMicrotasks()
        adapter.setConnected(second, false)
        await clock.flushMicrotasks()

        expect(own.status).toBe('suspended')
        expect(theirs.status).toBe('suspended')
    })

    it('[LC #8] 恢復時補跑的 onMount 依 FIFO 等待 Promise', async () => {
        const { app, adapter } = createTestApplication()
        const order: string[] = []
        const blueprint = pipe(
            createContext({ count: 0 }),
            onMount(() => {
                order.push('first-start')
                return Promise.resolve().then(() => {
                    order.push('first-end')
                })
            }),
            onMount(() => {
                order.push('second-start')
                return Promise.resolve().then(() => {
                    order.push('second-end')
                })
            }),
            onResume(() => {
                order.push('resume')
            }),
        )
        const first = adapter.createHost()
        const session = app.mount(blueprint, { token: 'app:mount-fifo' })(first)
        adapter.setConnected(first, false)
        await adapter.clock.flushMicrotasks()
        await session.ready

        expect(session.status).toBe('suspended')
        expect(order).toEqual([])

        const second = adapter.createHost()
        const resumed = app.mount(blueprint, { token: 'app:mount-fifo' })(second)
        for (let step = 0; step < 6; step += 1) {
            await Promise.resolve()
        }

        expect(resumed).toBe(session)
        expect(order).toEqual([
            'first-start',
            'first-end',
            'second-start',
            'second-end',
            'resume',
        ])
        expect(session.status).toBe('active')
    })

    it('[LC #8] onSuspend 的 Promise 落定後才跑下一個鉤子並進入 suspended', async () => {
        const { app, adapter } = createTestApplication()
        const order: string[] = []
        let release: () => void = () => undefined
        const gate = new Promise<void>((resolve) => {
            release = resolve
        })
        const host = adapter.createHost()
        const session = app.mount(
            pipe(
                createContext({ count: 0 }),
                onSuspend(() => {
                    order.push('first')
                    return gate.then(() => {
                        order.push('first-done')
                    })
                }),
                onSuspend(() => {
                    order.push('second')
                }),
            ),
            { token: 'app:suspend-promise' },
        )(host)
        await session.ready

        adapter.setConnected(host, false)
        await adapter.clock.flushMicrotasks()

        expect(order).toEqual(['first'])
        expect(session.status).toBe('active')

        release()
        for (let step = 0; step < 6; step += 1) {
            await Promise.resolve()
        }

        expect(order).toEqual(['first', 'first-done', 'second'])
        expect(session.status).toBe('suspended')
    })

    it('[LC #2] onSuspend 尚未落定時 active 會話仍回答 inject', async () => {
        const theme = defineToken<string>('public')('app:suspend-visible')
        const { app, adapter } = createTestApplication()
        let release: () => void = () => undefined
        const gate = new Promise<void>((resolve) => {
            release = resolve
        })
        const parent = adapter.createHost()
        const child = adapter.createHost()
        child.setParent(parent)
        const session = app.mount(
            pipe(
                createContext({}),
                provide(theme, () => 'dark'),
                onSuspend(() => gate),
            ),
            { token: 'app:suspend-visible' },
        )(parent)
        await session.ready

        adapter.setConnected(parent, false)
        await adapter.clock.flushMicrotasks()
        expect(session.status).toBe('active')

        await expect(app.inject(theme)(child)).resolves.toBe('dark')

        release()
        for (let step = 0; step < 6; step += 1) {
            await Promise.resolve()
        }
        expect(session.status).toBe('suspended')
        await expect(app.inject(theme)(session)).resolves.toBe('dark')

        let settled = false
        void app.inject(theme)(child).then(
            () => {
                settled = true
            },
            () => {
                settled = true
            },
        )
        await adapter.clock.flushMicrotasks()
        expect(settled).toBe(false)
    })

    it('[LC #8] onResume 的 Promise 落定後才進入 active', async () => {
        const { app, adapter } = createTestApplication()
        const order: string[] = []
        let release: () => void = () => undefined
        const gate = new Promise<void>((resolve) => {
            release = resolve
        })
        const blueprint = pipe(
            createContext({ count: 0 }),
            onResume(() => {
                order.push('resume')
                return gate.then(() => {
                    order.push('resume-done')
                })
            }),
        )
        const first = adapter.createHost()
        const session = app.mount(blueprint, { token: 'app:resume-promise' })(first)
        await session.ready
        adapter.setConnected(first, false)
        await adapter.clock.flushMicrotasks()
        expect(session.status).toBe('suspended')

        const second = adapter.createHost()
        const resumed = app.mount(blueprint, { token: 'app:resume-promise' })(second)

        expect(resumed).toBe(session)
        expect(order).toEqual(['resume'])
        expect(session.status).toBe('suspended')

        release()
        for (let step = 0; step < 6; step += 1) {
            await Promise.resolve()
        }

        expect(order).toEqual(['resume', 'resume-done'])
        expect(session.status).toBe('active')
    })

    it('[LC #9] onSuspend 的 Promise 拒絕後仍進入 suspended', async () => {
        const { app, adapter } = createTestApplication()
        const host = adapter.createHost()
        const session = app.mount(
            pipe(
                createContext({ count: 0 }),
                onSuspend(() => Promise.reject(new Error('suspend failed'))),
                onSuspend(() => undefined),
            ),
            { token: 'app:suspend-reject' },
        )(host)
        await session.ready

        const codes: string[] = []
        session.errors$.subscribe((error) => codes.push(error.code))
        adapter.setConnected(host, false)
        await adapter.clock.flushMicrotasks()
        for (let step = 0; step < 6; step += 1) {
            await Promise.resolve()
        }

        expect(codes).toContain('HOOK_ERROR')
        expect(session.status).toBe('suspended')
    })

    it('[LC #5] onSuspend 的 Promise 尚未落定時，同 token 掛到新宿主會恢復', async () => {
        const { app, adapter } = createTestApplication()
        const order: string[] = []
        let release: () => void = () => undefined
        const gate = new Promise<void>((resolve) => {
            release = resolve
        })
        const blueprint = pipe(
            createContext({ count: 1 }),
            onSuspend(() => {
                order.push('suspend')
                return gate.then(() => {
                    order.push('suspend-done')
                })
            }),
            onResume(() => {
                order.push('resume')
            }),
        )
        const first = adapter.createHost()
        const session = app.mount(blueprint, { token: 'app:overlap' })(first)
        await session.ready
        app.update({ count: 2 })(session)

        adapter.setConnected(first, false)
        await adapter.clock.flushMicrotasks()
        expect(session.status).toBe('active')
        expect(order).toEqual(['suspend'])

        const second = adapter.createHost()
        const resumed = app.mount(blueprint, { token: 'app:overlap' })(second)

        expect(resumed).toBe(session)
        expect(order).toEqual(['suspend'])
        expect(app.read((state: CounterState) => state.count)(session)).toBe(2)

        release()
        for (let step = 0; step < 8; step += 1) {
            await Promise.resolve()
        }

        expect(order).toEqual(['suspend', 'suspend-done', 'resume'])
        expect(session.status).toBe('active')
        expect(app.read((state: CounterState) => state.count)(session)).toBe(2)
    })

    it('[LC #5] 恢復尚未完成時新宿主斷線，會話進入 suspended 並可再次恢復', async () => {
        const { app, adapter } = createTestApplication()
        let release: () => void = () => undefined
        const gate = new Promise<void>((resolve) => {
            release = resolve
        })
        let suspends = 0
        const blueprint = pipe(
            createContext({ count: 1 }),
            onSuspend(() => {
                suspends += 1
                return gate
            }),
        )
        const first = adapter.createHost()
        const session = app.mount(blueprint, { token: 'app:resume-disconnect' })(first)
        await session.ready
        app.update({ count: 4 })(session)

        adapter.setConnected(first, false)
        await adapter.clock.flushMicrotasks()

        const second = adapter.createHost()
        const resumed = app.mount(blueprint, { token: 'app:resume-disconnect' })(second)
        expect(resumed).toBe(session)

        adapter.setConnected(second, false)
        release()
        for (let step = 0; step < 8; step += 1) {
            await Promise.resolve()
        }
        await adapter.clock.flushMicrotasks()

        expect(session.status).toBe('suspended')
        expect(suspends).toBe(1)
        expect(app.read((state: CounterState) => state.count)(session)).toBe(4)

        const third = adapter.createHost()
        const again = app.mount(blueprint, { token: 'app:resume-disconnect' })(third)
        expect(again).toBe(session)
        await adapter.clock.flushMicrotasks()
        for (let step = 0; step < 4; step += 1) {
            await Promise.resolve()
        }
        expect(session.status).toBe('active')
        expect(suspends).toBe(1)
    })

    it('[LC #8] 補跑 onMount 時會話已 disposed 則不再跑後續鉤子', async () => {
        const { app, adapter } = createTestApplication()
        const order: string[] = []
        const blueprint = pipe(
            createContext({ count: 0 }),
            onMount((current) => {
                order.push('first')
                app.dispose(current)
            }),
            onMount(() => {
                order.push('second')
            }),
            onDispose(() => {
                order.push('dispose')
            }),
        )
        const host = adapter.createHost()
        const session = app.mount(blueprint, { token: 'app:mount-dispose' })(host)
        adapter.setConnected(host, false)
        await adapter.clock.flushMicrotasks()
        await session.ready
        expect(session.status).toBe('suspended')
        expect(order).toEqual([])

        const next = adapter.createHost()
        app.mount(blueprint, { token: 'app:mount-dispose' })(next)

        expect(order).toEqual(['first', 'dispose'])
        expect(session.status).toBe('disposed')
    })

    it('[LC #4] 斷線尚未確認時，同 token 掛到新宿主會恢復', async () => {
        const { app, adapter } = createTestApplication()
        const blueprint = pipe(createContext({ count: 1 }))
        const first = adapter.createHost()
        const session = app.mount(blueprint, { token: 'app:unconfirmed' })(first)
        await session.ready
        app.update({ count: 3 })(session)

        adapter.setConnected(first, false)
        const second = adapter.createHost()
        const resumed = app.mount(blueprint, { token: 'app:unconfirmed' })(second)

        expect(resumed).toBe(session)
        await adapter.clock.flushMicrotasks()
        expect(session.status).toBe('active')
        expect(app.read((state: CounterState) => state.count)(session)).toBe(3)
    })

    it('[SCOPE #12] 斷線尚未確認就挪到新宿主時，該宿主上的 pending 注入會完成', async () => {
        const { app, adapter } = createTestApplication()
        const theme = defineToken<string>('public')('app:move-theme')
        const blueprint = pipe(
            createContext({ count: 0 }),
            provide(theme, () => 'dark'),
        )
        const first = adapter.createHost()
        const session = app.mount(blueprint, { token: 'app:move-provider' })(first)
        await session.ready

        const second = adapter.createHost()
        let value: string | undefined
        const pending = app.inject(theme)(second).then((resolved) => {
            value = resolved
            return resolved
        })
        await adapter.clock.flushMicrotasks()
        expect(value).toBeUndefined()

        adapter.setConnected(first, false)
        const moved = app.mount(blueprint, { token: 'app:move-provider' })(second)
        expect(moved).toBe(session)
        await adapter.clock.flushMicrotasks()

        await expect(pending).resolves.toBe('dark')
    })

    it('[LC #2] 初始化期間斷線已記下後又挪到新宿主，仍會進入 active', async () => {
        const { app, adapter } = createTestApplication()
        let release: () => void = () => undefined
        const gate = new Promise<void>((resolve) => {
            release = resolve
        })
        const blueprint = pipe(
            createContext({ count: 1 }),
            onMount(() => gate),
        )
        const first = adapter.createHost()
        const session = app.mount(blueprint, { token: 'app:clear-flag' })(first)
        await adapter.clock.flushMicrotasks()
        expect(session.status).toBe('starting')

        adapter.setConnected(first, false)
        await adapter.clock.flushMicrotasks()
        expect(session.status).toBe('suspended')
        await session.ready

        const second = adapter.createHost()
        const moved = app.mount(blueprint, { token: 'app:clear-flag' })(second)
        expect(moved).toBe(session)
        expect(session.status).toBe('suspended')

        release()
        for (let step = 0; step < 6; step += 1) {
            await Promise.resolve()
        }
        expect(session.status).toBe('active')
        expect(app.read((state: CounterState) => state.count)(session)).toBe(1)
    })

    it('[LC #2] 初始化期非同步 onMount 尚未完成時掛起並恢復，須等待全部 onMount 完成後才 onResume 與進入 active', async () => {
        const { app, adapter } = createTestApplication()
        const order: string[] = []
        let releaseFirstMount: () => void = () => undefined
        const mountGate = new Promise<void>((resolve) => {
            releaseFirstMount = resolve
        })
        let firstMountCalls = 0
        const blueprint = pipe(
            createContext({ count: 1 }),
            onMount(() => {
                firstMountCalls += 1
                order.push('mount-1-start')
                return mountGate.then(() => {
                    order.push('mount-1-end')
                })
            }),
            onMount(() => {
                order.push('mount-2')
            }),
            onResume(() => {
                order.push('resume')
            }),
        )

        const first = adapter.createHost()
        const session = app.mount(blueprint, { token: 'app:partial-mount' })(first)
        await Promise.resolve()
        await Promise.resolve()
        expect(order).toEqual(['mount-1-start'])

        adapter.setConnected(first, false)
        await adapter.clock.flushMicrotasks()
        expect(session.status).toBe('suspended')
        await session.ready

        const second = adapter.createHost()
        const resumed = app.mount(blueprint, { token: 'app:partial-mount' })(second)
        expect(resumed).toBe(session)
        await Promise.resolve()
        await Promise.resolve()

        expect(firstMountCalls).toBe(1)
        expect(session.status).toBe('suspended')
        expect(order).toEqual(['mount-1-start'])

        releaseFirstMount()
        for (let step = 0; step < 8; step += 1) {
            await Promise.resolve()
        }

        expect(order).toEqual(['mount-1-start', 'mount-1-end', 'mount-2', 'resume'])
        expect(session.status).toBe('active')
    })

    it('[LC #9] 初始化期掛起後恢復補跑 onMount 失敗時，錯誤會送往 errors$ 而非靜默遺失', async () => {
        const { app, adapter } = createTestApplication()
        const blueprint = pipe(
            createContext({ count: 0 }),
            onMount(() => Promise.reject(new Error('deferred mount boom'))),
        )
        const first = adapter.createHost()
        const session = app.mount(blueprint, { token: 'app:deferred-mount-err' })(first)
        const recorded: string[] = []
        session.errors$.subscribe((err) => {
            recorded.push(err.code)
        })

        adapter.setConnected(first, false)
        await adapter.clock.flushMicrotasks()
        await session.ready

        app.mount(blueprint, { token: 'app:deferred-mount-err' })(adapter.createHost())
        for (let step = 0; step < 6; step += 1) {
            await Promise.resolve()
        }

        expect(session.status).toBe('disposed')
        expect(recorded).toEqual(['HOOK_ERROR'])
    })

    it('[LC #5] 非同步 onResume 期間新宿主斷線，不重跑 onSuspend 且可再次恢復', async () => {
        const { app, adapter } = createTestApplication()
        let releaseSuspend: () => void = () => undefined
        const suspendGate = new Promise<void>((resolve) => {
            releaseSuspend = resolve
        })
        let releaseResume: () => void = () => undefined
        const resumeGate = new Promise<void>((resolve) => {
            releaseResume = resolve
        })
        let suspends = 0
        let resumes = 0
        const blueprint = pipe(
            createContext({ count: 1 }),
            onSuspend(() => {
                suspends += 1
                return suspendGate
            }),
            onResume(() => {
                resumes += 1
                return resumeGate
            }),
        )

        const first = adapter.createHost()
        const session = app.mount(blueprint, { token: 'app:resume-async-disconnect' })(first)
        await session.ready

        adapter.setConnected(first, false)
        await adapter.clock.flushMicrotasks()
        expect(suspends).toBe(1)

        const second = adapter.createHost()
        app.mount(blueprint, { token: 'app:resume-async-disconnect' })(second)
        releaseSuspend()
        for (let step = 0; step < 6; step += 1) {
            await Promise.resolve()
        }
        expect(resumes).toBe(1)

        // onResume 仍在進行中時新宿主斷線：不應二次呼叫 onSuspend，也不應進入 active
        adapter.setConnected(second, false)
        await adapter.clock.flushMicrotasks()
        expect(suspends).toBe(1)

        releaseResume()
        for (let step = 0; step < 6; step += 1) {
            await Promise.resolve()
        }
        expect(session.status).toBe('suspended')
        expect(suspends).toBe(1)

        const third = adapter.createHost()
        app.mount(blueprint, { token: 'app:resume-async-disconnect' })(third)
        for (let step = 0; step < 6; step += 1) {
            await Promise.resolve()
        }
        expect(session.status).toBe('active')
        expect(suspends).toBe(1)
    })
})
