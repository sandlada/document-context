import { afterEach, describe, expect, it, vi } from 'vitest'
import { createContext, pipe } from '../../../src/domain/model/blueprint'
import { createApplication } from '../../../src/application/application'
import { onMount } from '../../../src/application/api/hooks'
import { createFakeClock } from '../../../src/application/testing/fakes'
import { createDomHostAdapter } from '../../../src/infrastructure/dom/host-adapter'
import { createDomObserver } from '../../../src/infrastructure/dom/observer'

const created: Element[] = []

function element(tag = 'div'): Element {
    const node = document.createElement(tag)
    document.body.appendChild(node)
    created.push(node)
    return node
}

async function flushRealMicrotasks(): Promise<void> {
    for (let index = 0; index < 8; index += 1) {
        await Promise.resolve()
    }
}

afterEach(() => {
    for (const node of created.splice(0)) {
        node.remove()
    }
})

describe('dom observer', () => {
    it('[LC #3] 斷線由排程埠上的重檢確認', async () => {
        const clock = createFakeClock()
        const observer = createDomObserver(document, clock)
        const node = element('div')

        const states: boolean[] = []
        observer.observe(node, (connected) => {
            states.push(connected)
        })

        node.remove()
        await flushRealMicrotasks()
        await clock.flushMicrotasks()

        expect(states).toEqual([false])
        observer.release()
    })

    it('[LC #3] 搬家不算斷線', async () => {
        const clock = createFakeClock()
        const observer = createDomObserver(document, clock)
        const node = element('div')
        const parent = element('section')

        const states: boolean[] = []
        observer.observe(node, (connected) => {
            states.push(connected)
        })

        node.remove()
        parent.appendChild(node)
        await flushRealMicrotasks()
        await clock.flushMicrotasks()

        expect(states).toEqual([])
        observer.release()
    })

    it('[PORT #7] 解除觀察後不再回報連線變化', async () => {
        const clock = createFakeClock()
        const observer = createDomObserver(document, clock)
        const node = element('div')

        const states: boolean[] = []
        const stop = observer.observe(node, (connected) => {
            states.push(connected)
        })
        stop()

        node.remove()
        await flushRealMicrotasks()
        await clock.flushMicrotasks()

        expect(states).toEqual([])
        observer.release()
    })

    it('[DOM] closed ShadowRoot 內的元素被移除時回報斷線（即使宿主仍在文件內）', async () => {
        const clock = createFakeClock()
        const observer = createDomObserver(document, clock)
        const shadowHost = element('div')
        const shadow = shadowHost.attachShadow({ mode: 'closed' })
        const inner = document.createElement('span')
        shadow.appendChild(inner)

        const states: boolean[] = []
        observer.observe(inner, (connected) => {
            states.push(connected)
        })

        inner.remove()
        await flushRealMicrotasks()
        await clock.flushMicrotasks()

        expect(states).toEqual([false])
        observer.release()
    })

    it('[DOM] open ShadowRoot 內的元素搬家不觸發斷線並通知結構變更', async () => {
        const clock = createFakeClock()
        const observer = createDomObserver(document, clock)
        const shadowHost = element('div')
        const shadow = shadowHost.attachShadow({ mode: 'open' })
        const boxA = document.createElement('div')
        const boxB = document.createElement('div')
        const inner = document.createElement('span')
        boxA.appendChild(inner)
        shadow.appendChild(boxA)
        shadow.appendChild(boxB)

        const states: boolean[] = []
        let moves = 0
        observer.observe(inner, (connected) => {
            states.push(connected)
        })
        observer.observeStructure(inner, () => {
            moves += 1
        })

        boxA.removeChild(inner)
        boxB.appendChild(inner)
        await flushRealMicrotasks()
        await clock.flushMicrotasks()

        expect(states).toEqual([])
        expect(moves).toBe(1)
        observer.release()
    })

    it('high-frequency mount/dispose cycles leave zero active MutationObservers and no lingering listeners', async () => {
        const activeObservers = new Set<MutationObserver>()
        const observeSpy = vi
            .spyOn(MutationObserver.prototype, 'observe')
            .mockImplementation(function (this: MutationObserver) {
                activeObservers.add(this)
            })
        const disconnectSpy = vi
            .spyOn(MutationObserver.prototype, 'disconnect')
            .mockImplementation(function (this: MutationObserver) {
                activeObservers.delete(this)
            })

        try {
            const adapter = createDomHostAdapter()
            const app = createApplication({ host: adapter })
            let mounts = 0
            let cleanups = 0
            const blueprint = pipe(
                createContext({ count: 0 }),
                onMount(() => {
                    mounts += 1
                    return () => {
                        cleanups += 1
                    }
                }),
            )

            for (let i = 0; i < 200; i += 1) {
                const host = element('div')
                const session = app.mount(blueprint)(host)
                await session.ready
                app.dispose(session)
                host.remove()
            }

            expect(mounts).toBe(200)
            expect(cleanups).toBe(200)
            expect(activeObservers.size).toBe(0)

            app.release()
            adapter.release()
            expect(activeObservers.size).toBe(0)
        } finally {
            observeSpy.mockRestore()
            disconnectSpy.mockRestore()
        }
    })

    it('prunes MutationObservers when nested ShadowRoot hosts are unobserved or moved while other hosts remain active', async () => {
        const observedRoots = new Map<MutationObserver, Node>()
        const OriginalMutationObserver = globalThis.MutationObserver
        const callbacks = new Map<MutationObserver, MutationCallback>()

        class TrackingMutationObserver extends OriginalMutationObserver {
            private readonly trackedCallback: MutationCallback

            constructor(callback: MutationCallback) {
                super(callback)
                this.trackedCallback = callback
            }

            override observe(target: Node, options?: MutationObserverInit): void {
                observedRoots.set(this, target)
                callbacks.set(this, this.trackedCallback)
                super.observe(target, options)
            }

            override disconnect(): void {
                observedRoots.delete(this)
                callbacks.delete(this)
                super.disconnect()
            }
        }

        vi.stubGlobal('MutationObserver', TrackingMutationObserver)
        try {
            const clock = createFakeClock()
            const observer = createDomObserver(document, clock)

            const anchor = element('div')
            const anchorStates: boolean[] = []
            const stopAnchor = observer.observe(anchor, (connected) => {
                anchorStates.push(connected)
            })

            const outerHost = element('div')
            const outerShadow = outerHost.attachShadow({ mode: 'open' })
            const innerHost = document.createElement('div')
            outerShadow.appendChild(innerHost)
            const innerShadow = innerHost.attachShadow({ mode: 'open' })
            const leaf = document.createElement('span')
            innerShadow.appendChild(leaf)

            const leafStates: boolean[] = []
            const stopLeaf = observer.observe(leaf, (connected) => {
                leafStates.push(connected)
            })

            const rootsBeforePrune = new Set(observedRoots.values())
            expect(rootsBeforePrune.has(document)).toBe(true)
            expect(rootsBeforePrune.has(outerShadow)).toBe(true)
            expect(rootsBeforePrune.has(innerShadow)).toBe(true)

            // Unobserving leaf while anchor is still active triggers pruneObservers()
            stopLeaf()

            const rootsAfterStop = new Set(observedRoots.values())
            expect(rootsAfterStop.has(document)).toBe(true)
            expect(rootsAfterStop.has(outerShadow)).toBe(false)
            expect(rootsAfterStop.has(innerShadow)).toBe(false)

            // Anchor must still be observed and receive disconnect notifications
            anchor.remove()
            await flushRealMicrotasks()
            await clock.flushMicrotasks()
            expect(anchorStates).toEqual([false])

            stopAnchor()
            expect(observedRoots.size).toBe(0)
            observer.release()
        } finally {
            vi.unstubAllGlobals()
        }
    })
})
