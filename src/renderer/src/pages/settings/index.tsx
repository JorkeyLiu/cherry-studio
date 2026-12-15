import type { ThemeMode } from '@renderer/types'
import { Divider } from 'antd'
import Link from 'antd/es/typography/Link'
import { Children, type ComponentProps, isValidElement, type ReactNode } from 'react'
import styled, { css, type CSSProp } from 'styled-components'

/**
 * Settings read as grouped lists: a caption outside one tonal panel, rows with
 * title + muted help on the left and a compact control at the right edge, and a
 * single low-contrast rule between rows. No nested card frames, no hollow rows.
 */
export const SettingTitle = styled.div`
  font-size: 12.5px;
  font-weight: 600;
  line-height: 18px;
  color: var(--color-text-2);
  margin: 0 0 14px 4px;
`

export const SettingSubtitle = styled.div`
  font-size: 13.5px;
  font-weight: 600;
  line-height: 20px;
  color: var(--color-text-1);
  margin: 24px 0 8px;
  user-select: none;
`

export const SettingDescription = styled.div`
  font-size: 12px;
  line-height: 18px;
  color: var(--color-text-3);
  max-width: 560px;
  margin: -2px 0 10px 4px;
`

export const SettingRow = styled.div`
  position: relative;
  display: flex;
  flex-direction: row;
  justify-content: space-between;
  align-items: center;
  column-gap: 16px;
  min-height: 22px;
  min-width: 0;
  padding: 12px 16px;
  box-sizing: border-box;

  & > :first-child {
    flex: 1 1 auto;
    min-width: 0;
  }
  & > :last-child:not(:first-child) {
    flex: 0 1 auto;
    min-width: 0;
  }
`

export const SettingRowTitle = styled.div`
  display: flex;
  flex-direction: row;
  gap: 6px;
  align-items: center;
  max-width: 340px;
  font-size: 13.5px;
  font-weight: 500;
  line-height: 20px;
  color: var(--color-text-1);
`

export const SettingHelpTextRow = styled.div`
  display: flex;
  flex-direction: row;
  align-items: center;
  padding: 0 16px 12px;
`

export const SettingHelpText = styled.div`
  font-size: 12px;
  line-height: 18px;
  color: var(--color-text-3);
`

export const SettingHelpLink = styled(Link)`
  font-size: 12px;
  margin: 0 5px;
`

/**
 * Inset single rule between rows. Callers already sprinkle this between most
 * rows; the container also draws it between adjacent rows that have none.
 */
export const SettingDivider = styled(Divider)`
  &&& {
    /* antd's horizontal divider is width/min-width 100%; with the 16px inset
       margins below that would overflow the panel's right edge by 16px. */
    width: auto;
    min-width: 0;
    height: 1px;
    min-height: 1px;
    margin: 0 16px;
    border: 0;
    background: var(--surface-divider);
    &::before,
    &::after {
      display: none;
    }
  }
`

/** One logical group = one tonal panel; its caption sits outside the panel.
 * The panel is a real block wrapping the body children, so its height is
 * always the content height, separators cannot escape its bounds, and long
 * row content is clipped by the panel instead of pushing controls out.
 * Leading SettingTitle/SettingDescription render as the outside caption;
 * a divider directly after the caption was never visible and is dropped. */
const SettingGroupRoot = styled.div<{ theme?: ThemeMode; css?: CSSProp }>`
  position: relative;
  display: flex;
  flex-direction: column;
  width: 100%;
  min-width: 0;
  margin: 24px 0 0;
  box-sizing: border-box;
`

/** Shared grouped-list panel skin: one tonal fill, hairline rim, 12px
 *  radius, clipped corners. Panels whose params differ keep their own
 *  declarations (see the per-site notes); do not fork this fragment. */
export const settingsGroupPanelCss = css`
  background: var(--surface-group-bg);
  border: 1px solid var(--surface-rim);
  border-radius: var(--surface-radius-lg);
  overflow: hidden;
  box-sizing: border-box;
`

const SettingGroupPanel = styled.div<{ $plain?: boolean }>`
  background: ${(props) => (props.$plain ? 'transparent' : 'var(--surface-group-bg)')};
  border: ${(props) => (props.$plain ? 'none' : '1px solid var(--surface-rim)')};
  border-radius: var(--surface-radius-lg);
  overflow: hidden;
  min-width: 0;
  box-sizing: border-box;
`

