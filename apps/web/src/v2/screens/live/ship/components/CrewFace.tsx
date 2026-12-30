import { useEffect, useRef } from 'react'

import { FACE_H, FACE_W, FEET, faceTop, type SpriteSource } from '../art/crew'
import type { CrewLook } from '../model/teams'

/** The face's place in the sprite, left edge. */
const LEFT = FEET.x - FACE_W / 2

export interface CrewFaceProps {
  sprites: SpriteSource
  look: CrewLook
  face: number
  colour: number
  size?: 'small' | 'big'
}

/** The face of a crew member with its hat, from the same drawing as the ship. Decoration: the text beside it says who it is. */
export function CrewFace({ sprites, look, face, colour, size = 'small' }: CrewFaceProps) {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const ctx = ref.current?.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, FACE_W, FACE_H)
    ctx.drawImage(sprites({ look, colour, face, pose: 'idle', frame: 0, blink: false }), LEFT, faceTop(look), FACE_W, FACE_H, 0, 0, FACE_W, FACE_H)
  }, [sprites, look, face, colour])
  return (
    <span aria-hidden="true" data-look={look} className={`live-ship-face ${size === 'big' ? 'live-ship-face-big' : ''}`}>
      <canvas ref={ref} width={FACE_W} height={FACE_H} />
    </span>
  )
}
