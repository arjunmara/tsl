import { useEffect, useState } from 'react'
import { forgetRefused, send } from '../../domain/commands'
import { formatDate } from '../../domain/format'
import { messageFor } from '../../domain/messages'
import { applyLink, applyUrl, openRegistration } from '../../domain/teams'
import { PrimaryButton, SecondaryButton } from '../../ui/Button'
import { blocked } from '../auth/form'
import type { Head } from './Home'
import { PublicQr } from './PublicQr'

/**
 * The Teams tab card for the Season's open sign-up link (FT-12): any Team registers itself there with a name and a phone number, then fills
 * its form like an invited Team; the Organiser still approves it. Turning the link on opens registration, as adding the first Team does.
 */
export function ApplyLinkCard({ tournamentId, head: h, onSeasonChange }: { tournamentId: string; head: Head; onSeasonChange: () => void }) {
  const [link, setLink] = useState<Awaited<ReturnType<typeof applyLink>> | null>(null)
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [qr, setQr] = useState(false)
  const seasonId = h.season.id
  useEffect(() => {
    let live = true
    void applyLink(seasonId).then((r) => live && setLink(r))
    return () => {
      live = false
    }
  }, [seasonId])

  async function turn(enabled: boolean) {
    if (busy) return
    setBusy(true)
    setNotice('')
    const res = await send('set_apply_link', { season_id: seasonId, enabled }, { scope: tournamentId })
    if (!res.ok && res.commandId) void forgetRefused(res.commandId)
    let said = res.ok ? (enabled ? 'The sign-up link is on. Share it or put its QR code on your poster.' : 'The sign-up link is off. Teams that already registered keep their own links.')
      : res.code === 'queued' ? 'Waiting for a signal: the sign-up link changes when it returns.' : messageFor(res.code)
    // Teams register only once registration is open, so turning the link on opens it (queued with it when there is no signal).
    if ((res.ok || res.code === 'queued') && enabled && h.season.status === 'setup') {
      const o = await openRegistration(tournamentId, seasonId)
      if (o === 'ok') onSeasonChange()
      else if (o !== 'queued') said = messageFor(o)
    }
    if (res.ok) setLink(await applyLink(seasonId))
    setNotice(said)
    setBusy(false)
  }

  async function share(key: string) {
    const url = applyUrl(key)
    const deadline = h.season.answers.registration_deadline
    const text = `Register your team for ${h.name} Season ${h.season.number}. Open this link, add your team's name and phone number, then your Players and Staff.` +
      (deadline ? ` Open until ${formatDate(deadline)}.` : '')
    try {
      if (navigator.share) return void (await navigator.share({ title: `Register your team for ${h.name}`, text, url }))
    } catch (e) {
      if ((e as Error).name === 'AbortError') return
    }
    try {
      await navigator.clipboard.writeText(`${text}\n${url}`)
      setNotice('Link and message copied. Paste them into Facebook or WhatsApp.')
    } catch {
      setNotice(`Copy this link: ${url}`)
    }
  }

  const on = typeof link === 'object' && link !== null && link.enabled
  return (
    <section className="card teams-add">
      <h2 className="body-strong">Let Teams register themselves</h2>
      <p className="body">{link === null ? 'Loading the sign-up link.' : link === 'offline' ? 'The sign-up link needs a signal to change.' : on
        ? 'On: anyone with the link registers a Team with its name and a phone number, then adds its Players. Each one waits for your approval.'
        : 'Off: only Teams you add or invite can register.'}</p>
      {typeof link === 'object' && link !== null && (on
        ? <>
          <PrimaryButton label="Share the sign-up link" onClick={() => void share(link.key ?? '')} />
          <SecondaryButton label="Show the sign-up link as a QR code" onClick={() => setQr(true)} />
          <PublicQr open={qr} name={h.name} link={applyUrl(link.key ?? '')} onClose={() => setQr(false)} title="Sign-up link QR code" caption="Scan to register your team" />
          <SecondaryButton label="Turn off the sign-up link" onClick={() => void turn(false)} />
        </>
        : <PrimaryButton label="Turn on the sign-up link" onClick={() => void turn(true)} {...blocked(busy && 'Turning the sign-up link on…')} />)}
      <p role="status" className="meta">{notice}</p>
    </section>
  )
}
