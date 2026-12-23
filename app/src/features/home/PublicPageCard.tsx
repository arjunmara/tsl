import { useEffect, useRef, useState } from 'react'
import { publicPageUrl } from '../../domain/appUrl'
import { forgetRefused, send } from '../../domain/commands'
import { messageFor } from '../../domain/messages'
import { publicPageLink } from '../../domain/publicPage'
import { PrimaryButton, SecondaryButton } from '../../ui/Button'
import { Field } from '../../ui/Field'
import { blocked } from '../auth/form'
import { PublicQr } from './PublicQr'

const NAME = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/
// messages.ts already words name_invalid for other names, so this screen words its own.
const BAD = 'Use 3 to 40 lowercase letters, numbers and hyphens, with no double hyphens.'
const valid = (v: string) => (NAME.test(v) && !v.includes('--') ? null : BAD)
/** A link name from the tournament name: lowercase, spaces to hyphens, other characters dropped. */
const suggest = (n: string) => n.toLowerCase().replace(/[^a-z0-9 -]/g, '').trim().replace(/[ -]+/g, '-').slice(0, 40).replace(/-$/, '')

/** The Settings row for the public tournament page (FT-6): turn it on or off, copy the link fans open. */
export function PublicPageCard({ tournamentId, name }: { tournamentId: string; name: string }) {
  const [link, setLink] = useState<Awaited<ReturnType<typeof publicPageLink>> | null>(null)
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [qr, setQr] = useState(false)
  const [draft, setDraft] = useState<string | null>(null)
  // What the field holds now, valid or not: Field saves only valid text on blur, so Save reads this and rename() refuses an invalid name.
  const typed = useRef<string | null>(null)
  const sending = useRef(false)
  useEffect(() => {
    let live = true
    void publicPageLink(tournamentId).then((r) => live && setLink(r))
    return () => {
      live = false
    }
  }, [tournamentId])

  async function turn(enabled: boolean) {
    if (sending.current) return
    sending.current = true
    setBusy(true)
    setNotice('')
    try {
      const res = await send('set_public_page', { tournament_id: tournamentId, enabled }, { scope: tournamentId })
      if (!res.ok && res.commandId) void forgetRefused(res.commandId)
      if (res.ok) {
        const next = await publicPageLink(tournamentId)
        setLink(next)
        setNotice(enabled ? 'The public page is on. Copy the link to share it.' : 'The public page is off. The link now says it is not public.')
      } else setNotice(res.code === 'queued' ? 'Waiting for a signal: the page changes when it returns.' : messageFor(res.code))
    } finally {
      sending.current = false
      setBusy(false)
    }
  }

  async function rename(value: string | null) {
    if (sending.current) return
    if (value !== null && (!value || valid(value))) return setNotice(value ? BAD : 'Type a link name first.')
    sending.current = true
    setBusy(true)
    setNotice('')
    try {
      const res = await send('set_public_page_name', { tournament_id: tournamentId, name: value }, { scope: tournamentId })
      if (!res.ok && res.commandId) void forgetRefused(res.commandId)
      if (res.ok) {
        setLink(await publicPageLink(tournamentId))
        setDraft(null)
        setNotice(value ? 'The link name is saved. Copy the named link to share it.' : 'The link name is removed. The public link still works.')
      } else setNotice(res.code === 'queued' ? 'Waiting for a signal: the link name changes when it returns.' : res.code === 'name_invalid' ? BAD : messageFor(res.code))
    } finally {
      sending.current = false
      setBusy(false)
    }
  }

  async function copy(key: string) {
    const url = publicPageUrl(key)
    try {
      await navigator.clipboard.writeText(url)
      setNotice('Copied. Paste it into Facebook, WhatsApp or a QR code.')
    } catch {
      setNotice(`Copy this link: ${url}`)
    }
  }

  const on = typeof link === 'object' && link !== null && link.enabled
  return (
    <li className="card">
      <h3 className="body-strong">Public page</h3>
      <p className="body">{link === null ? 'Loading the public page.' : link === 'offline' ? 'The public page needs a signal to change.' : on
        ? 'On: fans can follow matches, tables and scorers with the link. Minors show by name only with consent.' : 'Off: nobody can open the link.'}</p>
      {typeof link === 'object' && link !== null && (on
        ? <>
          <SecondaryButton label="Copy the public link" onClick={() => void copy(link.key ?? '')} />
          {link.name && <SecondaryButton label="Copy the named link" onClick={() => void copy(link.name ?? '')} />}
          <SecondaryButton label="Show the public link as a QR code" onClick={() => setQr(true)} />
          <PublicQr open={qr} name={name} link={publicPageUrl(link.key ?? '')} onClose={() => setQr(false)} />
          <Field label="Link name" name="link-name" value={draft ?? link.name ?? ''} onSave={setDraft} validate={(v) => ((typed.current = v), valid(v))}
            emptyHint={`Letters, numbers and hyphens, like ${suggest(name).length >= 3 ? suggest(name) : 'tamghas-super-league'}`}
            hint={() => 'Letters, numbers and hyphens, like tamghas-super-league'} />
          <PrimaryButton label="Save the link name" onClick={() => void rename((typed.current ?? draft ?? link.name ?? '').trim())} {...blocked(busy && 'Saving the link name…')} />
          {link.name && <SecondaryButton label="Remove the link name" onClick={() => void rename(null)} />}
          <SecondaryButton label="Turn off the public page" onClick={() => void turn(false)} />
        </>
        : <PrimaryButton label="Turn on the public page" onClick={() => void turn(true)} {...blocked(busy && 'Turning the page on…')} />)}
      <p role="status" className="meta">{notice}</p>
    </li>
  )
}
