import { act, cleanup, render, screen } from '@testing-library/react'
import type { ModalProps } from 'antd'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const captured = vi.hoisted(() => ({
  modalProps: [] as Array<ModalProps & { children?: ReactNode }>,
  element: null as ReactNode
}))

const backupMock = vi.hoisted(() => vi.fn<() => Promise<void>>())

vi.mock('@renderer/services/BackupService', () => ({ backup: backupMock }))
vi.mock('@renderer/store', () => ({
  default: { getState: () => ({ settings: { skipBackupFile: false } }) }
}))
vi.mock('@renderer/i18n/label', () => ({ getBackupProgressLabel: (key: string) => key }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('../../TopView', () => ({
  TopView: {
    show: (element: ReactNode) => {
      captured.element = element
    },
    hide: vi.fn()
  }
}))
vi.mock('antd', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    Modal: (props: ModalProps & { children?: ReactNode }) => {
      captured.modalProps.push(props)
      return <div>{props.children}</div>
    }
  }
})

import { backupProgressStore } from '@renderer/services/BackupProgressStore'

import BackupPopup from '../BackupPopup'

const lastProps = () => captured.modalProps.at(-1) as ModalProps

const renderPopup = () => {
  void BackupPopup.show()
  render(<>{captured.element}</>)
}

describe('BackupPopup', () => {
  beforeEach(() => {
    captured.modalProps.length = 0
    captured.element = null
    backupMock.mockReset()
    backupProgressStore.reset()
    vi.stubGlobal('electron', {
      ipcRenderer: { on: vi.fn(() => vi.fn()) }
    })
  })

  afterEach(() => {
    cleanup()
    backupProgressStore.reset()
  })

  it('stays dismissible before a backup starts', () => {
    renderPopup()

    expect(lastProps().closable).toBe(true)
    expect(lastProps().keyboard).toBe(true)
    expect(lastProps().maskClosable).toBe(true)
    expect(lastProps().okButtonProps).toEqual({ disabled: false })
  })

  it('can be dismissed while running, keeps the run active and reopens with progress', async () => {
    let resolveBackup: (() => void) | undefined
    backupMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveBackup = () => resolve()
        })
    )

    renderPopup()
    const onOk = lastProps().onOk

    await act(async () => {
      void onOk?.({} as never)
    })

    expect(backupMock).toHaveBeenCalledTimes(1)
    expect(lastProps().open).toBe(true)
    expect(lastProps().okButtonProps).toEqual({ disabled: true })
    expect(backupProgressStore.getSnapshot().running).toBe(true)

    // Dismissing only hides the popup; the run keeps going.
    act(() => {
      lastProps().onCancel?.({} as never)
    })
    expect(lastProps().open).toBe(false)
    expect(backupProgressStore.getSnapshot().running).toBe(true)

    // Progress keeps arriving while dismissed.
    act(() => {
      backupProgressStore.update({ stage: 'copying_files', progress: 37, total: 100 })
    })

    // Reopening shows the live progress and still cannot start another run.
    cleanup()
    renderPopup()
    expect(lastProps().open).toBe(true)
    expect(lastProps().okButtonProps).toEqual({ disabled: true })
    expect(screen.getByText('backup.progress.copying_files')).toBeInTheDocument()

    await act(async () => {
      resolveBackup?.()
    })

    expect(backupProgressStore.getSnapshot().running).toBe(false)
    expect(lastProps().open).toBe(false)
  })

  it('stays open when a run owned by another entry point ends', () => {
    act(() => {
      backupProgressStore.start('local')
    })

    renderPopup()
    expect(lastProps().open).toBe(true)

    act(() => {
      backupProgressStore.finish()
    })

    expect(lastProps().open).toBe(true)
  })

  it('shows only its own failure', () => {
    act(() => {
      backupProgressStore.start('local')
      backupProgressStore.finish('local failure')
    })
    renderPopup()
    expect(screen.queryByText('local failure')).not.toBeInTheDocument()
  })
})
