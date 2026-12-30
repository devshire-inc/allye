import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider, notifyManager } from '@tanstack/react-query'

import { AuthProvider } from '@/contexts/auth.context'

import api from '@/services/api'
import { sseService } from '@/lib/sse-service'
import { hookCredentialsService } from '@/services/hook-credentials.service'
import { liveService } from '@/services/live.service'
import { settingsService } from '@/services/settings.service'
import { isThemeId, modeOf } from '@v2/tokens'
import { V2_ROOT_CLASS } from '@v2/tokens/root'
import { ANSWER_SCENES, createAnswerScene, isAnswerScene, withLongCommand, type AnswerMove, type AnswerSceneSpec } from './answer-scenes'
import { createClaritySceneController, isClarityScene, parseClarityMoment } from './clarity-controller'
import type { ClarityBoardScript } from './clarity-replay'
import { createLiveDemoController } from './controller'
import { createCrowdController, parseCrowd } from './crowd'
import { stubDemoAuth } from './demo-auth'
import { LiveDemo } from './LiveDemo'
import { SHIP_SCENES, createShipSceneController, isShipScene, parseShipFrame } from './ship-controller'
import type { ShipBoardScript } from './ship-replay'
import { DEMO_MAIN_SESSION, demoBoardStartSteps, demoDefaultSteps, demoDevices, parseDemoStep } from './timeline'
import { createTreeSceneController, isTreeScene, parseTreeFrame } from './tree-controller'
import type { BoardScript } from './tree-replay'
// The event script of the binding LtTree board (ALY-264 D-09; `const D` of LtTreeDesk v149, kept equal to the
// pinned board by dev/__tests__/tree-controller.test.ts) drives the `?scene=` replay (dev server only).
import treeBoardJson from './tree-board.json?raw'
// Recorded sessions (ALY-267 AC-04, scrubbed) drive `?ship=`.
import shipBoardJson from './ship-board.json?raw'
// The script of the clarity boards (ALY-284 AC-48; the sessions of the pinned tree-clarity-golden.json without its frames, kept equal
// to it by dev/__tests__/clarity-replay.test.ts) drives `?clarity=`.
import clarityBoardJson from './clarity-board.json?raw'

// Entry of live-demo.html (ALY-215 D-19, BR-11; ALY-259 D-45). Dev server only: no build input lists it, and the
// bundle check asserts the marker never reaches dist/.
export const LIVE_DEMO_MARKER = '__ALLYE_LIVE_DEMO__'

if (!import.meta.env.DEV) {
  throw new Error(`${LIVE_DEMO_MARKER}: the Live demo harness is only available in development`)
}

// Query: `theme` (a theme id), `session` (read by LiveScreen; the board's 7f3a when absent), `step` (the main
// session's board step, `end` by default) and `play` (replay the main session from its board start).
// LtTree scenes (ALY-264 AC-31): `scene` (731f, f5c6, 9b2e or c03d: a session of LtTreeDesk v149, selected), `frame`
// (a golden frame number of that session, or `end`; the board start when absent) and `play` (replay forward from it).
// Ship scenes (ALY-267 AC-04): `ship` (a name of SHIP_SCENES: the session, its event count and `?view=ship`), `frame` (another
// event count of that session), `menu=collapsed` (the left menu as a rail) and `play`.
// Answer scenes (ALY-270 AC-17): `answer` (a name of ANSWER_SCENES: a Ship scene on one of the board's asks, with the stubbed requests,
// decision and `request` events of dev/answer-scenes.ts), `view=tree` for the flight log in place of the ship, and `menu`.
// Clarity scenes (ALY-284 AC-48): `clarity` (a session of CLARITY_SCENES), `stage` (a stage of that session), `frame` (an event count
// instead), `view=tree` for the flight log in place of the ship, `menu` and `play`, inside the shell's box tree.
// Many sessions on the one ship (ALY-325): `crowd` (how many), `menu` and `play`.
const params = new URLSearchParams(window.location.search)
const playing = params.has('play')
const sceneParam = params.get('scene')
const scene = isTreeScene(sceneParam) ? sceneParam : null
const answerParam = params.get('answer')
const answerName = isAnswerScene(answerParam) ? answerParam : null
const answerSpec: AnswerSceneSpec | null = answerName === null ? null : ANSWER_SCENES[answerName]
const shipParam = answerSpec?.ship ?? params.get('ship')
const shipScene = isShipScene(shipParam) ? shipParam : null
const clarityParam = params.get('clarity')
const clarityScene = isClarityScene(clarityParam) ? clarityParam : null
const crowdSize = parseCrowd(params.get('crowd'))

