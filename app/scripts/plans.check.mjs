// Story 8.1: formatPrice rows. `npm run check:plans`.
import assert from 'node:assert/strict'
import { formatPrice } from '../src/domain/format.ts'

assert.equal(formatPrice(500000, 'NPR'), 'Rs 5,000')
assert.equal(formatPrice(15000000, 'NPR'), 'Rs 1,50,000')
assert.equal(formatPrice(500050, 'NPR'), 'Rs 5,000.50')
assert.equal(formatPrice(500005, 'NPR'), 'Rs 5,000.05')
assert.equal(formatPrice(99900, 'NPR'), 'Rs 999')
assert.equal(formatPrice(100000, 'NPR'), 'Rs 1,000')
assert.equal(formatPrice(1000000000, 'NPR'), 'Rs 1,00,00,000')
assert.equal(formatPrice(500000, 'USD'), 'USD 5,000')
assert.equal(formatPrice(150000000, 'USD'), 'USD 1,500,000')
console.log('ok')
