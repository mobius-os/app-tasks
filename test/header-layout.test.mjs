import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const source = readFileSync(new URL('../index.jsx', import.meta.url), 'utf8')

test('header and content come from the kit, so they share one column', () => {
  assert.match(source, /<AppShell[\s\S]*header=\{\(\s*<AppHeader/)
  assert.match(source, /<ContentContainer>/)
  assert.doesNotMatch(source, /max-width(?!: none)|\.tk-header/)
  assert.doesNotMatch(source, /<List\b[^>]*\binset\b/, 'lists are plain rows, not a box')
})
