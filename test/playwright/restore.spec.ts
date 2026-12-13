import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createFixtures, fakeTurn } from '@dsh-remote/testkit'
import { expect, test } from '@playwright/test'
import { appAvailable, startE2EHost } from './dsh-fixture.ts'

test('keeps the same mirrored history across a DSH host restart', async () => {
  test.skip(!appAvailable(), 'requires the official DSH Desktop app and Chrome on macOS')
  // Start the 100-event window mid-turn. The last title cites a prompt
  // whose original remote sequence number lies outside the local log.
  const fixtures = createFixtures('playwright-host')
  const session = fixtures.sessions.find(row => row.sessionId === 'session-alpha')!
  const time = Date.parse(session.createdAt)
  session.events = Array.from({ length: 17 }, (_, index) =>
    fakeTurn(index * 6, time + index * 10, index + 1, `prompt ${index}`, `reply ${index}`)).flat()
  session.events.push({
    seq: 102, time: time + 170, type: 'session/title',
    data: { title: 'Restored history', source: { kind: 'fallback' }, messageSeqs: [97] },
  }, {
    seq: 103, time: time + 171, type: 'session-log-deepseek/delivery-accepted',
    data: { sessionId: session.sessionId, sessionFormatVersion: 4, throughSeq: 102 },
  })
  const pending = fakeTurn(104, time + 180, 18, 'pending prompt', 'reply while offline')
  session.events.push(...pending.slice(0, 3))
  const host = await startE2EHost({ fixtures, mirrorMaxEvents: 100 })
  const { page } = host
  const mirrorId = () => JSON.parse(readFileSync(join(host.home, 'remote', 'mirrors.json'), 'utf8'))
    .sessions['playwright-host:session-alpha']?.localSessionId
  async function openHistory() {
    const workspace = page.getByRole('treeitem', { name: /Playwright Remote · Alpha/ })
    await expect(async () => {
      for (const name of ['Continue', 'Open sidebar', 'Close']) {
        const button = page.getByRole('button', { name, exact: true })
        if (await button.isVisible()) await button.click({ timeout: 2_000 })
      }
      await expect(workspace).toBeVisible({ timeout: 2_000 })
      if (await workspace.getAttribute('aria-expanded') !== 'true') await workspace.click({ timeout: 2_000 })
      await expect(workspace).toHaveAttribute('aria-expanded', 'true', { timeout: 2_000 })
    }).toPass({ timeout: 30_000 })
    await page.getByRole('treeitem', { name: /Restored history/ }).click({ timeout: 15_000 })
    await expect(page.getByText('reply 16', { exact: true })).toBeVisible({ timeout: 15_000 })
  }
  try {
    await openHistory()
    const id = mirrorId()
    expect(id).toBeTruthy()
    await page.goto(await host.restart(() => session.events.push(...pending.slice(3))), { waitUntil: 'domcontentloaded' })
    await openHistory()
    // The first render can be the cold, local log before the SSH reconnect.
    // Wait for the reply on the same, already open page.
    const reply = page.getByText('reply while offline', { exact: true })
    await expect(reply).toBeVisible({ timeout: 20_000 })
    // Validate the newly persisted continuation by reopening it again.
    await page.goto(await host.restart(), { waitUntil: 'domcontentloaded' })
    await openHistory()
    await expect(reply).toBeVisible({ timeout: 20_000 })
    expect(mirrorId()).toBe(id)
    expect(readFileSync(host.logPath, 'utf8')).not.toMatch(/could not sync session|mirror sync for .* failed|could not seed mirror/)
    expect(host.fake.createRequests).toHaveLength(0)
  } finally {
    await host.close()
  }
})
