import { useSyncExternalStore } from 'react'

// Nepali for the Scorer and Team-manager pages (FT-4). One English -> Nepali dictionary (lang.ne.ts, loaded only
// when this device reads Nepali); the key is the English text itself, so a missing entry just shows English.
// It sits beside ui, domain and features, which all import it, so it imports none of them.
export type Lang = 'en' | 'ne'
const KEY = 'tsl-lang'

let ne: Record<string, string> = {}
let loaded = false
let version = 0
const listeners = new Set<() => void>()
const bump = () => (version++, listeners.forEach((l) => l()))

function read(): Lang {
  try {
    const kept = localStorage.getItem(KEY)
    if (kept === 'ne' || kept === 'en') return kept
  } catch {
    // Storage blocked: follow the browser.
  }
  return navigator.language?.toLowerCase().startsWith('ne') ? 'ne' : 'en'
}
let lang = read()
// A failed download (offline before the app was saved on the phone) shows English and tries again when the signal is back.
let loading = false
function load() {
  if (lang !== 'ne' || loaded || loading) return
  loading = true
  import('./lang.ne').then((m) => ((ne = m.ne), (loaded = true), bump()), () => window.addEventListener('online', load, { once: true }))
    .finally(() => (loading = false))
}
load()

export const getLang = (): Lang => lang
export function setLang(next: Lang) {
  if (next === lang) return
  lang = next
  try {
    localStorage.setItem(KEY, next)
  } catch {
    // The choice then lasts until the page closes.
  }
  load()
  bump()
}
/** The language, re-rendering the caller when it changes (or its dictionary arrives). */
export function useLang(): Lang {
  useSyncExternalStore((l) => (listeners.add(l), () => void listeners.delete(l)), () => version)
  return lang
}

/** The text in this device's language, with each {name} filled from vars. */
// Only the Scorer and Team-manager pages read Nepali; Organiser screens share some pieces and stay English.
const nepaliHere = () => /^\/(score|register)(\/|$)/.test(location.pathname)

/** The language the current page shows: Nepali only once its words are here, and only on the pages that have them. */
export const shownLang = (): Lang => (lang === 'ne' && loaded && nepaliHere() ? 'ne' : 'en')

export function t(en: string, vars?: Record<string, string | number>): string {
  const text = shownLang() === 'ne' ? ne[en] ?? en : en
  return vars ? text.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m)) : text
}
