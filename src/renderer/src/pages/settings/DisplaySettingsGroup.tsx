import { ResetIcon } from '@renderer/components/Icons'
import { isLinux, isMac } from '@renderer/config/constant'
import { useTheme } from '@renderer/context/ThemeProvider'
import { useSettings } from '@renderer/hooks/useSettings'
import { useTimer } from '@renderer/hooks/useTimer'
import { ThemeMode } from '@renderer/types'
import { Button, Segmented, Switch } from 'antd'
import { Minus, Monitor, Moon, Plus, Sun } from 'lucide-react'
import type { FC } from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import styled from 'styled-components'

import { SettingDivider, SettingGroup, SettingRow, SettingRowTitle, SettingTitle } from '.'

/**
 * Display settings group: theme, platform-specific window options and page
 * zoom. It owns no page container so a settings page can compose it as one
 * group among its own.
 */
const DisplaySettingsGroup: FC = () => {
  const { windowStyle, setWindowStyle, setTheme, useSystemTitleBar, setUseSystemTitleBar } = useSettings()
  const { theme, settedTheme } = useTheme()
  const { t } = useTranslation()
  const { setTimeoutTimer } = useTimer()
  const [currentZoom, setCurrentZoom] = useState(1.0)

  const handleWindowStyleChange = useCallback(
    (checked: boolean) => {
      setWindowStyle(checked ? 'transparent' : 'opaque')
    },
    [setWindowStyle]
  )

  const handleUseSystemTitleBarChange = (checked: boolean) => {
    window.modal.confirm({
      title: t('settings.use_system_title_bar.confirm.title'),
      content: t('settings.use_system_title_bar.confirm.content'),
      okText: t('common.confirm'),
      cancelText: t('common.cancel'),
      centered: true,
      onOk() {
        setUseSystemTitleBar(checked)
        setTimeoutTimer(
          'handleUseSystemTitleBarChange',
          () => {
            void window.api.relaunchApp()
          },
          500
        )
      }
    })
  }

  const themeOptions = useMemo(
    () => [
      {
        value: ThemeMode.light,
        label: (
          <div style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
            <Sun size={16} />
            <span>{t('settings.theme.light')}</span>
          </div>
        )
      },
      {
        value: ThemeMode.dark,
        label: (
          <div style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
            <Moon size={16} />
            <span>{t('settings.theme.dark')}</span>
          </div>
        )
      },
      {
        value: ThemeMode.system,
        label: (
          <div style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
            <Monitor size={16} />
            <span>{t('settings.theme.system')}</span>
          </div>
        )
      }
    ],
    [t]
  )

  useEffect(() => {
    // 初始化获取当前缩放值，并跟随窗口尺寸变化同步
    const syncZoomFactor = () => {
      void window.api.handleZoomFactor(0).then((factor) => {
        setCurrentZoom(factor)
      })
    }

    syncZoomFactor()
    window.addEventListener('resize', syncZoomFactor)

    // 清理事件监听，防止内存泄漏
    return () => {
      window.removeEventListener('resize', syncZoomFactor)
    }
  }, [])

  const handleZoomFactor = async (delta: number, reset: boolean = false) => {
    const zoomFactor = await window.api.handleZoomFactor(delta, reset)
    setCurrentZoom(zoomFactor)
  }

  return (
    <SettingGroup theme={theme}>
      <SettingTitle>{t('settings.display.title')}</SettingTitle>
      <SettingDivider />
      <SettingRow>
        <SettingRowTitle>{t('settings.theme.title')}</SettingRowTitle>
        <Segmented value={settedTheme} shape="round" onChange={setTheme} options={themeOptions} />
      </SettingRow>
      {isMac && (
        <>
          <SettingDivider />
          <SettingRow>
            <SettingRowTitle>{t('settings.theme.window.style.transparent')}</SettingRowTitle>
            <Switch checked={windowStyle === 'transparent'} onChange={handleWindowStyleChange} />
          </SettingRow>
        </>
      )}
      {isLinux && (
        <>
          <SettingDivider />
          <SettingRow>
            <SettingRowTitle>{t('settings.use_system_title_bar.title')}</SettingRowTitle>
            <Switch checked={useSystemTitleBar} onChange={handleUseSystemTitleBarChange} />
          </SettingRow>
        </>
      )}
      <SettingDivider />
      <SettingRow>
        <SettingRowTitle>{t('settings.zoom.title')}</SettingRowTitle>
        <ZoomButtonGroup>
          <Button onClick={() => handleZoomFactor(-0.1)} icon={<Minus size="14" />} color="default" variant="text" />
          <ZoomValue>{Math.round(currentZoom * 100)}%</ZoomValue>
          <Button onClick={() => handleZoomFactor(0.1)} icon={<Plus size="14" />} color="default" variant="text" />
          <Button
            onClick={() => handleZoomFactor(0, true)}
            style={{ marginLeft: 8 }}
            icon={<ResetIcon size="14" />}
            color="default"
            variant="text"
          />
        </ZoomButtonGroup>
      </SettingRow>
    </SettingGroup>
  )
}

const ZoomButtonGroup = styled.div`
  display: flex;
  align-items: center;
  justify-content: flex-end;
  width: 210px;
`
const ZoomValue = styled.span`
  width: 40px;
  text-align: center;
  margin: 0 5px;
`

export default DisplaySettingsGroup
