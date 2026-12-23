import { useEffect, useState } from 'react'

const DESK = '(min-width: 1024.02px)'
/** True on a laptop-wide screen, where an Organiser gets the Teams chart (FT-19) and the add form docked beside the Squad (FT-11). */
export function useDesk() {
  const [on, setOn] = useState(() => matchMedia(DESK).matches)
  useEffect(() => {
    const q = matchMedia(DESK)
    const change = () => setOn(q.matches)
    q.addEventListener('change', change)
    return () => q.removeEventListener('change', change)
  }, [])
  return on
}
