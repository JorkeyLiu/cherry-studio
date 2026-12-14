import { afterEach, describe, expect, it } from 'vitest'

import { hasVisibleOverlay } from '../overlayVisibility'

function appendKeepAliveModal(): { activity: HTMLDivElement; modal: HTMLDivElement } {
  const activity = document.createElement('div')
  activity.setAttribute('data-settings-activity', '')
  activity.style.display = 'none'
  const modal = document.createElement('div')
  modal.className = 'ant-modal-root'
  modal.style.display = 'block'
  activity.appendChild(modal)
  document.body.appendChild(activity)
  return { activity, modal }
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('hasVisibleOverlay', () => {
  it('ignores a keepAlive modal that stays mounted but is hidden by an ancestor', () => {
    const { activity, modal } = appendKeepAliveModal()
    expect(modal.isConnected).toBe(true)
    expect(getComputedStyle(modal).display).toBe('block')
    expect(getComputedStyle(activity).display).toBe('none')
    expect(hasVisibleOverlay()).toBe(false)

    // The same node is an open overlay as soon as its ancestor is shown.
    activity.style.display = ''
    expect(hasVisibleOverlay()).toBe(true)
  })

  it('ignores hosts hidden by their own display or a legacy hidden class', () => {
    const ownHidden = document.createElement('div')
    ownHidden.className = 'ant-popover'
    ownHidden.style.display = 'none'
    document.body.appendChild(ownHidden)
    expect(hasVisibleOverlay()).toBe(false)

    const classHidden = document.createElement('div')
    classHidden.className = 'ant-popover ant-popover-hidden'
    document.body.appendChild(classHidden)
    expect(hasVisibleOverlay()).toBe(false)

    classHidden.classList.remove('ant-popover-hidden')
    expect(hasVisibleOverlay()).toBe(true)
  })

  it('finds a visible host even when a hidden host is also mounted', () => {
    const { modal } = appendKeepAliveModal()
    const visible = document.createElement('div')
    visible.className = 'ant-drawer-open'
    document.body.appendChild(visible)
    expect(modal.isConnected).toBe(true)
    expect(hasVisibleOverlay()).toBe(true)
  })
})
