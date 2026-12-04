import { useEffect } from 'react'
import { setLang, shownLang, useLang } from '../lang'
import './components.css'

/** A Secondary link-button that switches this device between English and Nepali; while it shows, <html lang> follows the language. */
export function LangToggle() {
  const lang = useLang()
  // <html lang> says what is shown: English until the Nepali words have arrived.
  const shown = shownLang()
  useEffect(() => {
    document.documentElement.lang = shown
    return () => void (document.documentElement.lang = 'en')
  }, [shown])
  return (
    <button type="button" className="ui-button ui-secondary lang-toggle" lang={lang === 'ne' ? 'en' : 'ne'} onClick={() => setLang(lang === 'ne' ? 'en' : 'ne')}>
      {lang === 'ne' ? 'Read in English' : 'नेपालीमा पढ्नुहोस्'}
    </button>
  )
}
