import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

// Standard i Pro uključuju sve predmete.
it.each([
  'app/pro/page.js', 'app/pretplata/page.js', 'app/uspjeh/page.js',
  'lib/entitlements.js', 'lib/ab/paywallVariant.js', 'components/shared/UpgradePrompt.jsx',
])('%s ne ograničava plan na dio predmeta', file => {
  expect(readFileSync(file, 'utf8')).not.toMatch(/\d+ predmeta|predmeta? po izboru/i)
})
