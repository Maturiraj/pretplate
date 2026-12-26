import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const FILES = ['app/pretplata/page.js', 'app/pro/page.js', 'app/uspjeh/page.js', 'lib/ab/paywallVariant.js', 'components/shared/UpgradePrompt.jsx']

// Tvrdnje iza kojih ne stoji ni usluga ni podatak. Vraćaju se tek kad postanu istinite.
it.each(FILES)('%s ne sadrži nepotvrđene tvrdnje', file => {
  expect(readFileSync(file, 'utf8')).not.toMatch(
    /pravi nastavnici|prosjek aktivnih|poruka\/dan\)|priority ai|email support|prioritetna podrška|BiH podrška/i
  )
})
