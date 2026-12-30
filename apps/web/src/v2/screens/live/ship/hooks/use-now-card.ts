import { useState } from 'react'

export type NowCardState = 'expanded' | 'collapsed'

export const NOW_CARD_KEY = 'allye_v2_live_ship_now'

function stored(): NowCardState | null {
  try {
    const value = window.localStorage.getItem(NOW_CARD_KEY)
    return value === 'expanded' || value === 'collapsed' ? value : null
  } catch {
    return null
  }
}

/** Open or slim, as the owner left it on this device; before that, slim on the phone, where the ship needs the height. */
export function useNowCard(mobile: boolean): [NowCardState, (next: NowCardState) => void] {
  const [chosen, setChosen] = useState(stored)
  const choose = (next: NowCardState) => {
    setChosen(next)
    try {
      window.localStorage.setItem(NOW_CARD_KEY, next)
    } catch {
      // Blocked or full storage: it lasts as long as the screen.
    }
  }
  return [chosen ?? (mobile ? 'collapsed' : 'expanded'), choose]
}
