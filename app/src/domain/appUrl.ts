import { appUrlEnv } from './env'

// The one place links are built from: VITE_APP_URL if set, else this page's origin.
export function appUrl(): string {
  return (appUrlEnv || location.origin).replace(/\/+$/, '')
}

export function callbackUrl(): string {
  return appUrl() + '/auth/callback'
}

/** The link that opens a co-organiser invite. */
export function inviteUrl(token: string): string {
  return `${appUrl()}/invite/${token}`
}

/** The Overlay link: the key only, never a Season or Match id, so it never changes with the On-air Match. */
export function overlayUrl(key: string): string {
  return `${appUrl()}/overlay/${key}`
}

/** The public tournament page for fans: the key only. */
export function publicPageUrl(key: string): string {
  return `${appUrl()}/f/${key}`
}
