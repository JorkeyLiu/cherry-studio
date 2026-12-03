import { ResetIcon } from '@renderer/components/Icons'
import { HStack } from '@renderer/components/Layout'
import { isLinux, isMac, THEME_COLOR_PRESETS } from '@renderer/config/constant'
import { useTheme } from '@renderer/context/ThemeProvider'
import { useSettings } from '@renderer/hooks/useSettings'
import { useTimer } from '@renderer/hooks/useTimer'
import useUserTheme from '@renderer/hooks/useUserTheme'
import { ThemeMode } from '@renderer/types'
import { Button, ColorPicker, Segmented, Switch } from 'antd'
import { Minus, Monitor, Moon, Plus, Sun } from 'lucide-react'
import type { FC } from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import styled from 'styled-components'

import { SettingDivider, SettingGroup, SettingRow, SettingRowTitle, SettingTitle } from '.'

const ColorCircleWrapper = styled.div`
  width: 24px;
  height: 24px;
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
`

const ColorCircle = styled.div<{ color: string; isActive?: boolean }>`
  position: absolute;
  top: 50%;
  left: 50%;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background-color: ${(props) => props.color};
  cursor: pointer;
  transform: translate(-50%, -50%);
  border: 2px solid ${(props) => (props.isActive ? 'var(--color-border)' : 'transparent')};
  transition: opacity 0.2s;

  &:hover {
    opacity: 0.8;
  }
`

/**
 * Display settings group: theme, primary color, platform-specific window
 * options and page zoom. It owns no page container so a settings page can
 * compose it as one group among its own.
 */
const DisplaySettingsGroup: FC = () => {
  const { windowStyle, setWindowStyle, setTheme, userTheme, useSystemTitleBar, setUseSystemTitleBar } = useSettings()
  const { theme, settedTheme } = useTheme()
  const { t } = useTranslation()
  const { setTimeoutTimer } = useTimer()
  const { setUserTheme } = useUserTheme()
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

  const handleColorPrimaryChange = useCallback(
    (colorHex: string) => {
      setUserTheme({
        ...userTheme,
        colorPrimary: colorHex
      })
    },
    [setUserTheme, userTheme]
  )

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
      <SettingDivider />
      <SettingRow>
        <SettingRowTitle>{t('settings.theme.color_primary')}</SettingRowTitle>
        <HStack gap="12px" alignItems="center">
          <HStack gap="12px">
            {THEME_COLOR_PRESETS.map((color) => (
              <ColorCircleWrapper key={color}>
                <ColorCircle
                  color={color}
                  isActive={userTheme.colorPrimary === color}
                  onClick={() => handleColorPrimaryChange(color)}
                />
              </ColorCircleWrapper>
            ))}
          </HStack>
          <ColorPicker
            style={{ fontFamily: 'inherit' }}
            className="color-picker"
            value={userTheme.colorPrimary}
            onChange={(color) => handleColorPrimaryChange(color.toHexString())}
            showText
            size="small"
            presets={[
              {
                label: 'Presets',
                colors: THEME_COLOR_PRESETS
              }
            ]}
          />
        </HStack>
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
