import { afterEach, describe, expect, it } from 'vitest'
import { createFakeClock } from '../../../src/application/testing/fakes'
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
})
