import { t } from '../../lang'
import { FORMATIONS, lineupReason, type Console, type ConsoleTeam } from '../../domain/console'
import { KitDot } from '../../ui/KitDot'
import { PrimaryButton, SecondaryButton } from '../../ui/Button'
import { contrast, textColours, token } from '../../ui/brand'

/** The two kits look alike at this contrast ratio or less (WCAG relative luminance). */
export const KIT_CLASH = 1.5

/** Quick kit colours for the clash warning: [name, token]. */
const SWATCHES = [['white', '--kit-white'], ['black', '--kit-black'], ['red', '--kit-red'], ['yellow', '--kit-yellow'], ['green', '--kit-green'], ['orange', '--kit-orange'], ['sky blue', '--kit-sky']] as const

export type Picks = Record<string, 'start' | 'bench'>
export type TeamDraft = { picks: Picks; kit: string; formation?: string | null }
export type Drafts = Record<string, TeamDraft>

/** A Team's starting draft: the saved line-up, else nobody picked and the registered kit colour (the white of the tokens when it has none). */
export const startDraft = (tm: ConsoleTeam): TeamDraft => {
  // A saved Player since removed from the Squad is dropped, or the counters would pass and the server refuse.
  const inSquad = new Set(tm.squad.map((p) => p.playerId))
  const keep = (ids: string[]) => ids.filter((p) => inSquad.has(p))
  return {
  picks: tm.lineup ? { ...Object.fromEntries(keep(tm.lineup.starters).map((p) => [p, 'start' as const])), ...Object.fromEntries(keep(tm.lineup.bench).map((p) => [p, 'bench' as const])) } : {},
  kit: tm.lineup?.kitColour ?? tm.registeredKit ?? textColours().white,
  formation: tm.lineup?.formation ?? null,
  }
}

const count = (d: TeamDraft, k: 'start' | 'bench') => Object.values(d.picks).filter((v) => v === k).length

/** The first Team (home first) whose line-up can'tm be confirmed, in words; null when both can. */
export function firstReason(teams: ConsoleTeam[], drafts: Drafts, rules: Console['rules']): string | null {
  for (const tm of teams) {
    const r = lineupReason(count(drafts[tm.teamId]!, 'start'), count(drafts[tm.teamId]!, 'bench'), rules)
    if (r) return r
  }
  return null
}

/**
 * Pre-match (Story 4.2): each Team's Squad as a tick list (a Player starts or sits on the bench), the counters from the Season's Line-up
 * rules, the kit colour of the day and the kit-clash warning. Home is first; "Swap home and away" exchanges the sides.
 */
