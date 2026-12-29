/**
 * Device-local tray/hardware settings win over a stale old-version backup.
 *
 * Contract: `tray`, `trayOnClose`, `launchToTray` and
 * `disableHardwareAcceleration` live only in Main's native config
 * (`config.json`); the settings page renders that snapshot. A backup
 * persisted at version 234 still carries renderer copies of the four keys.
 * On migration past 234 those copies must be dropped outright: after the
 * relaunch they are strictly absent from Redux runtime state and from the
 * re-persisted wire (the same value retained is still a failure), Main's
 * current values are untouched, every other preference survives, and the
 * real tray linkage keeps working on the Main snapshot.
 *
 * Non-coverage: no real L3 backup/restore drive (the injected v234 wire is
 * the rehydrate input a restore presents), no hardware-acceleration
 * relaunch (confirming the switch relaunches the app; the row is only
 * asserted), no OS login item, no OS tray-icon existence (platforms
 * differ; Main keys + real switches are the evidence).
 */
import * as fs from 'fs'
import * as path from 'path'

import type { Page } from '@playwright/test'

import { expect, getUserDataDir, test } from '../../fixtures/electron.fixture'
import { closeElectronWithExactCleanup } from '../../utils/electron-cleanup'
import { findProcessesByUserDataDir, terminateProcessesByUserDataDir } from '../../utils/process-cleanup'
import { relaunchSameProfile } from '../../utils/restart-electron-profile'
import { waitForAppReady } from '../../utils/wait-helpers'

const KEYS = ['tray', 'trayOnClose', 'launchToTray', 'disableHardwareAcceleration'] as const
type Four = Record<(typeof KEYS)[number], boolean>

/** This device's Main values before the conflict. */
const LOCAL: Four = { tray: true, trayOnClose: true, launchToTray: false, disableHardwareAcceleration: true }
/** Opposite values carried by the injected v234 backup wire. */
const OLD: Four = { tray: false, trayOnClose: false, launchToTray: true, disableHardwareAcceleration: false }
/** Unrelated preferences: local defaults, old-backup values after injection. */
const CANARY = 'disableImageCompression'
const CANARY2 = 'fontSize'

const LABELS: Record<string, RegExp> = {
  tray: /显示托盘图标|顯示系統匣圖示|Show Tray Icon/,
  trayOnClose: /关闭时最小化到托盘|關閉時最小化到系統匣|Minimize to Tray on Close/,
  launchToTray: /启动时最小化到托盘|啟動時最小化到系統匣|Minimize to Tray on Launch/,
  disableHardwareAcceleration: /禁用硬件加速|停用硬體加速|Disable Hardware Acceleration/
}

/**
 * Switch in the settings row with this label.
 * Climb to the nearest ancestor that actually contains a switch instead
 * of a fixed `..`: a label row may wrap its text (e.g. a span plus an
 * info tooltip) one level deeper than a bare title, so the parent of
 * the label text is not reliably the row.
 */
const switchFor = (page: Page, key: string) =>
  page
    .getByTestId('settings-page')
    .getByText(LABELS[key])
    .first()
    .locator(
      'xpath=ancestor::*[.//button[@role="switch"] or contains(concat(" ", normalize-space(@class), " "), " ant-switch ")][1]'
    )
    .locator('button[role="switch"], .ant-switch')
    .first()

async function expectSwitch(page: Page, key: string, checked: boolean): Promise<void> {
  await expect(switchFor(page, key)).toHaveAttribute('aria-checked', String(checked), { timeout: 15000 })
}

async function expectGeneral(page: Page, expected: Four): Promise<void> {
  await page.evaluate(() => {
    ;(window as any).navigate('/settings/general')
  })
  await expect(page.getByTestId('settings-page')).toBeVisible({ timeout: 15000 })
  for (const key of KEYS) await expectSwitch(page, key, expected[key])
}

/** Main native config of this disposable profile only (fixture-owned path). */
const readMain = (userDataDir: string): Record<string, unknown> => {
  const file = path.join(userDataDir, 'config.json')
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>) : {}
}

async function expectMain(userDataDir: string, expected: Four): Promise<void> {
  for (const key of KEYS) {
    await expect.poll(() => readMain(userDataDir)[key], { timeout: 15000 }).toBe(expected[key])
  }
}

/**
 * After migration the four keys are strictly absent — in Redux runtime
 * state and in the re-persisted wire (now version >= 235) — while both
 * unrelated preferences keep the values injected from the old wire.
 */
async function expectReconciled(page: Page): Promise<void> {
  await page.waitForFunction(
    (keys: string[]) => {
      const s = (window as any).store?.getState()?.settings
      return (
        s &&
        keys.every((k) => !(k in s)) &&
        s.disableImageCompression === true &&
        typeof s.fontSize === 'number' &&
        s.fontSize !== 14
      )
    },
    [...KEYS],
    { timeout: 60000 }
  )
  await page.waitForFunction(
    ({ keys }: { keys: string[] }) => {
      try {
        const outer = JSON.parse(localStorage.getItem('persist:cherry-studio') as string)
        const wire = JSON.parse(outer.settings) as Record<string, unknown>
        const persist = JSON.parse(outer._persist) as Record<string, unknown>
        return (
          typeof persist.version === 'number' &&
          persist.version >= 235 &&
          keys.every((k) => !(k in wire)) &&
          wire.disableImageCompression === true &&
          typeof wire.fontSize === 'number' &&
          wire.fontSize !== 14
        )
      } catch {
        return false
      }
    },
    { keys: [...KEYS] },
    { timeout: 60000 }
  )
  const present = await page.evaluate(
    (keys: string[]) => {
      const s = (window as any).store.getState().settings as Record<string, unknown>
      const outer = JSON.parse(localStorage.getItem('persist:cherry-studio') as string)
      const wire = JSON.parse(outer.settings) as Record<string, unknown>
      return [...keys.filter((k) => k in s), ...keys.filter((k) => k in wire)]
    },
    [...KEYS]
  )
  expect(present, 'four legacy keys must be absent from Redux and from the persisted wire').toEqual([])
}

