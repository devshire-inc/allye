import type { CrewLook } from './teams'

// Where everybody stands on ship A (ALY-325 AC-01, AC-02), in floor units of `art/cruiser.ts`. Rooms are shared by all teams; a
// room with no place left counts the rest. The places stand so far apart in the picture that nobody covers another's hat.

export type Spot = readonly [x: number, y: number]
export type RoomId = 'scout' | 'pathfinder' | 'shield' | 'archivist' | 'engineer' | 'inspector' | 'corridor' | 'bridge'

export interface Room {
  spots: readonly Spot[]
  /** Where the way to the corridor passes; the corridor and the bridge need none. */
  door: Spot | null
  /** Where the "+N" of a full room stands. */
  more: Spot
}

const CORRIDOR = 6
/** The way onto the bridge. */
export const ENTRANCE: Spot = [17.6, CORRIDOR]

export const ROOMS: Readonly<Record<RoomId, Room>> = {
  scout: { spots: [[2.5, 1.5], [0.6, 3.2], [2.7, 3.6], [4.7, 3.2]], door: [2.5, 4.4], more: [4.4, 1.5] },
  pathfinder: { spots: [[9.7, 2.3], [6.2, 2.4], [7.8, 2.1], [9.7, 4.4]], door: [8.1, 4.4], more: [10.2, 2] },
  shield: { spots: [[12.3, 3.1], [15.7, 2.1], [11.9, 4.5], [15, 4]], door: [13.9, 4.4], more: [16.4, 1.8] },
  archivist: { spots: [[3.1, 9.2], [0.5, 9.6], [2.3, 11.2], [4.4, 11.3]], door: [2.5, 7.8], more: [3.6, 11.8] },
  engineer: { spots: [[7.2, 9.5], [8.3, 8.7], [11, 9.1], [7.2, 11.2], [9.3, 11.2], [10.7, 10.9]], door: [8.1, 7.8], more: [9.9, 11.9] },
  inspector: { spots: [[13.2, 9.4], [14.2, 8.7], [16.1, 8.9], [14.8, 11.5], [15.9, 10.4]], door: [13.9, 7.8], more: [14, 11.9] },
  corridor: { spots: [[4.1, 5.8], [10, 6.4], [1.2, 5.8], [7, 5.6], [11.7, 6], [15, 5.9]], door: null, more: [4, 6] },
  bridge: { spots: [[19.5, 1.3], [22.3, 7.6], [18.5, 10.7], [22.3, 3.9], [18.6, 3.7], [20.8, 9.7], [20.7, 5.3], [18.5, 6.3]], door: null, more: [19, 11.4] },
}

/** The rooms as the phone's buttons name them, the bridge first. */
export const ROOM_NAMES: readonly (readonly [RoomId, string])[] = [
  ['bridge', 'Bridge'], ['engineer', 'Engineers'], ['inspector', 'Inspectors'], ['scout', 'Scouts'], ['pathfinder', 'Pathfinders'], ['shield', 'Shields'], ['archivist', 'Archive'], ['corridor', 'Corridor'],
]

/** The middle of a room's places. */
export function middleOf(room: RoomId): Spot {
  const { spots } = ROOMS[room]
  return [spots.reduce((sum, [x]) => sum + x, 0) / spots.length, spots.reduce((sum, [, y]) => sum + y, 0) / spots.length]
}

/** Everybody else, hatless, helps in the corridor. */
export const roomOf = (look: CrewLook): RoomId => (look === 'commander' ? 'bridge' : look === 'astronaut' ? 'corridor' : look)

/** The way from a place to a Commander: door, corridor, bridge, and beside the Commander. */
export function wayToBridge(room: RoomId, from: Spot, commander: Spot | null): Spot[] {
  const { door } = ROOMS[room]
  const out: Spot[] = door === null ? [[from[0], CORRIDOR]] : [door, [door[0], CORRIDOR]]
  if (commander === null) return [...out, ENTRANCE]
  const [x, y] = commander
  return [...out, ENTRANCE, [x - 0.85, y + 0.85]]
}
