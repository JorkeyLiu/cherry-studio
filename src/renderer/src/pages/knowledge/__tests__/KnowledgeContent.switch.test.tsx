/**
 * KnowledgeContent — compact source switch transitions for the bounded dialog.
 *
 * The dialog replaces the wide tab strip with a compact segmented switch:
 * switching it swaps the visible source pane, per-source counts stay visible,
 * the temporarily hidden video source stays hidden, and the model header
 * (embedding model + settings entry) is preserved. Source panes themselves
 * are collaborators mocked at the module boundary.
 *
 * The session-memory cases mock each pane as a scroll surface that reports
 * scrollTop 0 once detached, mirroring Chromium. jsdom keeps the value on a
 * detached node, so without this a cleanup that reads a detached scroller
 * would pass for the wrong reason.
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useLayoutEffect, useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => {
  const t = vi.fn((key: string) => key)
  const knowledge = { notes: [{ id: 'n1' }, { id: 'n2' }, { id: 'n3' }] }
  return { t, knowledge }
})

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mocks.t })
}))

vi.mock('@renderer/hooks/useKnowledge', () => ({
  useKnowledge: () => ({
    base: { id: 'b1', name: 'Base One', model: { name: 'embed-mock' }, items: [] },
    urlItems: [{ id: 'u1' }],
    fileItems: [{ id: 'f1' }, { id: 'f2' }],
    directoryItems: [],
    noteItems: mocks.knowledge.notes,
    sitemapItems: [],
    videoItems: []
  })
}))

vi.mock('@renderer/services/ProviderService', () => ({
  getProviderName: () => 'MockProvider'
}))

vi.mock('../components/EditKnowledgeBasePopup', () => ({
  default: { show: vi.fn() }
}))

vi.mock('../components/KnowledgeSearchPopup', () => ({
  default: { show: vi.fn() }
}))

vi.mock('../items/KnowledgeFiles', () => ({
  default: () => <ScrollSurface testId="src-files" />
}))

vi.mock('../items/KnowledgeNotes', () => ({
  default: () => <ScrollSurface testId="src-notes" />
}))

vi.mock('../items/KnowledgeDirectories', () => ({
  default: () => <ScrollSurface testId="src-directories" />
}))

vi.mock('../items/KnowledgeUrls', () => ({
  default: () => <ScrollSurface testId="src-urls" />
}))

vi.mock('../items/KnowledgeSitemaps', () => ({
  default: () => <ScrollSurface testId="src-sitemaps" />
}))

vi.mock('../items/KnowledgeVideos', () => ({
  default: () => <ScrollSurface testId="src-videos" />
}))

/**
 * Scroll surface for one source pane. `scrollTop` behaves like a real
 * scroller while attached (clamped to the scrollable range) and like a
 * detached Chromium element afterwards (always 0), so cleanup code cannot
 * read a stale value from a removed node without the test noticing.
 */
function ScrollSurface({ testId }: { testId: string }) {
  const ref = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const node = ref.current
    if (!node) return
    let offset = 0
    Object.defineProperty(node, 'scrollHeight', { configurable: true, value: 1000 })
    Object.defineProperty(node, 'clientHeight', { configurable: true, value: 300 })
    Object.defineProperty(node, 'scrollTop', {
      configurable: true,
      get: () => (node.isConnected ? offset : 0),
      set: (value: number) => {
        offset = Math.max(0, Math.min(value, 700))
      }
    })
  }, [])

  return <div ref={ref} data-testid={testId} className="dynamic-virtual-list" />
}

import KnowledgeContent from '../KnowledgeContent'
import { rememberKnowledgeScroll, resetKnowledgeSessionMemory } from '../knowledgeSessionMemory'

const selectedBase = { id: 'b1', name: 'Base One' } as Parameters<typeof KnowledgeContent>[0]['selectedBase']

const electronOn = vi.fn(() => vi.fn())

beforeEach(() => {
  vi.clearAllMocks()
  resetKnowledgeSessionMemory()
  mocks.knowledge.notes = [{ id: 'n1' }, { id: 'n2' }, { id: 'n3' }]
  ;(window as unknown as { electron: unknown }).electron = { ipcRenderer: { on: electronOn } }
})

afterEach(() => {
  cleanup()
})