test.describe('Tray/hardware settings: device-local Main values win over v234 backup copies', () => {
  test.setTimeout(300000)

  test('v234 opposite wire is dropped on migration; Main values and other preferences survive', async ({
    electronApp,
    mainWindow,
    mockPort,
    userDataDir,
    ownedTmpRoot
  }) => {
    let relaunched: Awaited<ReturnType<typeof relaunchSameProfile>> | null = null
    try {
      const expected: Four = { ...LOCAL }

      await test.step('initialize this device native values, verify Main + settings page', async () => {
        // Device-local initialization through the landed native-config API
        // (also aligns the harness hidden-launch seed for launchToTray).
        await mainWindow.evaluate(async () => {
          const update = (key: string, value: boolean) => (window as any).api.nativeConfig.update({ key, value })
          await update('launchToTray', false)
          await update('tray', true)
          await update('trayOnClose', true)
          await update('disableHardwareAcceleration', true)
        })
        await expectMain(userDataDir, expected)
        await expectGeneral(mainWindow, expected)
      })

      const mainBefore = readMain(userDataDir)
      for (const key of KEYS) expect(mainBefore[key]).toBe(LOCAL[key])

      await test.step('inject opposite values at persist version 234 (stale backup wire)', async () => {
        const pre = (await mainWindow.evaluate(
          async ({ oldValues, canary, canary2 }: any) => {
            // Pause the live persist writer first (same guard as the
            // removed-capabilities spec) so it cannot overwrite the wire.
            ;(window as any).store.dispatch({ type: 'persist/PAUSE' })
            await new Promise((resolve) => setTimeout(resolve, 500))
            const outer = JSON.parse(localStorage.getItem('persist:cherry-studio') as string)
            const wire = JSON.parse(outer.settings) as Record<string, any>
            const before = {
              present: Object.keys(oldValues).filter((k) => k in wire),
              [canary]: wire[canary],
              [canary2]: wire[canary2]
            }
            for (const key of Object.keys(oldValues)) wire[key] = oldValues[key]
            wire[canary] = true
            wire[canary2] = 19
            outer.settings = JSON.stringify(wire)
            const persist = JSON.parse(outer._persist) as Record<string, any>
            persist.version = 234
            outer._persist = JSON.stringify(persist)
            localStorage.setItem('persist:cherry-studio', JSON.stringify(outer))
            const check = JSON.parse(localStorage.getItem('persist:cherry-studio') as string)
            const checkWire = JSON.parse(check.settings) as Record<string, any>
            if (JSON.parse(check._persist).version !== 234) throw new Error('v234 readback mismatch')
            for (const key of Object.keys(oldValues)) {
              if (checkWire[key] !== oldValues[key]) throw new Error(`injected ${key} readback mismatch`)
            }
            if (checkWire[canary] !== true || checkWire[canary2] !== 19) throw new Error('canary readback mismatch')
            return before
          },
          { oldValues: OLD, canary: CANARY, canary2: CANARY2 }
        )) as Record<string, unknown>
        // Local canaries really differ from the injected old values.
        expect(pre[CANARY]).toBe(false)
        expect(pre[CANARY2]).not.toBe(19)
        expect(typeof pre[CANARY2]).toBe('number')
      })

      await test.step('relaunch same profile: four keys absent, canaries kept, Main + page follow local', async () => {
        await closeElectronWithExactCleanup(userDataDir, {
          close: () => electronApp.close(),
          findExactProcesses: findProcessesByUserDataDir,
          terminateExactProcesses: (profileDir) => terminateProcessesByUserDataDir(profileDir, null)
        })
        await new Promise((resolve) => setTimeout(resolve, 2000))
        relaunched = await relaunchSameProfile({ userDataDir, ownedTmpRoot, mockPort })
        const page = relaunched.page
        await page.waitForFunction(() => (window as any).store?.getState()?._persist?.rehydrated === true, undefined, {
          timeout: 60000
        })
        await expectReconciled(page)
        await expectGeneral(page, expected)
        await expectMain(userDataDir, expected)
      })

      await test.step('real tray linkage on the Main snapshot, then renderer reload stays consistent', async () => {
        const page = relaunched!.page
        await expectGeneral(page, expected)

        // Launch-to-tray on (tray already on): only that key moves.
        await switchFor(page, 'launchToTray').click()
        expected.launchToTray = true
        await expectGeneral(page, expected)
        await expectMain(userDataDir, expected)

        // Tray off cascades both children off — in Main, hence in the page.
        await switchFor(page, 'tray').click()
        expected.tray = false
        expected.trayOnClose = false
        expected.launchToTray = false
        await expectGeneral(page, expected)
        await expectMain(userDataDir, expected)

        await page.reload()
        await waitForAppReady(page)
        await page.waitForFunction(() => (window as any).store?.getState()?._persist?.rehydrated === true, undefined, {
          timeout: 60000
        })
        await expectReconciled(page)
        await expectGeneral(page, expected)
        await expectMain(userDataDir, expected)
      })
    } finally {
      if (relaunched) {
        await closeElectronWithExactCleanup(getUserDataDir(), {
          close: () => relaunched!.app.close(),
          findExactProcesses: findProcessesByUserDataDir,
          terminateExactProcesses: (profileDir) => terminateProcessesByUserDataDir(profileDir, null)
        }).catch(() => {})
        relaunched = null
      }
    }
  })
})
