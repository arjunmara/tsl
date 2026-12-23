import { useState } from 'react'
import { t } from '../../lang'
import { sceneLabels, scenes, type Scene, type StreamSponsor } from '../../domain/console'
import { logoUrl } from '../../domain/tournaments'
import { SecondaryButton } from '../../ui/Button'
import { copyOverlayLink } from '../overlay-link'

/**
 * The stream menu (Story 7.3): a segmented Scene group for what the Overlay shows. Auto is the default; a manual scene holds until Auto or the next period change.
 * Story 7.4 adds the Season's Sponsors, each with "Show ad" (10 seconds on the Overlay, a new one replaces it).
 * No Confirm sheet: the choice is sent at once and logged.
 */
export function StreamMenu({ scene, onPick, sponsors, onShowAd, open, setOpen, copyKey, lineupsReady = true }: { scene: Scene | null; lineupsReady?: boolean; onPick: (s: Scene) => void; sponsors: StreamSponsor[]; onShowAd: (s: StreamSponsor) => void
  open: boolean; setOpen: (o: boolean) => void; copyKey?: string | null }) {
  const [notice, setNotice] = useState('')
  return (
    <div className="stream-menu">
      <button type="button" className="ui-button ui-secondary" aria-expanded={open} aria-controls="stream-scene" onClick={() => (setNotice(''), setOpen(!open))}>
        {open ? t('Close stream menu') : t('Open stream menu')}
      </button>
      {open && copyKey && <SecondaryButton label={t('Copy Overlay link')} onClick={() => void copyOverlayLink(copyKey).then(setNotice)} />}
      {open && notice && <p className="meta" role="status">{notice}</p>}
      {open && (
        <div id="stream-scene" role="group" aria-label={t('Scene')} className="scene-group">
          {scenes.map((s) => (
            <button key={s} type="button" className="ui-button ui-secondary picker-tile scene-tile" aria-pressed={scene === s} disabled={s === 'lineups' && !lineupsReady} aria-describedby={s === 'lineups' && !lineupsReady ? 'lineups-reason' : undefined} onClick={() => onPick(s)}>{t(sceneLabels[s])}</button>
          ))}
        </div>
      )}
      {open && !lineupsReady && <p id="lineups-reason" className="meta">{t('Confirm both line-ups first.')}</p>}
      {open && sponsors.length > 0 && (
        <ul id="stream-sponsors" aria-label={t('Sponsors')} className="sponsor-ads">
          {sponsors.map((x) => (
            <li key={x.id} className="sponsor-ad">
              <img src={logoUrl(x.logo_path)} alt="" className="sponsor-ad-logo" />
              <span className="sponsor-ad-caption">{x.caption}</span>
              <button type="button" className="ui-button ui-secondary" onClick={() => onShowAd(x)}>{t('Show ad for {caption}', { caption: x.caption })}</button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