describe('KnowledgeContent — compact source switch', () => {
  it('shows the files pane by default with per-source counts', () => {
    render(<KnowledgeContent selectedBase={selectedBase} />)
    expect(screen.getByTestId('src-files')).toBeInTheDocument()
    expect(screen.queryByTestId('src-notes')).not.toBeInTheDocument()
    const switcher = screen.getByTestId('knowledge-source-switch')
    // files(2) notes(3) urls(1): counts ride on the switch labels.
    expect(switcher.textContent).toContain('2')
    expect(switcher.textContent).toContain('3')
    expect(switcher.textContent).toContain('1')
  })

  it('switching the source swaps the visible pane', () => {
    render(<KnowledgeContent selectedBase={selectedBase} />)
    fireEvent.click(screen.getByText('knowledge.notes'))
    expect(screen.getByTestId('src-notes')).toBeInTheDocument()
    expect(screen.queryByTestId('src-files')).not.toBeInTheDocument()

    fireEvent.click(screen.getByText('knowledge.urls'))
    expect(screen.getByTestId('src-urls')).toBeInTheDocument()
    expect(screen.queryByTestId('src-notes')).not.toBeInTheDocument()
  })

  it('keeps the not-yet-implemented video source hidden', () => {
    render(<KnowledgeContent selectedBase={selectedBase} />)
    expect(screen.queryByTestId('src-videos')).not.toBeInTheDocument()
    expect(screen.getByTestId('knowledge-source-switch').textContent).not.toContain('knowledge.videos')
  })

  it('preserves the embedding model header', () => {
    render(<KnowledgeContent selectedBase={selectedBase} />)
    expect(screen.getByText('models.embedding_model')).toBeInTheDocument()
    expect(screen.getByText('embed-mock')).toBeInTheDocument()
  })

  it('subscribes to directory indexing progress on mount', () => {
    render(<KnowledgeContent selectedBase={selectedBase} />)
    expect(electronOn).toHaveBeenCalledWith('directory-processing-percent', expect.any(Function))
  })

  describe('KnowledgeContent — session memory', () => {
    const secondBase = { id: 'b2', name: 'Base Two' } as typeof selectedBase

    const openSource = (label: string) => {
      fireEvent.click(screen.getByText(label))
    }

    const scrollSourceTo = (testId: string, offset: number): HTMLElement => {
      const scroller = screen.getByTestId(testId)
      scroller.scrollTop = offset
      fireEvent.scroll(scroller)
      return scroller
    }

    it('restores the selected source and list scroll after close and reopen', () => {
      render(<KnowledgeContent selectedBase={selectedBase} />)
      openSource('knowledge.notes')
      const notesScroller = scrollSourceTo('src-notes', 480)

      cleanup()

      // Precondition of the regression: a detached scroller reports 0.
      expect(notesScroller.scrollTop).toBe(0)

      render(<KnowledgeContent selectedBase={selectedBase} />)
      expect(screen.getByTestId('src-notes')).toBeInTheDocument()
      expect(screen.getByTestId('src-notes').scrollTop).toBe(480)
    })

    it('restores the list scroll after switching to another category and back', () => {
      render(<KnowledgeContent selectedBase={selectedBase} />)
      openSource('knowledge.notes')
      const notesScroller = scrollSourceTo('src-notes', 480)

      openSource('knowledge.urls')
      expect(notesScroller.scrollTop).toBe(0)

      openSource('knowledge.notes')
      expect(screen.getByTestId('src-notes').scrollTop).toBe(480)
    })

    it('keeps the scroll of different bases and sources isolated', () => {
      render(<KnowledgeContent selectedBase={selectedBase} />)
      openSource('knowledge.notes')
      scrollSourceTo('src-notes', 120)
      cleanup()

      render(<KnowledgeContent selectedBase={secondBase} />)
      openSource('knowledge.urls')
      scrollSourceTo('src-urls', 340)
      cleanup()

      render(<KnowledgeContent selectedBase={selectedBase} />)
      expect(screen.getByTestId('src-notes').scrollTop).toBe(120)
      cleanup()

      render(<KnowledgeContent selectedBase={secondBase} />)
      expect(screen.getByTestId('src-urls').scrollTop).toBe(340)
    })

    it('does not re-apply a restored offset when the async list grows', () => {
      const { rerender } = render(<KnowledgeContent selectedBase={selectedBase} />)
      openSource('knowledge.notes')
      scrollSourceTo('src-notes', 480)
      scrollSourceTo('src-notes', 120)
      // A different remembered value proves a re-running restore effect would
      // overwrite the user's current position instead of writing back 120.
      rememberKnowledgeScroll('b1', 'notes', 400)

      mocks.knowledge.notes = [...mocks.knowledge.notes, { id: 'n4' }]
      rerender(<KnowledgeContent selectedBase={selectedBase} />)

      expect(screen.getByTestId('src-notes').scrollTop).toBe(120)
    })

    it('starts from the default source with no scroll history', () => {
      render(<KnowledgeContent selectedBase={selectedBase} />)
      expect(screen.getByTestId('src-files')).toBeInTheDocument()
      expect(screen.getByTestId('src-files').scrollTop).toBe(0)
    })
  })
})