export function PreMatch({ c, teams, drafts, setDrafts, readOnly, confirmed, busy, onSwap, onConfirm }: {
  c: Console; teams: ConsoleTeam[]; drafts: Drafts; setDrafts: (d: Drafts) => void; readOnly: boolean; confirmed: boolean; busy: boolean
  onSwap: () => void; onConfirm: () => void
}) {
  const [home, away] = teams as [ConsoleTeam, ConsoleTeam]
  const reason = firstReason(teams, drafts, c.rules)
  const clash = contrast(drafts[home.teamId]!.kit, drafts[away.teamId]!.kit) <= KIT_CLASH
  // Quick kit colours that don'tm clash with the home kit (UX-7); after a pick the warning goes, so focus moves to the away Team's kit field.
  const swatches = SWATCHES.map(([name, tm]) => [name, token(tm)] as const).filter(([, hex]) => contrast(drafts[home.teamId]!.kit, hex) > KIT_CLASH)
  const pickKit = (hex: string) => {
    set(away, (x) => ({ ...x, kit: hex }))
    requestAnimationFrame(() => document.getElementById(`kit-${away.teamId}`)?.focus())
  }
  const set = (tm: ConsoleTeam, patch: (d: TeamDraft) => TeamDraft) => setDrafts({ ...drafts, [tm.teamId]: patch(drafts[tm.teamId]!) })
  const pick = (tm: ConsoleTeam, id: string, as: 'start' | 'bench', on: boolean) =>
    set(tm, (d) => {
      const picks = { ...d.picks }
      if (on) picks[id] = as
      else delete picks[id]
      return { ...d, picks }
    })

  // One tap: the first `starters` in Squad order start, the next `maxBench` sit on the bench; replaces this Team's picks.
  const fill = (tm: ConsoleTeam) =>
    set(tm, (d) => ({ ...d, picks: Object.fromEntries(tm.squad.map((p, i) => [p.playerId, i < c.rules.starters ? 'start' as const : 'bench' as const]).filter((_, i) => i < c.rules.starters + c.rules.maxBench)) }))

  // One tap: last Match's starters, bench and kit, keeping only Players still in today's Squad (startDraft drops the others).
  // The last kit is skipped when it would clash with today's opponent kit (UX-8): the current kit stays.
  const applyLast = (tm: ConsoleTeam) => set(tm, (d) => {
    const next = startDraft({ ...tm, lineup: tm.lastLineup && { ...tm.lastLineup, version: 0 } })
    const other = drafts[(tm === home ? away : home).teamId]!.kit
    return contrast(next.kit, other) <= KIT_CLASH ? { ...next, kit: d.kit } : next
  })

  return (
    <div className="prematch">
      {!readOnly && <SecondaryButton label={t('Swap home and away')} onClick={onSwap} />}
      {teams.map((tm, i) => {
        const d = drafts[tm.teamId]!
        return (
          <section key={tm.teamId} className="card prematch-team" aria-labelledby={`pm-${tm.teamId}`}>
            <h2 id={`pm-${tm.teamId}`} className="body-strong prematch-head">
              <span className="kit-chip"><KitDot colour={d.kit} /><span>{tm.code}</span></span>
              <span>{tm.name}</span>
              <span className="meta">{i === 0 ? t('Home') : t('Away')}</span>
            </h2>
            <p className="meta" role="status" aria-live="polite">{t('Starting {n} of {max}', { n: count(d, 'start'), max: c.rules.starters })} · {t('Bench {n} of {max}', { n: count(d, 'bench'), max: c.rules.maxBench })}</p>
            {tm.squad.length === 0 && <p className="body">{t('This Team has no Players in its Squad.')}</p>}
            {!readOnly && tm.squad.length > 0 && <SecondaryButton label={t('Fill line-up for {code}', { code: tm.code })} onClick={() => fill(tm)} />}
            {!readOnly && tm.lastLineup && <>
              <SecondaryButton label={t('Use last line-up for {code}', { code: tm.code })} onClick={() => applyLast(tm)} />
              {tm.lastLineup.matchLabel && <p className="meta">{t('From {match}', { match: tm.lastLineup.matchLabel })}</p>}
            </>}
            <ul className="prematch-squad">
              {tm.squad.map((p) => (
                <li key={p.playerId} className="prematch-player">
                  {p.shirt !== null && <span className="prematch-shirt body-strong">{p.shirt}</span>}
                  <span className="body prematch-name">{p.name}</span>
                  <label className="prematch-tick">
                    <input type="checkbox" disabled={readOnly} checked={d.picks[p.playerId] === 'start'} aria-label={t('Start {name}', { name: p.name })}
                      onChange={(e) => pick(tm, p.playerId, 'start', e.target.checked)} />
                    <span className="meta" aria-hidden="true">{t('Start')}</span>
                  </label>
                  <label className="prematch-tick">
                    <input type="checkbox" disabled={readOnly} checked={d.picks[p.playerId] === 'bench'} aria-label={t('Put {name} on the bench', { name: p.name })}
                      onChange={(e) => pick(tm, p.playerId, 'bench', e.target.checked)} />
                    <span className="meta" aria-hidden="true">{t('Bench')}</span>
                  </label>
                </li>
              ))}
            </ul>
            {FORMATIONS[c.rules.starters - 1] && <label className="prematch-kit body" htmlFor={`formation-${tm.teamId}`}>
              <span>{t('Formation for {code} (optional)', { code: tm.code })}</span>
              <select id={`formation-${tm.teamId}`} className="ui-input" value={d.formation ?? ''} disabled={readOnly} onChange={(e) => set(tm, (x) => ({ ...x, formation: e.target.value || null }))}>
                <option value="">{t('No formation')}</option>
                {FORMATIONS[c.rules.starters - 1]!.map((f) => <option key={f} value={f}>{f}</option>)}
              </select>
            </label>}
            <label className="prematch-kit body" htmlFor={`kit-${tm.teamId}`}>
              <span>{t('Kit colour for {code}', { code: tm.code })}</span>
              <input id={`kit-${tm.teamId}`} type="color" value={d.kit} disabled={readOnly} onChange={(e) => set(tm, (x) => ({ ...x, kit: e.target.value.toLowerCase() }))} />
            </label>
          </section>
        )
      })}
      {clash && (
        <div className="prematch-clash" role="status">
          <p className="body-strong">{t('{home} and {away} kits look alike.', { home: home.code, away: away.code })}</p>
          <p className="body">{t('Pick another colour for the away Team.')}</p>
          {!readOnly && (
            <>
              <p className="body-strong">{t('Pick a kit colour for {code}', { code: away.code })}</p>
              {swatches.length > 0 && <div className="kit-swatches">
                {swatches.map(([name, hex]) => (
                  <button key={hex} type="button" className="kit-swatch" style={{ background: hex }} aria-label={t('Use {colour} for {code}', { colour: t(name), code: away.code })} disabled={busy}
                    onClick={() => pickKit(hex)} />
                ))}
              </div>}
              <label className="prematch-kit body" htmlFor={`kit-any-${away.teamId}`}>
                <span>{t('Choose any colour for {code}', { code: away.code })}</span>
                <input id={`kit-any-${away.teamId}`} type="color" value={drafts[away.teamId]!.kit} disabled={busy} onChange={(e) => pickKit(e.target.value.toLowerCase())} />
              </label>
            </>
          )}
        </div>
      )}
      {!readOnly && (reason
        ? <PrimaryButton label={t('Confirm line-ups')} disabled disabledReason={reason} />
        : <PrimaryButton label={t('Confirm line-ups')} onClick={busy ? undefined : onConfirm} />)}
      {confirmed && <p className="meta" role="status">{t('Line-ups confirmed.')}</p>}
    </div>
  )
}
