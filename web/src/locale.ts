import { useSyncExternalStore } from 'react'

export type Locale = 'zh-CN' | 'en'

declare global {
  interface Window {
    desktopLocale?: { get(): Locale; set(lang: Locale): boolean }
  }
}

const key = 'cuetori.ui.locale'
const listeners = new Set<() => void>()

function readLocale(): Locale {
  if (typeof window === 'undefined') return 'zh-CN'
  try {
    const saved = window.desktopLocale ? window.desktopLocale.get() : window.localStorage?.getItem(key)
    if (saved === 'en') return 'en'
  } catch (error) {
    console.warn('locale.read', error)
  }
  return 'zh-CN'
}

let locale = readLocale()
if (typeof document !== 'undefined' && document.documentElement) document.documentElement.lang = locale

export function getLocale(): Locale { return locale }

export function setLocale(lang: Locale): void {
  if (lang === locale || (lang !== 'zh-CN' && lang !== 'en')) return
  try {
    if (window.desktopLocale) {
      if (!window.desktopLocale.set(lang)) console.warn('locale.save')
    } else window.localStorage.setItem(key, lang)
  } catch (error) {
    console.warn('locale.save', error)
  }
  locale = lang
  document.documentElement.lang = lang
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useLocale(): Locale {
  return useSyncExternalStore(subscribe, getLocale, getLocale)
}

export function t(zh: string, en: string): string {
  return locale === 'en' ? en : zh
}
