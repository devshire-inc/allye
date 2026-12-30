import { vi } from 'vitest'

/** What jsdom lacks of a canvas: a context that takes every call and draws nothing. `drawn` counts the images of each canvas. */
export function fakeCanvas(options: { none?: boolean } = {}) {
  const drawn = new Map<HTMLCanvasElement, number>()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function context(this: HTMLCanvasElement) {
    if (options.none === true) return null
    const state: Record<string, unknown> = { canvas: this, globalAlpha: 1, fillStyle: '' }
    const drawImage = () => drawn.set(this, (drawn.get(this) ?? 0) + 1)
    return new Proxy(state, { get: (target, key) => (key in target ? target[key as string] : key === 'drawImage' ? drawImage : () => undefined) }) as unknown as CanvasRenderingContext2D
  } as unknown as HTMLCanvasElement['getContext'])
  return drawn
}
