import { loggerService } from '@logger'
import { useBackupProgress } from '@renderer/hooks/useBackupProgress'
import { getBackupProgressLabel } from '@renderer/i18n/label'
import { backupProgressStore } from '@renderer/services/BackupProgressStore'
import { backupToLocal } from '@renderer/services/BackupService'
import { Button, Input, Modal, Progress } from 'antd'
import dayjs from 'dayjs'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

interface LocalBackupModalProps {
  isModalVisible: boolean
  handleBackup: () => void
  handleCancel: () => void
  backuping: boolean
  customFileName: string
  setCustomFileName: (value: string) => void
}

const logger = loggerService.withContext('LocalBackupModal')

export function LocalBackupModal({
  isModalVisible,
  handleBackup,
  handleCancel,
  backuping,
  customFileName,
  setCustomFileName
}: LocalBackupModalProps) {
  const { t } = useTranslation()
  const progress = useBackupProgress()
  const progressData = progress.data

  const getProgressText = () => {
    if (!progressData) return ''
    if (progressData.stage === 'copying_files') {
      return t('backup.progress.copying_files', { progress: Math.floor(progressData.progress) })
    }
    return getBackupProgressLabel(progressData.stage)
  }

  return (
    <Modal
      title={t('settings.data.local.backup.modal.title')}
      open={isModalVisible}
      onOk={handleBackup}
      onCancel={handleCancel}
      closable
      keyboard
      maskClosable
      footer={[
        <Button key="back" onClick={handleCancel}>
          {backuping ? t('backup.progress.hide') : t('common.cancel')}
        </Button>,
        <Button key="submit" type="primary" loading={backuping} onClick={handleBackup}>
          {t('common.confirm')}
        </Button>
      ]}>
      <Input
        value={customFileName}
        onChange={(e) => setCustomFileName(e.target.value)}
        placeholder={t('settings.data.local.backup.modal.filename.placeholder')}
      />
      {backuping && progressData && (
        <div style={{ marginTop: 12 }}>
          <Progress percent={Math.floor(progressData.progress)} strokeColor="var(--color-primary)" />
          <div style={{ color: 'var(--color-text-2)' }}>{getProgressText()}</div>
        </div>
      )}
      {backuping && (
        <div style={{ marginTop: 12, color: 'var(--color-text-2)' }}>
          {t('settings.data.local.backup.modal.background_hint')}
        </div>
      )}
      {progress.error && progress.source === 'local' && (
        <div style={{ marginTop: 12, color: 'var(--color-error)' }}>{progress.error}</div>
      )}
    </Modal>
  )
}

// Hook for backup modal
export function useLocalBackupModal(localBackupDir: string | undefined) {
  const [isModalVisible, setIsModalVisible] = useState(false)
  const [customFileName, setCustomFileName] = useState('')
  const progress = useBackupProgress()
  const backuping = progress.running && progress.source === 'local'

  // Close this modal only for the run it started; another entry point's run
  // must not close a modal that never started anything.
  const observedRun = useRef(false)
  useEffect(() => {
    if (progress.running) {
      if (progress.source === 'local') observedRun.current = true
      return
    }
    if (!observedRun.current) return
    observedRun.current = false
    if (!progress.error) setIsModalVisible(false)
  }, [progress.running, progress.source, progress.error])
  // Dismissing hides the modal only; the backup keeps running in the store.
  const handleCancel = () => {
    setIsModalVisible(false)
  }

  const showBackupModal = useCallback(async () => {
    if (!backupProgressStore.getSnapshot().running) {
      // 获取默认文件名
      const deviceType = await window.api.system.getDeviceType()
      const hostname = await window.api.system.getHostname()
      const timestamp = dayjs().format('YYYYMMDDHHmmss')
      const defaultFileName = `cherry-chat.${timestamp}.${hostname}.${deviceType}.zip`
      setCustomFileName(defaultFileName)
    }
    setIsModalVisible(true)
  }, [])

  const handleBackup = async () => {
    if (!localBackupDir) {
      setIsModalVisible(false)
      return
    }

    // Claim the single manual-backup slot before awaiting anything; a second
    // click (or a reopened modal) gets false and cannot start another run.
    if (!backupProgressStore.start('local')) return
    observedRun.current = true

    try {
      await backupToLocal({
        showMessage: true,
        customFileName: customFileName || undefined
      })
      setIsModalVisible(false)
      backupProgressStore.finish()
    } catch (error) {
      logger.error('Backup failed:', error as Error)
      backupProgressStore.finish(error instanceof Error ? error.message : String(error))
    }
  }

  return {
    isModalVisible,
    handleBackup,
    handleCancel,
    backuping,
    customFileName,
    setCustomFileName,
    showBackupModal
  }
}
