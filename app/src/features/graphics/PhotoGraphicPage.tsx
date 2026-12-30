import { useEffect, useId, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router'
import { seasonMatches } from '../../domain/matches'
import { messages } from '../../domain/messages'
import { FACT, photoBase, photoCaption, photoFile, type PhotoBase, type PhotoData, type PhotoKind, type Shot } from '../../domain/photoGraphics'
import { backIcon, IconButton, SecondaryButton } from '../../ui/Button'
import { Problem } from '../auth/Screen'
import { readHead } from '../home/Home'
import { Unavailable, UUID } from '../setup/Setup'
import { GraphicView } from './GraphicCard'
import { PhotoFramer } from './PhotoFramer'
import { PhotoGraphic } from './PhotoGraphic'

/** /t/:tournamentId/m/:matchId/photo: a Graphic made around a photo taken on match day, on this phone; Organisers only (the shell's gate). Nothing is uploaded. */
export function PhotoGraphicPage() {
  const { tournamentId = '', matchId = '' } = useParams()
  if (!UUID.test(tournamentId) || !UUID.test(matchId)) return <Unavailable />
  return <Load key={matchId} tournamentId={tournamentId} matchId={matchId} />
}

function Load({ tournamentId, matchId }: { tournamentId: string; matchId: string }) {
  const navigate = useNavigate()
  const seasonParam = useSearchParams()[0].get('season') ?? undefined
  const [found, setFound] = useState<{ d: PhotoBase; finished: boolean } | 'missing' | 'offline' | 'unknown' | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let live = true
    void (async () => {
      const h = await readHead(tournamentId, seasonParam)
      if (typeof h === 'string') return live && setFound(h)
      const r = await seasonMatches(h.season.id)
      if ('code' in r) return live && setFound(r.code)
      const match = r.matches.find((m) => m.id === matchId)
      if (!match) return live && setFound('missing')
      const d = await photoBase(tournamentId, h.season.id, match)
      if (live) setFound('code' in d ? (d.code === 'offline' ? 'offline' : 'unknown') : { d, finished: match.status === 'finished' })
    })()
    return () => {
      live = false
    }
  }, [tournamentId, matchId, seasonParam, attempt])
  if (found === 'missing') return <Unavailable />
  return (
    <main className="home">
      <header className="home-bar">
        <IconButton label="Back to the Match" onClick={() => navigate(`/t/${tournamentId}/m/${matchId}${seasonParam ? `?season=${seasonParam}` : ''}`)}>{backIcon}</IconButton>
        <h1 className="title home-title">Photo Graphic</h1>
      </header>
      <div className="home-panel">
        {found === null ? <div aria-busy="true"><p className="ui-visually-hidden">Loading</p><div className="skeleton-card" /></div>
          : typeof found === 'string' ? (
            <>
              <Problem text={found === 'offline' ? messages.offline : messages.fixtures_unknown} />
              <SecondaryButton label="Try loading the Match again" onClick={() => (setFound(null), setAttempt((n) => n + 1))} />
            </>
          ) : <Maker d={found.d} finished={found.finished} />}
      </div>
    </main>
  )
}

