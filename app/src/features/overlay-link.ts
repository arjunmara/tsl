import { overlayUrl } from '../domain/appUrl'

/** Copies the Overlay link and returns the notice to show; when the clipboard is blocked the notice carries the link as text. */
export async function copyOverlayLink(key: string): Promise<string> {
  const url = overlayUrl(key)
  try {
    await navigator.clipboard.writeText(url)
    return "Copied. Paste it into OBS or PRISM's web widget."
  } catch {
    return `Copy this link into OBS or PRISM's web widget: ${url}`
  }
}
