import { loggerService } from '@logger'
import { useBackupProgress } from '@renderer/hooks/useBackupProgress'
import { getBackupProgressLabel } from '@renderer/i18n/label'
import { backupProgressStore } from '@renderer/services/BackupProgressStore'
import { backup } from '@renderer/services/BackupService'
import store from '@renderer/store'
import { Modal, Progress } from 'antd'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { TopView } from '../TopView'

const logger = loggerService.withContext('BackupPopup')

interface Props {
  resolve: (data: any) => void
}

const PopupContainer: React.FC<Props> = ({ resolve }) => {
  const [open, setOpen] = useState(true)
  const progress = useBackupProgress()
  const { t } = useTranslation()
  const skipBackupFile = store.getState().settings.skipBackupFile

  // Close this popup only for the run it started; another entry point's run
  // must not close a popup that never started anything.
  const observedRun = useRef(false)
  useEffect(() => {
    if (progress.running) {
      if (progress.source === 'popup') observedRun.current = true
      return
    }
    if (!observedRun.current) return
    observedRun.current = false
    if (!progress.error) setOpen(false)
  }, [progress.running, progress.source, progress.error])

  const onOk = async () => {
    // The run lives in the shared store, so a dismissed-then-reopened popup
    // cannot start a second manual backup.
    if (!backupProgressStore.start('popup')) return

    observedRun.current = true
    logger.debug(`skipBackupFile: ${skipBackupFile}`)
    try {
      await backup(skipBackupFile)
      setOpen(false)
      backupProgressStore.finish()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logger.error('Backup failed:', error as Error)
      backupProgressStore.finish(message)
    }
  }

  // Dismissing only closes this view; the backup keeps running in the store.
  const onCancel = () => {
    setOpen(false)
  }

  const onClose = () => {
    resolve({})
  }

  const progressData = progress.data

  const getProgressText = () => {
    if (!progressData) return ''

    if (progressData.stage === 'copying_files') {
      return t('backup.progress.copying_files', {
        progress: Math.floor(progressData.progress)
      })
    }
    return getBackupProgressLabel(progressData.stage)
  }

  BackupPopup.hide = onCancel

  const isRunning = progress.running

  return (
    <Modal
      title={t('backup.title')}
      open={open}
      onOk={onOk}
      onCancel={onCancel}
      afterClose={onClose}
      okButtonProps={{ disabled: isRunning }}
      okText={t('backup.confirm.button')}
      closable
      keyboard
      maskClosable
      transitionName="animation-move-down"
      centered>
      {!progressData && <div>{t('backup.content')}</div>}
      {progressData && (
        <div style={{ textAlign: 'center', padding: '20px 0' }}>
          <Progress percent={Math.floor(progressData.progress)} strokeColor="var(--color-primary)" />
          <div style={{ marginTop: 16 }}>{getProgressText()}</div>
        </div>
      )}
      {isRunning && (
        <div style={{ marginTop: 16, color: 'var(--color-text-2)' }}>{t('backup.progress.background_hint')}</div>
      )}
      {progress.error && progress.source === 'popup' && (
        <div style={{ marginTop: 16, color: 'var(--color-error)' }}>{progress.error}</div>
      )}
    </Modal>
  )
}

const TopViewKey = 'BackupPopup'

export default class BackupPopup {
  static topviewId = 0
  static hide() {
    TopView.hide(TopViewKey)
  }
  static show() {
    return new Promise<any>((resolve) => {
      TopView.show(
        <PopupContainer
          resolve={(v) => {
            resolve(v)
            TopView.hide(TopViewKey)
          }}
        />,
        TopViewKey
      )
    })
  }
}
