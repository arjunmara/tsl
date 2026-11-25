import { useState } from 'react'
import { sceneLabels, scenes, type Scene } from '../../domain/console'

/**
 * The stream menu (Story 7.3): a segmented Scene group for what the Overlay shows. Auto is the default; a manual scene holds until Auto or the next period change.
 * No Confirm sheet: the choice is sent at once and logged.
 */
export function StreamMenu({ scene, onPick }: { scene: Scene | null; onPick: (s: Scene) => void }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="stream-menu">
      <button type="button" className="ui-button ui-secondary" aria-expanded={open} aria-controls="stream-scene" onClick={() => setOpen(!open)}>
        {open ? 'Close stream menu' : 'Open stream menu'}
      </button>
      {open && (
        <div id="stream-scene" role="group" aria-label="Scene" className="scene-group">
          {scenes.map((s) => (
            <button key={s} type="button" className="ui-button ui-secondary picker-tile scene-tile" aria-pressed={scene === s} onClick={() => onPick(s)}>{sceneLabels[s]}</button>
          ))}
        </div>
      )}
    </div>
  )
}
