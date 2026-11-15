/**
 * The centralized DOM observer.
 *
 * One `MutationObserver` per document watches every host that needs connectivity facts. The
 * re-check runs on the scheduler, so a node that is moved inside the document is never mistaken
 * for a disconnect.
 */

import type { SchedulerPort } from '../../domain/ports/scheduler'
import { isShadowRoot } from './session-stream'

export interface DomObserver {
    /**
     * Watch an element.
     *
     * @param element - The element to watch.
     * @param listener - Called when the connectivity of the element changes.
     * @returns A function that stops watching.
     */
    observe(element: Element, listener: (connected: boolean, owner?: unknown) => void): () => void
    /**
     * Watch parent changes that are not disconnects.
     *
     * @param element - The element to watch.
     * @param listener - Called when the element moves inside a document.
     * @returns A function that stops watching.
     */
    observeStructure(element: Element, listener: () => void): () => void
    /** Stop observing and release the underlying `MutationObserver`. */
    release(): void
}

interface Watched {
    connected: boolean
    ownerDocument: Document
    parent: ParentNode | null
    roots: Set<Node>
    readonly listeners: Set<(connected: boolean, owner?: unknown) => void>
    readonly structureListeners: Set<() => void>
}

function collectRoots(element: Element): Node[] {
    const roots: Node[] = []
    const seen = new Set<Node>()
    let current: Node | null = element
    while (current !== null) {
        const root = current.getRootNode()
        if (isShadowRoot(root)) {
            if (!seen.has(root)) {
                seen.add(root)
                roots.push(root)
            }
            current = root.host
            continue
        }
        if (root.nodeType === 9 && !seen.has(root)) {
            seen.add(root)
            roots.push(root)
        }
        break
    }
    const ownerDoc = element.ownerDocument
    if (ownerDoc && !seen.has(ownerDoc)) {
        roots.push(ownerDoc)
    }
    return roots
}

/**
 * Create a centralized observer.
 *
 * @param document - The document to observe.
 * @param scheduler - The scheduler used for the re-check.
 * @returns The observer.
 */
export function createDomObserver(document: Document, scheduler: SchedulerPort): DomObserver {
    const watched = new Map<Element, Watched>()
    const observers = new Map<Node, MutationObserver>()
    let scheduled = false

    const ensureObserverFor = (root: Node): void => {
        if (!root || observers.has(root)) {
            return
        }
        const observer = new MutationObserver(() => {
            if (scheduled) {
                return
            }
            scheduled = true
            scheduler.microtask(recheck)
        })
        try {
            observer.observe(root, { childList: true, subtree: true })
            observers.set(root, observer)
        } catch {
            // Some exotic documents might fail
        }
    }

    const ensureRootsFor = (roots: Iterable<Node>): void => {
        for (const root of roots) {
            ensureObserverFor(root)
        }
    }

    const pruneObservers = (): void => {
        const activeRoots = new Set<Node>([document])
        for (const entry of watched.values()) {
            activeRoots.add(entry.ownerDocument)
            for (const root of entry.roots) {
                activeRoots.add(root)
            }
        }
        for (const [root, obs] of [...observers.entries()]) {
            if (!activeRoots.has(root)) {
                obs.disconnect()
                observers.delete(root)
            }
        }
    }

    const recheck = (): void => {
        scheduled = false
        for (const [element, entry] of [...watched.entries()]) {
            const connected = element.isConnected
            const currentDoc = element.ownerDocument
            const docChanged = currentDoc !== entry.ownerDocument
            const parent = element.parentNode
            const parentChanged = parent !== entry.parent
            entry.parent = parent
            if (docChanged) {
                entry.ownerDocument = currentDoc
            }
            if (connected || element.getRootNode() !== element) {
                entry.roots = new Set(collectRoots(element))
                ensureRootsFor(entry.roots)
            } else {
                ensureObserverFor(currentDoc)
            }
            if (connected !== entry.connected || docChanged) {
                entry.connected = connected
                for (const listener of [...entry.listeners]) {
                    listener(connected, docChanged ? currentDoc : undefined)
                }
            }
            if (parentChanged) {
                for (const listener of [...entry.structureListeners]) {
                    listener()
                }
            }
        }
        pruneObservers()
    }

    const releaseEntry = (element: Element): void => {
        const current = watched.get(element)
        if (current === undefined) {
            return
        }
        if (current.listeners.size === 0 && current.structureListeners.size === 0) {
            watched.delete(element)
        }
        if (watched.size === 0) {
            for (const obs of observers.values()) {
                obs.disconnect()
            }
            observers.clear()
        } else {
            pruneObservers()
        }
    }

    const ensure = (element: Element): Watched => {
        let entry = watched.get(element)
        if (entry === undefined) {
            const roots = new Set(collectRoots(element))
            entry = {
                connected: element.isConnected,
                ownerDocument: element.ownerDocument,
                parent: element.parentNode,
                roots,
                listeners: new Set(),
                structureListeners: new Set(),
            }
            watched.set(element, entry)
            ensureRootsFor(roots)
        }
        return entry
    }

    return {
        observe(element: Element, listener: (connected: boolean, owner?: unknown) => void): () => void {
            const entry = ensure(element)
            entry.listeners.add(listener)
            return () => {
                entry.listeners.delete(listener)
                releaseEntry(element)
            }
        },
        observeStructure(element: Element, listener: () => void): () => void {
            const entry = ensure(element)
            entry.structureListeners.add(listener)
            return () => {
                entry.structureListeners.delete(listener)
                releaseEntry(element)
            }
        },
        release(): void {
            for (const obs of observers.values()) {
                obs.disconnect()
            }
            observers.clear()
            watched.clear()
        },
    }
}
