import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode, type Ref } from 'react'
import { PixelIcon } from '@v2/assets'
import { Button, IconButton } from '@v2/ui'

import { useElementOffscreen, usePageHidden } from '../../hooks/use-offscreen'
import type { ShipPalette } from '../art/palette'
import { useSceneArea } from '../hooks/use-scene-area'
import type { Actor } from '../model/crew-sim'
import { ROOM_NAMES } from '../model/places'
import type { Team } from '../model/teams'
import { createScene, type PeekBy, type Scene, type SceneFocus } from '../scene/scene'

/** The `--ay-live-ship-margin`, and beside the controls. */
const SCENE_MARGIN = 12
const BESIDE_CONTROLS = 56
/** A press that moves less than this is a click. */
const DRAG_FROM = 5
/** Two fingers this much further apart, or closer, are one step of zoom. */
const PINCH_STEP = 1.25
/** Ctrl and the wheel, or a pinch on a trackpad: this much of it is one step of zoom. */
const WHEEL_STEP = 60

export interface ShipSceneHandle {
  show(actorId: string): void
  /** Shows the whole name of who is pointed at; null ends it. */
  peek(actorId: string | null, by: PeekBy): void
  /** The live time, once a second. */
  setNow(nowMs: number): void
}

export interface SceneTeams {
  teams: readonly Team[]
  /** Every session of the snapshot, also one that just ended: its pull request still flies. */
  known: readonly Team[]
  /** Nothing is played for this change. */
  place: boolean
  nowMs: number | null
}

export interface ShipSceneProps {
  palette: ShipPalette
  scene: SceneTeams
  focus: SceneFocus
  reducedMotion: boolean
  rate: number
  /** The replay bar has the bottom of the picture. */
  controlsAtTop: boolean
  /** On the phone the controls and a button per room stand under the picture. */
  phone: boolean
  /** The now card, over the top of the picture. */
  overlay?: ReactNode
  /** Another session's card may come: the ship keeps its size until then. */
  overlayPending?: boolean
  /** What stands beside it: the button that shows a hidden panel. */
  overlayFrom?: number
  /** What the picture shows, for who does not see it. */
  summary: string
  handle?: Ref<ShipSceneHandle>
  onPick(actor: Actor | null): void
  /** The browser gives nothing to draw with. */
  onUnavailable(): void
}

/**
 * The canvas of the ship and its view controls (ALY-325 AC-01, AC-08, AC-12). React only passes on what changed: the frames, the names
 * over the crew and the view run in `scene/`. A press on the picture picks who stands there; everybody is in the panel too, so the
 * picture itself needs no keyboard.
 */
