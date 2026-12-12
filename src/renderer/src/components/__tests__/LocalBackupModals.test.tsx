import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import type { ModalProps } from 'antd'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const captured = vi.hoisted(() => ({
  modalProps: [] as Array<ModalProps & { children?: ReactNode }>
}))

const backupToLocalMock = vi.hoisted(() => vi.fn<() => Promise<unknown>>())

vi.mock('@renderer/services/BackupService', () => ({ backupToLocal: backupToLocalMock }))
vi.mock('@renderer/i18n/label', () => ({ getBackupProgressLabel: (key: string) => key }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('antd', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    Modal: (props: ModalProps & { children?: ReactNode }) => {
      captured.modalProps.push(props)
      return (
        <div>
          {props.footer as ReactNode}
          {props.children}
        </div>
      )
    }
  }
})

import { backupProgressStore } from '@renderer/services/BackupProgressStore'

import { LocalBackupModal, useLocalBackupModal } from '../LocalBackupModals'

const lastProps = () => captured.modalProps.at(-1) as ModalProps

const renderModal = (backuping: boolean, props: { handleCancel?: () => void } = {}) =>
  render(
    <LocalBackupModal
      isModalVisible
      handleBackup={vi.fn()}
      handleCancel={props.handleCancel ?? vi.fn()}
      backuping={backuping}
      customFileName="backup.zip"
      setCustomFileName={vi.fn()}
    />
  )

describe('LocalBackupModal', () => {
  beforeEach(() => {
    captured.modalProps.length = 0
    backupToLocalMock.mockReset()
    backupProgressStore.reset()
  })

  afterEach(() => {
    cleanup()
    backupProgressStore.reset()
  })

  it('is dismissible with an enabled hide button when no backup is running', () => {
    renderModal(false)

    expect(lastProps().closable).toBe(true)
    expect(lastProps().keyboard).toBe(true)
    expect(lastProps().maskClosable).toBe(true)
    expect(screen.getByText('common.cancel').closest('button')).toBeEnabled()
    expect(screen.queryByText('settings.data.local.backup.modal.background_hint')).not.toBeInTheDocument()
  })

  it('stays dismissible while the backup runs and explains it continues in the background', () => {
    const handleCancel = vi.fn()
    renderModal(true, { handleCancel })

    expect(lastProps().closable).toBe(true)
    expect(lastProps().keyboard).toBe(true)
    expect(lastProps().maskClosable).toBe(true)
    expect(screen.getByText('backup.progress.hide').closest('button')).toBeEnabled()
    expect(screen.getByText('settings.data.local.backup.modal.background_hint')).toBeInTheDocument()

    fireEvent.click(screen.getByText('backup.progress.hide'))
    expect(handleCancel).toHaveBeenCalledTimes(1)
  })

  it('shows the current progress when the modal is shown again', () => {
    act(() => {
      backupProgressStore.start('local')
      backupProgressStore.update({ stage: 'copying_files', progress: 42, total: 100 })
    })

    renderModal(true)

    expect(screen.getByText('backup.progress.copying_files')).toBeInTheDocument()
  })

  it('shows the failure of its own run but not one owned by another entry point', () => {
    act(() => {
      backupProgressStore.start('popup')
      backupProgressStore.finish('popup failure')
    })
    renderModal(false)
    expect(screen.queryByText('popup failure')).not.toBeInTheDocument()

    act(() => {
      backupProgressStore.start('local')
      backupProgressStore.finish('local failure')
    })
    cleanup()
    renderModal(false)
    expect(screen.getByText('local failure')).toBeInTheDocument()
  })
})

describe('useLocalBackupModal', () => {
  beforeEach(() => {
    backupToLocalMock.mockReset()
    backupProgressStore.reset()
    vi.stubGlobal('api', {
      system: {
        getDeviceType: vi.fn(async () => 'desktop'),
        getHostname: vi.fn(async () => 'host')
      }
    })
  })

  afterEach(() => {
    cleanup()
    backupProgressStore.reset()
  })

  it('keeps the backup running after the modal is dismissed and reopens with its status', async () => {
    let resolveBackup: ((value: unknown) => void) | undefined
    backupToLocalMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveBackup = resolve
        })
    )

    const { result } = renderHook(() => useLocalBackupModal('/tmp/backups'))

    await act(async () => {
      await result.current.showBackupModal()
    })
    expect(result.current.isModalVisible).toBe(true)

    act(() => {
      void result.current.handleBackup()
    })
    expect(result.current.backuping).toBe(true)

    act(() => {
      result.current.handleCancel()
    })
    expect(result.current.isModalVisible).toBe(false)
    // The run is still active in the background.
    expect(result.current.backuping).toBe(true)

    act(() => {
      backupProgressStore.update({ stage: 'compressing', progress: 80, total: 100 })
    })
    await act(async () => {
      await result.current.showBackupModal()
    })
    expect(result.current.isModalVisible).toBe(true)
    expect(result.current.backuping).toBe(true)

    await act(async () => {
      resolveBackup?.(true)
    })
    expect(result.current.backuping).toBe(false)
    expect(result.current.isModalVisible).toBe(false)
  })

  it('cannot start a second manual backup after the modal is reopened', async () => {
    backupToLocalMock.mockImplementation(() => new Promise(() => {}))

    const { result } = renderHook(() => useLocalBackupModal('/tmp/backups'))

    await act(async () => {
      await result.current.showBackupModal()
    })

    act(() => {
      void result.current.handleBackup()
    })
    act(() => {
      result.current.handleCancel()
      void result.current.handleBackup()
    })

    expect(backupToLocalMock).toHaveBeenCalledTimes(1)
  })

  it('stays open when a run owned by another entry point ends', async () => {
    act(() => {
      backupProgressStore.start('popup')
    })

    const { result } = renderHook(() => useLocalBackupModal('/tmp/backups'))

    await act(async () => {
      await result.current.showBackupModal()
    })
    expect(result.current.isModalVisible).toBe(true)

    await act(async () => {
      backupProgressStore.finish()
    })

    expect(result.current.isModalVisible).toBe(true)
    expect(result.current.backuping).toBe(false)
  })
})
