import { useCallback, useEffect, useRef, useState } from 'react'
import { Problem } from '../auth/Screen'
import { Sheet } from '../../ui/Sheet'
import { PrimaryButton, SecondaryButton } from '../../ui/Button'

type Matrix = { n: number; dark: (r: number, c: number) => boolean }

// The library loads only here, when a QR sheet opens, so it stays out of the entry and Settings chunks.
async function matrixFor(link: string): Promise<Matrix> {
  const { default: qr } = await import('qrcode-generator')
  const q = qr(0, 'M')
  q.addData(link)
  q.make()
  return { n: q.getModuleCount(), dark: (r, c) => q.isDark(r, c) }
}

/** Black modules on white with a 4-module quiet zone, filling a size×size square at (x, y). Always black on white: scanners need it. */
function paint(ctx: CanvasRenderingContext2D, m: Matrix, x: number, y: number, size: number) {
  const cell = size / (m.n + 8)
  ctx.fillStyle = 'white'
  ctx.fillRect(x, y, size, size)
  ctx.fillStyle = 'black'
  for (let r = 0; r < m.n; r++) for (let c = 0; c < m.n; c++) {
    if (m.dark(r, c)) ctx.fillRect(Math.round(x + (c + 4) * cell), Math.round(y + (r + 4) * cell), Math.ceil(cell), Math.ceil(cell))
  }
}

async function download(m: Matrix, name: string, link: string, caption: string) {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 1080
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = 'white'
  ctx.fillRect(0, 0, 1080, 1080)
  ctx.fillStyle = 'black'
  ctx.textAlign = 'center'
  // A long name gets smaller type (down to 32px) rather than squeezed letters.
  let px = 56
  do ctx.font = `bold ${px}px sans-serif`
  while (ctx.measureText(name).width > 980 && (px -= 4) >= 32)
  ctx.fillText(name, 540, 90, 980)
  paint(ctx, m, 140, 130, 800)
  ctx.font = '48px sans-serif'
  ctx.fillText(caption, 540, 990)
  ctx.font = '30px sans-serif'
  ctx.fillText(link, 540, 1040, 1000)
  const png = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'))
  if (!png) throw new Error('no image')
  // Phones (and iOS, where a download link may just open the image) get the share sheet, as Graphics do; else a download.
  const file = new File([png], 'public-page-qr.png', { type: 'image/png' })
  let share = false
  try {
    share = !!navigator.canShare?.({ files: [file] })
  } catch {
    // canShare can throw for files: download instead.
  }
  if (share) return void (await navigator.share({ files: [file], title: name }).catch(() => undefined))
  const href = URL.createObjectURL(png)
  const a = document.createElement('a')
  a.href = href
  a.download = 'public-page-qr.png'
  a.click()
  setTimeout(() => URL.revokeObjectURL(href), 10000)
}

/** A link as a QR code to scan from a poster or the stream, with a PNG to download: the public page's unless title and caption say otherwise. */
export function PublicQr({ open, name, link, onClose, title = 'Public page QR code', caption = 'Scan to follow live' }: {
  open: boolean; name: string; link: string; onClose: () => void; title?: string; caption?: string
}) {
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const fail = useCallback(() => setFailed(true), [])
  return (
    <Sheet open={open} title={title} onClose={onClose}>
      {({ close }) => <>
        {open && <QrBody key={attempt} name={name} link={link} onFail={fail} />}
        <Problem text={failed ? "The QR code couldn't be made. Check the signal and try again." : null} />
        <div className="ui-sheet-actions">
          {failed ? <PrimaryButton label="Try loading the QR code again" onClick={() => (setFailed(false), setAttempt((n) => n + 1))} />
            : <PrimaryButton label="Download the QR code" onClick={() => void matrixFor(link).then((m) => download(m, name, link, caption)).catch(fail)} />}
          <SecondaryButton label="Close the QR code" onClick={close} />
        </div>
      </>}
    </Sheet>
  )
}

function QrBody({ name, link, onFail }: { name: string; link: string; onFail: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    let live = true
    void matrixFor(link).then((m) => {
      const el = canvas.current
      if (!live || !el) return
      el.width = el.height = 560
      paint(el.getContext('2d')!, m, 0, 0, 560)
    }, () => live && onFail())
    return () => {
      live = false
    }
  }, [link, onFail])
  return <>
    <p className="body-strong">{name}</p>
    <canvas ref={canvas} role="img" aria-label={`QR code for ${link}`} style={{ width: 280, height: 280, maxWidth: '100%', background: 'white' }} />
    <p className="meta" style={{ overflowWrap: 'anywhere' }}>{link}</p>
  </>
}