type SettingGroupProps = ComponentProps<typeof SettingGroupRoot> & { plain?: boolean }

export const SettingGroup = ({ children, plain, style, ...rest }: SettingGroupProps) => {
  const caption: ReactNode[] = []
  const body: ReactNode[] = []
  let leading = true
  for (const item of Children.toArray(children)) {
    const type = isValidElement(item) ? item.type : null
    if (leading && (type === SettingTitle || type === SettingDescription)) {
      caption.push(item)
      continue
    }
    if (leading && caption.length > 0 && type === SettingDivider) {
      continue
    }
    leading = false
    body.push(item)
  }
  return (
    <SettingGroupRoot style={style} {...rest}>
      {caption}
      <SettingGroupPanel $plain={plain}>{body}</SettingGroupPanel>
    </SettingGroupRoot>
  )
}

/**
 * Settings canvas: the rail owns --sidebar-background, this area owns
 * --color-background, and the panels own --surface-group-bg. Every control
 * rule is scoped here so the rest of the app keeps its own inputs.
 */
const SettingContainerRoot = styled.div<{ theme?: ThemeMode }>`
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  min-height: 0;
  box-sizing: border-box;
  padding: 28px 32px 40px;
  overflow-x: hidden;
  overflow-y: auto;
  scrollbar-gutter: stable;
  background: transparent;
  color: var(--color-text-1);

  && > ${SettingTitle}:first-child,
  && > ${SettingGroupRoot}:first-child > ${SettingTitle}:first-child {
    font-size: 20px;
    font-weight: 600;
    line-height: 28px;
    letter-spacing: -0.01em;
    color: var(--color-text-1);
    margin: 0 0 14px 4px;
  }

  /* Captions sit outside the panel: the rule after a caption would otherwise
     become a separator above the first row. Help text belongs to the row above
     it, so neither its divider nor an extra separator is drawn. */
  && ${SettingTitle} + ${SettingDivider},
  && ${SettingDescription} + ${SettingDivider},
  && ${SettingSubtitle} + ${SettingDivider},
  && ${SettingDivider}:has(+ ${SettingRow}:has(> ${SettingHelpText})) {
    display: none;
  }
  && ${SettingRow}:has(> ${SettingHelpText}) {
    padding-top: 0;
  }
  && ${SettingRow}:has(> ${SettingHelpText})::before {
    display: none;
  }
  && ${SettingRow} + ${SettingRow}::before {
    content: '';
    position: absolute;
    top: 0;
    left: 16px;
    right: 16px;
    height: 1px;
    background: var(--surface-divider);
  }

  /* Tonal antd inputs/selects are canonical in ant.css under the .ant-modal
     scope (settings always renders inside TaskDialog's Modal, so the same
     values apply here); only segmented/radio, the shared Selector box
     below, and row width caps stay settings-scoped. */
  && .ant-segmented {
    padding: 3px;
    background: var(--sidebar-background);
    border-radius: 8px;
  }
  && .ant-segmented-item-selected {
    background: var(--color-list-item);
    color: var(--color-text-1);
    box-shadow: var(--list-item-active-shadow-plain);
  }
  && .ant-radio-button-wrapper {
    background: var(--sidebar-background);
    border-color: transparent;
    box-shadow: none;
    color: var(--color-text-2);
  }
  && .ant-radio-button-wrapper:hover:not(.ant-radio-button-wrapper-checked) {
    background: var(--color-list-item-hover);
    color: var(--color-text-1);
  }
  && .ant-radio-button-wrapper-checked,
  && .ant-radio-button-wrapper-checked:hover {
    background: var(--color-list-item);
    box-shadow: var(--list-item-active-shadow-plain);
    color: var(--color-text-1);
  }

  /* The shared Selector renders as a bare text label outside settings; inside
     a settings row it takes the same tonal box as the antd controls: 32px
     tall, value left, chevron right, box edge flush with the row edge.
     Placeholder keeps its muted tone; a legitimately disabled selector
     stays readable instead of fading to near-invisible. */
  && [data-selector-label] {
    min-width: 180px;
    min-height: 32px;
    box-sizing: border-box;
    justify-content: space-between;
    padding: 0 8px 0 12px;
    border-radius: 8px;
    background: var(--settings-control-bg);
    font-size: 13.5px;
    line-height: 20px;
  }
  && [data-selector-label]:not([data-selector-placeholder]) {
    color: var(--color-text-1);
  }
  && [data-selector-label]:hover {
    background: var(--settings-control-bg-hover);
  }
  && [data-selector-label][data-selector-disabled] {
    opacity: 1;
    color: var(--color-text-3);
    background: var(--settings-control-bg);
  }
  && [data-selector-label][data-selector-disabled]:hover {
    background: var(--settings-control-bg);
  }

  /* Row controls stay compact; bespoke wide panes opt out by not using rows. */
  && ${SettingRow} > .ant-input,
  && ${SettingRow} > .ant-input-affix-wrapper,
  && ${SettingRow} > .ant-select,
  && ${SettingRow} > .ant-input-number {
    max-width: 260px;
  }

  /* Text buttons in rows read as tonal pills at control height, sharing the
     input fill language. Icon-only buttons (antd adds .ant-btn-icon-only)
     and primary buttons keep their existing form so small icon controls
     are never stretched into pills. Link buttons are the exception: they
     stay bare text (transparent, no pill) with a tonal hover fill. */
  && .ant-btn:not(.ant-btn-primary):not(.ant-btn-icon-only):not(.ant-btn-link) {
    height: 32px;
    padding: 0 12px;
    gap: 6px;
    border-color: transparent;
    border-radius: var(--surface-radius-md);
    box-shadow: none;
    background: var(--settings-control-bg);
    color: var(--color-text-1);
    font-size: 13px;
  }
  && .ant-btn:not(.ant-btn-primary):not(.ant-btn-icon-only):not(.ant-btn-link):hover {
    border-color: transparent;
    background: var(--settings-control-bg-hover);
  }
  && .ant-btn:not(.ant-btn-primary):not(.ant-btn-icon-only):not(.ant-btn-link):active {
    background: var(--settings-control-bg-active);
  }
  && .ant-btn-dangerous:not(.ant-btn-primary):not(.ant-btn-icon-only):not(.ant-btn-link) {
    background: color-mix(in srgb, var(--color-error) 8%, transparent);
    color: var(--color-error);
  }
  && .ant-btn-dangerous:not(.ant-btn-primary):not(.ant-btn-icon-only):not(.ant-btn-link):hover {
    background: color-mix(in srgb, var(--color-error) 14%, transparent);
    color: var(--color-error);
  }
  && .ant-btn:not(.ant-btn-primary):not(.ant-btn-icon-only):not(.ant-btn-link):disabled {
    color: var(--color-text-3);
    background: var(--settings-control-bg);
  }
  && .ant-btn:not(.ant-btn-primary):not(.ant-btn-icon-only):not(.ant-btn-link):focus-visible {
    outline: 1px solid var(--color-primary);
    outline-offset: 1px;
  }
  && .ant-btn.ant-btn-link:not(.ant-btn-primary):not(.ant-btn-icon-only) {
    border-color: transparent;
    box-shadow: none;
    background: transparent;
    font-size: 13.5px;
  }
  && .ant-btn.ant-btn-link:not(.ant-btn-primary):not(.ant-btn-icon-only):disabled {
    color: var(--color-text-3);
    background: transparent;
  }
  && .ant-btn.ant-btn-link:not(.ant-btn-primary):not(.ant-btn-icon-only):hover {
    border-color: transparent;
    background: var(--settings-control-bg-hover);
  }
  && .ant-btn-dangerous.ant-btn-link:not(.ant-btn-primary):not(.ant-btn-icon-only) {
    color: var(--color-error);
    background: color-mix(in srgb, var(--color-error) 12%, transparent);
  }
  && .ant-btn-dangerous.ant-btn-link:not(.ant-btn-primary):not(.ant-btn-icon-only):hover {
    background: color-mix(in srgb, var(--color-error) 14%, transparent);
    color: var(--color-error);
  }
  && .ant-btn.ant-btn-link:not(.ant-btn-primary):not(.ant-btn-icon-only):focus-visible {
    outline: 1px solid var(--color-primary);
    outline-offset: 1px;
  }
`

/** Marks the settings content scroll owner (session memory reads this hook). */
export const SettingContainer = ({ children, ...props }: ComponentProps<typeof SettingContainerRoot>) => (
  <SettingContainerRoot data-setting-container="" {...props}>
    {children}
  </SettingContainerRoot>
)