export function ShipScene({ palette, scene: { teams, known, place, nowMs }, focus, reducedMotion, rate, controlsAtTop, phone, overlay = null, overlayPending = false, overlayFrom = SCENE_MARGIN, summary, handle, onPick, onUnavailable }: ShipSceneProps) {
  const [box, setBox] = useState<HTMLDivElement | null>(null)
  const boxRef = useRef<HTMLDivElement | null>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const stars = useRef<HTMLCanvasElement>(null)
  const labels = useRef<HTMLDivElement>(null)
  const controls = useRef<HTMLDivElement>(null)
  const scene = useRef<Scene | null>(null)
  const area = useSceneArea(boxRef)
  const cover = useRef<HTMLDivElement>(null)
  const covered = useSceneArea(cover)
  const top = useRef(0)

  const unavailable = useRef(onUnavailable)
  useEffect(() => {
    unavailable.current = onUnavailable
  })

  useLayoutEffect(() => {
    if (canvas.current === null || stars.current === null || labels.current === null) return
    const made = createScene({ canvas: canvas.current, stars: stars.current, labels: labels.current })
    scene.current = made
    if (made === null) unavailable.current()
    return () => {
      made?.destroy()
      scene.current = null
    }
  }, [])

  useLayoutEffect(() => scene.current?.setReduced(reducedMotion), [reducedMotion])
  useLayoutEffect(() => scene.current?.setRate(rate), [rate])
  useLayoutEffect(() => {
    const el = controls.current
    const over = cover.current
    const boxes = [phone ? null : el, covered.h > 0 ? over : null].filter((one) => one !== null)
    const taken = boxes.map((one) => ({ left: one.offsetLeft, top: one.offsetTop, w: one.offsetWidth, h: one.offsetHeight }))
    if (covered.h > 0) top.current = SCENE_MARGIN + covered.h
    else if (!overlayPending) top.current = 0
    scene.current?.resize({ ...area, top: top.current }, taken)
  }, [area, covered, overlayPending, controlsAtTop, phone, overlayFrom])
  useLayoutEffect(() => {
    if (scene.current?.setPalette(palette) === false) unavailable.current()
  }, [palette])
  useLayoutEffect(() => scene.current?.setFocus(focus), [focus])
  useLayoutEffect(() => scene.current?.setTeams(teams, { place, nowMs }, known), [teams, known, place, nowMs])

  const hidden = usePageHidden()
  const offscreen = useElementOffscreen(box)
  const active = !hidden && !offscreen
  useEffect(() => {
    if (!active) return
    scene.current?.settle()
    scene.current?.start()
    return () => scene.current?.stop()
  }, [active])

  useImperativeHandle(handle, () => ({ show: (id) => scene.current?.show(id), peek: (id, by) => scene.current?.peek(id, by), setNow: (ms) => scene.current?.setNow(ms) }), [])

  // React's own wheel listener is passive, and the page must not zoom instead. The wheel alone still scrolls the page.
  const stage = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = stage.current
    if (el === null) return
    let turned = 0
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      turned += event.deltaY
      if (Math.abs(turned) < WHEEL_STEP) return
      scene.current?.zoomBy(turned < 0 ? 1 : -1)
      turned = 0
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  const fingers = useRef(new Map<number, { x: number; y: number }>())
  /** The distance between two fingers at the last step of zoom. */
  const spread = useRef<number | null>(null)
  const apart = () => {
    const [a, b] = [...fingers.current.values()]
    return a === undefined || b === undefined ? null : Math.max(1, Math.hypot(a.x - b.x, a.y - b.y))
  }
  const press = useRef<{ x: number; y: number; moved: boolean } | null>(null)
  const pointOf = (event: PointerEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }
  const onPointerDown = (event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return
    const at = pointOf(event)
    fingers.current.set(event.pointerId, at)
    spread.current = apart()
    press.current = fingers.current.size === 1 ? { ...at, moved: false } : null
  }
  const release = (event: PointerEvent<HTMLElement>) => {
    fingers.current.delete(event.pointerId)
    spread.current = null
    press.current = null
  }
  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    if (fingers.current.has(event.pointerId)) fingers.current.set(event.pointerId, pointOf(event))
    if (spread.current !== null) {
      const now = apart() ?? spread.current
      const ratio = now / spread.current
      if (ratio < PINCH_STEP && ratio > 1 / PINCH_STEP) return
      scene.current?.zoomBy(ratio > 1 ? 1 : -1)
      spread.current = now
      return
    }
    const held = press.current
    const { x, y } = pointOf(event)
    if (held === null) {
      if (event.pointerType === 'mouse') scene.current?.peek(scene.current.hit(x, y)?.id ?? null, 'mouse')
      return
    }
    if (!held.moved && Math.hypot(x - held.x, y - held.y) < DRAG_FROM) return
    scene.current?.panBy(x - held.x, y - held.y)
    press.current = { x, y, moved: true }
  }
  const onPointerUp = (event: PointerEvent<HTMLElement>) => {
    const held = press.current
    release(event)
    if (held === null || held.moved) return
    const { x, y } = pointOf(event)
    onPick(scene.current?.hit(x, y) ?? null)
  }

  const controlsRow = (
    <div ref={controls} role="group" aria-label="View of the ship" data-top={controlsAtTop ? '' : undefined} className={phone ? 'flex shrink-0 gap-ay-6' : 'live-ship-controls absolute z-10 flex gap-ay-6'}>
      <IconButton size="sm" variant="secondary" label="Zoom in" className="live-ship-control" icon={<PixelIcon name="plus" />} onClick={() => scene.current?.zoomBy(1)} />
      <IconButton size="sm" variant="secondary" label="Zoom out" className="live-ship-control" icon={<PixelIcon name="minus" />} onClick={() => scene.current?.zoomBy(-1)} />
      <IconButton size="sm" variant="secondary" label="Show the whole ship" className="live-ship-control" icon={<PixelIcon name="maximize" />} onClick={() => scene.current?.fit()} />
    </div>
  )

  return (
    <>
    <div
      ref={(el) => {
        boxRef.current = el
        setBox(el)
      }}
      data-part="ship-scene"
      className="relative h-full min-h-ay-0 min-w-ay-0 flex-1 overflow-hidden"
    >
      <canvas ref={stars} aria-hidden="true" className="live-ship-pixels absolute inset-ay-0 h-full w-full" />
      <div
        ref={stage}
        data-part="ship-stage"
        className="live-ship-stage absolute inset-ay-0"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={release}
        onPointerLeave={(event) => {
          release(event)
          scene.current?.peek(null, 'mouse')
        }}
      >
        <canvas ref={canvas} role="img" aria-label={summary} className="live-ship-pixels absolute left-ay-0 top-ay-0" />
        <div ref={labels} aria-hidden="true" className="pointer-events-none absolute inset-ay-0" />
      </div>
      <div ref={cover} data-part="ship-now" className="live-ship-now pointer-events-none absolute z-10 flex justify-center" style={{ left: overlayFrom, right: phone ? SCENE_MARGIN : BESIDE_CONTROLS }}>
        {overlay}
      </div>
      {phone ? null : controlsRow}
    </div>
    {phone ? (
      <div data-part="ship-rooms" className="hide-scrollbar flex shrink-0 items-center gap-ay-6 overflow-x-auto overscroll-contain px-ay-8 py-ay-6">
        {controlsRow}
        <div role="group" aria-label="Rooms" className="flex shrink-0 gap-ay-6">
          {ROOM_NAMES.map(([id, name]) => (
            <Button key={id} variant="secondary" size="sm" className="shrink-0 font-mono font-normal coarse:h-ay-tree-row-touch" onClick={() => scene.current?.showRoom(id)}>
              {name}
            </Button>
          ))}
        </div>
      </div>
    ) : null}
    </>
  )
}