// Theme through the app's own mechanism: a validated id on <html data-theme> plus its mode class.
const theme = params.get('theme')
if (isThemeId(theme)) {
  const root = document.documentElement
  root.setAttribute('data-theme', theme)
  root.classList.remove('light', 'dark')
  root.classList.add(modeOf(theme))
}
// The Ship scene reads the theme store, not the attribute (ThemeProvider, mounted for these scenes only).
if (shipScene !== null || clarityScene !== null || crowdSize !== null) window.localStorage.setItem('allye-ui-theme', isThemeId(theme) ? theme : 'allye')

// The boards open on session 7f3a (a scene: its own session); LiveScreen would otherwise pick the first ranked run.
if (crowdSize !== null) {
  const url = new URL(window.location.href)
  if (!params.has('view')) url.searchParams.set('view', 'ship')
  window.history.replaceState(null, '', url)
} else if (!params.has('session') || scene !== null || shipScene !== null || clarityScene !== null) {
  const url = new URL(window.location.href)
  url.searchParams.set('session', clarityScene ?? (shipScene !== null ? SHIP_SCENES[shipScene].session : (scene ?? DEMO_MAIN_SESSION)))
  if (shipScene !== null) url.searchParams.set('view', answerSpec !== null && params.get('view') === 'tree' ? 'tree' : 'ship')
  if (clarityScene !== null) url.searchParams.set('view', params.get('view') === 'tree' ? 'tree' : 'ship')
  window.history.replaceState(null, '', url)
}

// Notifications on a microtask instead of setTimeout(0), so a faked test clock never stalls a write.
notifyManager.setScheduler((cb) => queueMicrotask(cb))

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } })
const nowMs = Date.now()
const pinned = parseDemoStep(params.get('step'))
const steps = playing
  ? demoBoardStartSteps()
  : { ...demoDefaultSteps(), ...(pinned === null ? {} : { [DEMO_MAIN_SESSION]: pinned }) }

// A local listener table stands in for the stream: the replay pushes each new row as `live.event` through the
// real realtime hook (parse, flush, timeline tail).
type DemoListener = (payload: unknown) => void
const demoListeners = new Map<string, Set<DemoListener>>()
const emit = (name: string, payload: unknown) => demoListeners.get(name)?.forEach((cb) => cb(payload))

const treeScript = scene !== null ? (JSON.parse(treeBoardJson) as BoardScript) : null
const tree =
  scene !== null && treeScript !== null
    ? createTreeSceneController(queryClient, treeScript, scene, parseTreeFrame(treeScript, scene, params.get('frame')) ?? parseTreeFrame(treeScript, scene, 'end') ?? 1)
    : null
const shipScript = shipScene !== null ? (JSON.parse(shipBoardJson) as ShipBoardScript) : null
const ship =
  shipScene !== null && shipScript !== null
    ? createShipSceneController(queryClient, shipScript, SHIP_SCENES[shipScene].session, parseShipFrame(shipScript, shipScene, params.get('frame') ?? (answerSpec === null ? null : String(answerSpec.frame))))
    : null
const clarityScript = clarityScene !== null ? (JSON.parse(clarityBoardJson) as ClarityBoardScript) : null
const clarity =
  clarityScene !== null && clarityScript !== null
    ? createClaritySceneController(queryClient, clarityScript, clarityScene, parseClarityMoment(clarityScript, clarityScene, params.get('stage'), params.get('frame')))
    : null