function Maker({ d, finished }: { d: PhotoBase; finished: boolean }) {
  const kinds: [PhotoKind, string][] = [...(finished ? [['result', 'Result with a photo'] as [PhotoKind, string]] : []), ['player', 'One Player with a big name'], ['preview', 'Match preview with two Players'],
    ...(d.scorers.length ? [['scorers', 'Top scorers with a photo'] as [PhotoKind, string]] : []), ['fact', 'Did you know? with a photo']]
  const [kind, setKind] = useState<PhotoKind>(kinds[0]![0])
  const [who, setWho] = useState(d.players[0]?.id ?? '')
  const [fact, setFact] = useState('')
  const [sponsor, setSponsor] = useState('')
  const [shots, setShots] = useState<(Shot | null)[]>([null, null])
  const id = useId()
  const player = d.players.find((p) => p.id === who) ?? null
  const set = (i: number) => (s: Shot | null) => setShots((x) => x.map((o, j) => (j === i ? s : o)))
  const need = kind === 'preview' ? 2 : 1
  const got = shots.slice(0, need).filter((s): s is Shot => !!s)
  const missing = kind === 'player' && !player ? 'Choose a Player to see the Graphic.' : kind === 'fact' && !fact.trim() ? 'Write the fact to see the Graphic.' : null
  const data: PhotoData | null = got.length === need && !missing ? { kind, d, player: kind === 'player' ? player : null, shots: got, fact, sponsor: d.base.sponsors.find((s) => s.name === sponsor) ?? null } : null
  const change = (k: PhotoKind) => {
    setKind(k)
    setShots([null, null])
  }
  return (
    <>
      <section className="card photo-maker">
        <fieldset className="choices">
          <legend className="body-strong">Kind of Graphic</legend>
          {kinds.map(([k, label]) => <label key={k} className="choice"><input type="radio" name={`${id}k`} checked={kind === k} onChange={() => change(k)} /> <span>{label}</span></label>)}
        </fieldset>
        {kind === 'player' && (
          <div className="ui-field">
            <label htmlFor={`${id}p`} className="body-strong">Player</label>
            <select id={`${id}p`} className="ui-input" value={player?.id ?? ''} disabled={!d.players.length} onChange={(e) => setWho(e.target.value)}>
              {!d.players.length && <option value="">No Player to choose</option>}
              {d.players.map((p) => <option key={p.id} value={p.id}>{p.name} · {d.base[p.side].code}{p.mom ? ' · Man of the Match' : ''}</option>)}
            </select>
          </div>
        )}
        {kind === 'fact' && (
          <div className="ui-field">
            <label htmlFor={`${id}t`} className="body-strong">The fact</label>
            <textarea id={`${id}t`} className="ui-input" rows={3} maxLength={FACT} value={fact} aria-describedby={`${id}tn`} onChange={(e) => setFact(e.target.value)} />
            <p id={`${id}tn`} className="meta">{fact.length} of {FACT} characters</p>
          </div>
        )}
        {kind === 'preview' ? (
          <>
            <PhotoFramer key="home" label={`Photo of a ${d.base.home.name} Player`} w={620} h={700} onShot={set(0)} />
            <PhotoFramer key="away" label={`Photo of a ${d.base.away.name} Player`} w={620} h={700} onShot={set(1)} />
          </>
        ) : <PhotoFramer key={kind} label={{ result: 'Photo from the Match', player: 'Photo of the Player', scorers: 'Photo of a top scorer', fact: 'Photo for the fact' }[kind]} w={1080} h={kind === 'result' ? 980 : kind === 'scorers' ? 760 : 1350} cutout={kind === 'player'} onShot={set(0)} />}
        {d.base.sponsors.length > 0 && (
          <div className="ui-field">
            <label htmlFor={`${id}s`} className="body-strong">Presented by (optional)</label>
            <select id={`${id}s`} className="ui-input" value={sponsor} onChange={(e) => setSponsor(e.target.value)}>
              <option value="">No sponsor</option>
              {d.base.sponsors.map((s) => <option key={s.name} value={s.name}>{s.name}</option>)}
            </select>
          </div>
        )}
        {!data && <p className="meta">{got.length < need ? (need === 2 ? 'Add both photos to see the Graphic.' : 'Add a photo to see the Graphic.') : missing}</p>}
      </section>
      {data && (
        <GraphicView heading={kinds.find(([k]) => k === kind)![1]} data={data} problem={null} text={photoCaption(data)} file={photoFile(data)}
          retryLabel="Try making this Graphic again" shareLabel="Share this Graphic" downloadLabel="Download this Graphic" onRetry={() => {}}>
          {(ref, x) => <PhotoGraphic ref={ref} data={x} />}
        </GraphicView>
      )}
    </>
  )
}