const crowd = crowdSize === null ? null : createCrowdController(queryClient, crowdSize)
const scripted = tree ?? ship ?? clarity ?? crowd
const controller = createLiveDemoController(queryClient, { nowMs, steps, emit })
const answers = answerName !== null && ship !== null && shipScript !== null ? createAnswerScene(shipScript, answerName, { serverTime: ship.current().serverTime, emit }) : null
const commandMs = answerSpec?.commandMs ?? null

// Runtime stubs of the singletons the screen uses (this module only): no /api traffic, no stream.
liveService.getSnapshot = async () => {
  const snapshot = scripted !== null ? scripted.current() : controller.current()
  if (commandMs === null) return snapshot
  return { ...snapshot, runs: snapshot.runs.map((run) => withLongCommand({ events: [], nextBefore: null }, run, snapshot.serverTime, commandMs).run) }
}
liveService.getRunEvents = async (runId, { before = null, limit } = {}) => {
  const page = scripted !== null ? scripted.runEvents(runId) : controller.runEvents(runId, before, limit)
  if (commandMs === null || ship === null) return page
  const { runs, serverTime } = ship.current()
  const run = runs.find((candidate) => candidate.id === runId)
  return run === undefined ? page : withLongCommand(page, run, serverTime, commandMs).page
}
liveService.getRunRequests = async (runId) => answers?.requests(runId) ?? []
liveService.decide = async (id, body) => {
  if (answers === null) throw new Error('The Live demo has no request to decide')
  return answers.decide(id, body)
}
stubDemoAuth(api, { socialOnly: answerSpec?.socialOnly === true })
hookCredentialsService.list = async () => demoDevices(nowMs)
// The setting says so: a failed read would also leave it on, as a default nobody chose.
settingsService.get = async () => ({ detailedLive: true })
sseService.isConnected = () => true
sseService.connect = () => {}
sseService.on = (name: string, cb: DemoListener) => {
  const set = demoListeners.get(name) ?? new Set<DemoListener>()
  set.add(cb)
  demoListeners.set(name, set)
}
sseService.off = (name: string, cb: DemoListener) => {
  demoListeners.get(name)?.delete(cb)
}

declare global {
  interface Window {
    __liveDemo?: {
      seek: (step: number, at?: number) => Promise<void>
      play: () => void
      pause: () => void
      frame: () => number
      /** Answer scenes only: the server moves the request on, and the decisions it accepted. */
      answers?: { move: (state: AnswerMove) => void; decisions: () => number }
    }
  }
}
// seek pins the main session's step (the board's "next event" position), or in a scene its golden frame or event count (a clarity
// scene takes a later clock as `at`, seconds of the board day), and resolves
// on MessageChannel tasks only; play and pause drive the replay forward (the recording).
window.__liveDemo =
  scripted !== null
    ? { seek: scripted.seek, play: scripted.play, pause: scripted.pause, frame: scripted.frame, ...(answers === null ? {} : { answers: { move: answers.move, decisions: answers.decisions } }) }
    : { seek: controller.seek, play: controller.play, pause: controller.pause, frame: controller.step }

const container = document.getElementById('root')
if (!container) throw new Error('live-demo.html has no #root element')
document.documentElement.classList.add(V2_ROOT_CLASS)
const shipMenu = shipScene === null && clarityScene === null && crowd === null ? undefined : params.get('menu') === 'collapsed' ? 'collapsed' : 'expanded'
// The real AuthProvider on the fake profile: the re-authentication prompt of a refused decision reads the account from it.
createRoot(container).render(
  <QueryClientProvider client={queryClient}>
    <AuthProvider>
      <LiveDemo queryClient={queryClient} shipMenu={shipMenu} />
    </AuthProvider>
  </QueryClientProvider>,
)

// `?play` replays the main session from the board's first frame to the end of its story (a scene: from its frame).
if (playing) {
  if (scripted !== null) scripted.play()
  else controller.play()
}
