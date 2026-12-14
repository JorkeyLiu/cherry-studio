/**
 * FilesPage — nullable imported-row / file-browser boundary (LOCK-BROWSE-1/2/3)
 * plus bounded dialog selection transitions.
 *
 * Renders FilesPage with a functional `db.files` mock so the component's real
 * Dexie query callbacks run against it, and a deps-reactive `useLiveQuery`
 * mock so tab switches re-query. Covers:
 * - typed tabs exclude rows with null / non-matching source type;
 * - the all tab includes imported rows (null type and source-string type);
 * - null created_at renders a neutral em dash — never "Invalid Date"/NaN;
 * - imported rows expose valid open-path and edit/delete actions;
 * - search narrows visible rows without re-querying;
 * - switching category or search clears row selection (no invisible ids);
 * - batch delete reflects the visible selection count;
 * - list/grid view mode is remembered separately from per-tab scroll offsets.
 */

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// --- Mocks (hoisted values shared by factory + assertions) ------------------

const mocks = vi.hoisted(() => {
  const openPathMock = vi.fn()
  const t = vi.fn((key: string) => key)
  return { openPathMock, t }
})

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mocks.t })
}))

// Keep the i18n instance and heavy utils/store chains out of this focused
// render test: labels resolve to their keys and sizes to a plain string.
vi.mock('@renderer/i18n/label', () => ({
  getFileFieldLabel: (key: string) => key
}))

vi.mock('@renderer/utils', () => ({
  formatFileSize: (size: number) => `${size} B`
}))

// Functional `db.files` mock: the component's real query callbacks run against
// it, so inclusion/exclusion reflects the actual query expressions.
vi.mock('@renderer/databases', () => {
  const rows = [
    {
      id: 'f-doc',
      name: 'f-doc.txt',
      origin_name: 'doc.txt',
      path: '/mock/files/f-doc.txt',
      size: 100,
      ext: '.txt',
      type: 'document',
      created_at: '2024-01-01T00:00:00.000Z',
      count: 1
    },
    {
      id: 'f-img',
      name: 'f-img.png',
      origin_name: 'pic.png',
      path: '/mock/files/f-img.png',
      size: 200,
      ext: '.png',
      type: 'image',
      created_at: '2024-02-02T00:00:00.000Z',
      count: 1
    },
    {
      id: 'f-null',
      name: 'f-null.bin',
      origin_name: 'imported.bin',
      path: '/mock/files/f-null.bin',
      size: 300,
      ext: '.bin',
      type: null,
      created_at: null,
      count: 1
    },
    {
      id: 'f-mime',
      name: 'f-mime.png',
      origin_name: 'raw.png',
      path: '/mock/files/f-mime.png',
      size: 400,
      ext: '.png',
      type: 'image/png',
      created_at: '2024-03-03T00:00:00.000Z',
      count: 1
    }
  ]
  return {
    default: {
      files: {
        orderBy: vi.fn(() => ({ toArray: vi.fn(async () => [...rows]) })),
        where: vi.fn(() => ({
          equals: vi.fn((value: string) => ({
            sortBy: vi.fn(async () => rows.filter((r) => r.type === value))
          }))
        }))
      }
    }
  }
})

vi.mock('dexie-react-hooks', async () => {
  const React = await import('react')
  return {
    useLiveQuery: (callback: () => Promise<unknown>, deps?: unknown[]) => {
      const [result, setResult] = React.useState<unknown>(undefined)
      React.useEffect(() => {
        let active = true
        void callback().then((value) => {
          if (active) setResult(value)
        })
        return () => {
          active = false
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, deps)
      return result
    }
  }
})

vi.mock('@renderer/services/FileManager', () => ({
  default: {
    formatFileName: (file: { origin_name: string }) => file.origin_name,
    getFilePath: (file: { id: string; ext: string }) => `/mock/files/${file.id}${file.ext}`,
    getFileUrl: (file: { name: string }) => `file:///mock/files/${file.name}`
  }
}))

vi.mock('@renderer/services/FileAction', () => ({
  // Faithful port of the real comparators so header-sort order is assertable.
  sortFiles: (
    files: { size: number; origin_name: string; created_at: string | null }[],
    field: string,
    order: string
  ) =>
    [...files].sort((a, b) => {
      let c = 0
      if (field === 'size') c = a.size - b.size
      else if (field === 'name') c = a.origin_name.localeCompare(b.origin_name)
      else {
        const ka = a.created_at ? new Date(a.created_at).getTime() : Number.MIN_SAFE_INTEGER
        const kb = b.created_at ? new Date(b.created_at).getTime() : Number.MIN_SAFE_INTEGER
        c = ka - kb
      }
      return order === 'asc' ? c : -c
    }),
  tempFilesSort: (files: unknown[]) => files,
  handleDelete: vi.fn(),
  handleRename: vi.fn()
}))

vi.mock('@renderer/components/VirtualList', async () => {
  const React = await import('react')
  const MockVirtualList = function MockVirtualList({
    ref,
    list,
    children
  }: { list: unknown[]; children: (item: unknown, index: number) => ReactNode } & {
    ref?: React.RefObject<{ scrollElement: () => HTMLDivElement | null } | null>
  }) {
    const scrollerRef = React.useRef<HTMLDivElement>(null)
    React.useImperativeHandle(ref, () => ({ scrollElement: () => scrollerRef.current }))
    // Give the test a real, controllable scroll surface: jsdom has no layout,
    // so the internal scroll interface is what session memory is tested against.
    React.useLayoutEffect(() => {
      const node = scrollerRef.current
      if (!node) return
      const scrollHeight = 1000
      const clientHeight = 300
      let scrollTop = 0
      Object.defineProperty(node, 'scrollHeight', { configurable: true, value: scrollHeight })
      Object.defineProperty(node, 'clientHeight', { configurable: true, value: clientHeight })
      Object.defineProperty(node, 'scrollTop', {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = Math.max(0, Math.min(value, scrollHeight - clientHeight))
        }
      })
    }, [])
    return (
      <div data-testid="virtual-list-scroller" ref={scrollerRef}>
        {list.map((item, index) => children(item, index))}
      </div>
    )
  }
  return { DynamicVirtualList: MockVirtualList }
})

import FilesPage from '../FilesPage'
import {
  type FilesSessionSnapshot,
  getFilesSessionSnapshot,
  rememberFilesSession,
  rememberFilesTabScroll,
  resetFilesSessionMemory
} from '../filesSessionMemory'

const originalApi = (window as unknown as { api?: unknown }).api

beforeEach(() => {
  vi.clearAllMocks()
  resetFilesSessionMemory()
  ;(window as unknown as { api: unknown }).api = { file: { openPath: mocks.openPathMock } }
  // antd responsive observer (image preview) requires matchMedia in jsdom.
  window.matchMedia =
    window.matchMedia ??
    ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn()
    }))
})

afterEach(() => {
  cleanup()
  ;(window as unknown as { api: unknown }).api = originalApi
})

const rowOf = (name: string) => screen.getByText(name).closest('[data-testid="file-row"]') as HTMLElement | null
const scroller = () => screen.getByTestId('virtual-list-scroller') as HTMLDivElement
const scrollTo = (top: number) => {
  const element = scroller()
  element.scrollTop = top
  fireEvent.scroll(element)
}
const SORT_TESTID = { created_at: 'files-sort-created', size: 'files-sort-size', name: 'files-sort-name' } as const
const sortControl = (field: keyof typeof SORT_TESTID) => screen.getByTestId(SORT_TESTID[field]) as HTMLButtonElement
// Row grid children: [checkbox, name, size, count, created, actions].
const firstRowName = () => screen.getAllByTestId('file-row')[0]?.children[1]?.textContent
const categoryButton = (key: string) => screen.getByText(key).closest('button') as HTMLButtonElement
const switchView = (mode: 'list' | 'grid') => {
  fireEvent.click(screen.getByTestId(`files-view-${mode}`))
}

describe('FilesPage — nullable imported rows (LOCK-BROWSE-1/2/3)', () => {
  it('typed tab (document, default) excludes null-type and source-string-type rows', async () => {
    render(<FilesPage />)
    expect(await screen.findByText('doc.txt')).toBeInTheDocument()
    expect(screen.queryByText('imported.bin')).not.toBeInTheDocument()
    expect(screen.queryByText('raw.png')).not.toBeInTheDocument()
    expect(screen.queryByText('pic.png')).not.toBeInTheDocument()
  })

  it('typed image tab includes only the exact image-type row', async () => {
    render(<FilesPage />)
    await screen.findByText('doc.txt')
    await act(async () => {
      fireEvent.click(screen.getByText('files.image'))
    })
    // The view mode is global: switching tabs keeps the list view, so names
    // remain visible (grid tiles are covered by the view-mode cases below).
    expect(await screen.findByText('pic.png')).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('imported.bin')
    expect(document.body.textContent).not.toContain('raw.png')
    expect(document.body.textContent).not.toContain('doc.txt')
  })

  it('all tab includes imported rows with null type and source-string type', async () => {
    render(<FilesPage />)
    await screen.findByText('doc.txt')
    await act(async () => {
      fireEvent.click(screen.getByText('files.all'))
    })
    expect(await screen.findByText('imported.bin')).toBeInTheDocument()
    expect(screen.getByText('raw.png')).toBeInTheDocument()
    expect(screen.getByText('doc.txt')).toBeInTheDocument()
    expect(screen.getByText('pic.png')).toBeInTheDocument()
  })

  it('null created_at renders a neutral em dash — never Invalid Date', async () => {
    render(<FilesPage />)
    await screen.findByText('doc.txt')
    await act(async () => {
      fireEvent.click(screen.getByText('files.all'))
    })
    await screen.findByText('imported.bin')
    const row = rowOf('imported.bin')
    expect(row).not.toBeNull()
    expect((row as HTMLElement).textContent).toContain('—')
    expect(screen.queryByText(/Invalid Date/)).not.toBeInTheDocument()
  })

  it('imported row name click opens the canonical path', async () => {
    render(<FilesPage />)
    await screen.findByText('doc.txt')
    await act(async () => {
      fireEvent.click(screen.getByText('files.all'))
    })
    await act(async () => {
      fireEvent.click(await screen.findByText('imported.bin'))
    })
    expect(mocks.openPathMock).toHaveBeenCalledWith('/mock/files/f-null.bin')
  })

  it('imported row renders edit and delete actions', async () => {
    render(<FilesPage />)
    await screen.findByText('doc.txt')
    await act(async () => {
      fireEvent.click(screen.getByText('files.all'))
    })
    await screen.findByText('imported.bin')
    const row = rowOf('imported.bin')
    expect(row).not.toBeNull()
    const actions = within(row as HTMLElement).getAllByRole('button')
    expect(actions.length).toBe(2)
  })
})

describe('FilesPage — bounded dialog selection transitions', () => {
  it('search narrows visible rows without re-querying', async () => {
    render(<FilesPage />)
    await screen.findByText('doc.txt')
    await act(async () => {
      fireEvent.click(screen.getByText('files.all'))
    })
    await screen.findByText('imported.bin')

    const search = screen.getByPlaceholderText('common.search')
    await act(async () => {
      fireEvent.change(search, { target: { value: 'imported' } })
    })
    expect(screen.getByText('imported.bin')).toBeInTheDocument()
    expect(screen.queryByText('doc.txt')).not.toBeInTheDocument()
    expect(screen.queryByText('raw.png')).not.toBeInTheDocument()

    await act(async () => {
      fireEvent.change(search, { target: { value: '' } })
    })
    expect(await screen.findByText('doc.txt')).toBeInTheDocument()
  })

  it('search with no matches shows the empty state', async () => {
    render(<FilesPage />)
    await screen.findByText('doc.txt')
    await act(async () => {
      fireEvent.change(screen.getByPlaceholderText('common.search'), { target: { value: 'zzz-no-match' } })
    })
    expect(await screen.findByTestId('files-empty')).toBeInTheDocument()
    expect(screen.queryByText('doc.txt')).not.toBeInTheDocument()
  })

  it('row selection drives the batch delete count and label', async () => {
    render(<FilesPage />)
    await screen.findByText('doc.txt')
    await act(async () => {
      fireEvent.click(screen.getByText('files.all'))
    })
    await screen.findByText('imported.bin')

    expect(screen.queryByTestId('files-batch-delete')).not.toBeInTheDocument()
    const boxes = screen.getAllByTestId('file-row-select')
    await act(async () => {
      fireEvent.click(boxes[0])
    })
    await act(async () => {
      fireEvent.click(boxes[1])
    })
    expect(screen.getByTestId('files-batch-delete')).not.toBeDisabled()
    expect(screen.getByTestId('files-batch-delete').textContent).toContain('(2)')
  })

  it('switching category clears the row selection', async () => {
    render(<FilesPage />)
    await screen.findByText('doc.txt')
    await act(async () => {
      fireEvent.click(screen.getByText('files.all'))
    })
    await screen.findByText('imported.bin')

    await act(async () => {
      fireEvent.click(screen.getAllByTestId('file-row-select')[0])
    })
    expect(screen.getByTestId('files-batch-delete')).not.toBeDisabled()

    await act(async () => {
      fireEvent.click(screen.getByText('files.document'))
    })
    await screen.findByText('doc.txt')
    expect(screen.queryByTestId('files-batch-delete')).not.toBeInTheDocument()
  })

  it('toolbar and row clicks produce no antd wave element', async () => {
    render(<FilesPage />)
    await screen.findByText('doc.txt')
    await act(async () => {
      fireEvent.click(screen.getByText('files.all'))
    })
    await screen.findByText('imported.bin')
    await act(async () => {
      fireEvent.click(screen.getAllByTestId('file-row-select')[0])
    })
    // antd 5.27 wave element is `.ant-wave` (motion classes `wave-motion-*`); with the
    // page-root ConfigProvider disabled, neither button nor checkbox clicks create one.
    expect(document.querySelectorAll('.ant-wave').length).toBe(0)
    expect(document.querySelectorAll('[class*="wave-motion"]').length).toBe(0)
  })

  it('image rows are selectable in list view too', async () => {
    render(<FilesPage />)
    await screen.findByText('doc.txt')
    await act(async () => {
      fireEvent.click(screen.getByText('files.image'))
    })
    await screen.findByText('pic.png')
    expect(screen.queryByTestId('files-select-all')).toBeInTheDocument()
    expect(screen.queryByTestId('files-batch-delete')).not.toBeInTheDocument()

    await act(async () => {
      fireEvent.click(screen.getAllByTestId('file-row-select')[0])
    })
    expect(screen.getByTestId('files-batch-delete')).not.toBeDisabled()
  })
})

describe('FilesPage — view modes and in-memory session restore', () => {
  it('defaults to grid for an initially image tab and to list otherwise', async () => {
    // A snapshot from an earlier session can predate viewMode: the initial
    // file type still decides the first view.
    rememberFilesSession({ fileType: 'image' } as FilesSessionSnapshot)
    render(<FilesPage />)
    await screen.findByTestId('file-grid-row')
    expect(screen.getByTestId('files-view-grid')).toHaveAttribute('aria-pressed', 'true')
    expect(document.querySelector('img')).toHaveAttribute('src', 'file:///mock/files/f-img.png')

    cleanup()
    resetFilesSessionMemory()
    render(<FilesPage />)
    await screen.findByText('doc.txt')
    expect(screen.getByTestId('files-view-list')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByTestId('file-tile')).not.toBeInTheDocument()
  })

  it('persists viewMode in the snapshot and restores it after unmount', async () => {
    const { unmount } = render(<FilesPage />)
    await screen.findByText('doc.txt')
    await act(async () => {
      switchView('grid')
    })
    expect(getFilesSessionSnapshot()?.viewMode).toBe('grid')
    expect(screen.getAllByTestId('file-tile').length).toBeGreaterThan(0)
    unmount()

    render(<FilesPage />)
    await screen.findByTestId('file-grid-row')
    expect(screen.getByTestId('files-view-grid')).toHaveAttribute('aria-pressed', 'true')
  })

  it('keeps list and grid scroll offsets separate for the same tab', async () => {
    render(<FilesPage />)
    await screen.findByText('doc.txt')
    scrollTo(120)

    await act(async () => {
      switchView('grid')
    })
    await screen.findByTestId('file-grid-row')
    expect(scroller().scrollTop).toBe(0)
    scrollTo(500)

    await act(async () => {
      switchView('list')
    })
    await screen.findByText('doc.txt')
    expect(scroller().scrollTop).toBe(120)

    await act(async () => {
      switchView('grid')
    })
    await screen.findByTestId('file-grid-row')
    expect(scroller().scrollTop).toBe(500)
  })

  it('allows selecting an image tile in grid view and shows the batch bar', async () => {
    rememberFilesSession({ fileType: 'image' } as FilesSessionSnapshot)
    render(<FilesPage />)
    await screen.findByTestId('file-grid-row')
    const tile = screen.getByTestId('file-tile')
    await act(async () => {
      fireEvent.click(within(tile).getByTestId('file-row-select'))
    })
    expect(screen.getByTestId('files-batch-delete').textContent).toContain('(1)')
  })

  it('restores tab, view, search, sort and scroll after unmount and reopen', async () => {
    const { unmount } = render(<FilesPage />)
    await screen.findByText('doc.txt')

    await act(async () => {
      fireEvent.click(screen.getByText('files.all'))
    })
    await screen.findByText('imported.bin')
    await act(async () => {
      fireEvent.change(screen.getByPlaceholderText('common.search'), { target: { value: 'imported' } })
    })
    await act(async () => {
      fireEvent.click(sortControl('size'))
    })
    await act(async () => {
      fireEvent.click(sortControl('size'))
    })
    scrollTo(420)

    expect(getFilesSessionSnapshot()).toEqual({
      fileType: 'all',
      viewMode: 'list',
      search: 'imported',
      sortField: 'size',
      sortOrder: 'asc'
    })
    unmount()

    render(<FilesPage />)
    await screen.findByText('imported.bin')
    expect(screen.getByPlaceholderText('common.search')).toHaveValue('imported')
    expect(categoryButton('files.all')).toHaveAttribute('aria-pressed', 'true')
    expect(sortControl('size')).toBeInTheDocument()
    expect(screen.getByTestId('files-sort-size').closest('[role="columnheader"]')).toHaveAttribute(
      'aria-sort',
      'ascending'
    )
    expect(scroller().scrollTop).toBe(420)
  })

  it('keeps the scroll offset separate per tab', async () => {
    render(<FilesPage />)
    await screen.findByText('doc.txt')
    scrollTo(120)

    await act(async () => {
      fireEvent.click(screen.getByText('files.all'))
    })
    await screen.findByText('imported.bin')
    expect(scroller().scrollTop).toBe(0)
    scrollTo(500)

    await act(async () => {
      fireEvent.click(screen.getByText('files.document'))
    })
    await screen.findByText('doc.txt')
    expect(scroller().scrollTop).toBe(120)

    await act(async () => {
      fireEvent.click(screen.getByText('files.all'))
    })
    await screen.findByText('imported.bin')
    expect(scroller().scrollTop).toBe(500)
  })

  it('does not restore the row selection', async () => {
    const { unmount } = render(<FilesPage />)
    await screen.findByText('doc.txt')
    await act(async () => {
      fireEvent.click(screen.getByText('files.all'))
    })
    await screen.findByText('imported.bin')
    await act(async () => {
      fireEvent.click(screen.getAllByTestId('file-row-select')[0])
    })
    expect(screen.getByTestId('files-batch-delete')).not.toBeDisabled()
    unmount()

    render(<FilesPage />)
    await screen.findByText('imported.bin')
    expect(screen.queryByTestId('files-batch-delete')).not.toBeInTheDocument()
    screen.getAllByTestId('file-row-select').forEach((box) => expect(box).not.toBeChecked())
  })

  it('starts from defaults when there is no history', async () => {
    render(<FilesPage />)
    await screen.findByText('doc.txt')
    expect(screen.getByPlaceholderText('common.search')).toHaveValue('')
    expect(categoryButton('files.document')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('files-sort-created').closest('[role="columnheader"]')).toHaveAttribute(
      'aria-sort',
      'descending'
    )
    expect(screen.getByTestId('files-sort-size').closest('[role="columnheader"]')).not.toHaveAttribute('aria-sort')
    // Toolbar sort buttons are gone: no button carries the old sort labels.
    expect(screen.queryByRole('button', { name: 'created_at' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'size' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'name' })).not.toBeInTheDocument()
    expect(screen.getByTestId('files-view-list')).toHaveAttribute('aria-pressed', 'true')
    expect(scroller().scrollTop).toBe(0)
  })

  it('keeps the tab offset when the filtered result is empty', async () => {
    render(<FilesPage />)
    await screen.findByText('doc.txt')
    scrollTo(300)

    await act(async () => {
      fireEvent.change(screen.getByPlaceholderText('common.search'), { target: { value: 'zzz-no-match' } })
    })
    expect(await screen.findByTestId('files-empty')).toBeInTheDocument()

    await act(async () => {
      fireEvent.change(screen.getByPlaceholderText('common.search'), { target: { value: '' } })
    })
    await screen.findByText('doc.txt')
    expect(scroller().scrollTop).toBe(300)
  })

  it('does not re-apply the restored offset when the list changes', async () => {
    render(<FilesPage />)
    await screen.findByText('doc.txt')
    scrollTo(250)

    await act(async () => {
      fireEvent.click(sortControl('size'))
    })
    scrollTo(50)
    // A remembered value that differs from the live offset: a restore effect
    // that wrongly re-runs on the list change would jump to 400, not stay at 50.
    rememberFilesTabScroll('document', 'list', 400)
    await act(async () => {
      fireEvent.click(sortControl('name'))
    })
    expect(scroller().scrollTop).toBe(50)
  })

  it('sorts by clicking header columns: field switch, direction toggle, arrow state', async () => {
    render(<FilesPage />)
    await screen.findByText('doc.txt')
    await act(async () => {
      fireEvent.click(screen.getByText('files.all'))
    })
    await screen.findByText('imported.bin')
    // Default: created_at desc (null created_at sorts last) -> 2024-03 raw.png first.
    expect(firstRowName()).toBe('raw.png')
    expect(screen.getByTestId('files-sort-created').closest('[role="columnheader"]')).toHaveAttribute(
      'aria-sort',
      'descending'
    )
    expect(screen.getByTestId('files-sort-created').querySelector('[data-sort-arrow="desc"]')).not.toBeNull()

    // Click Size (new field): desc by size -> raw.png (400) still first, arrow moves to Size.
    await act(async () => {
      fireEvent.click(sortControl('size'))
    })
    expect(screen.getByTestId('files-sort-size').closest('[role="columnheader"]')).toHaveAttribute(
      'aria-sort',
      'descending'
    )
    expect(screen.getByTestId('files-sort-size').querySelector('[data-sort-arrow="desc"]')).not.toBeNull()
    expect(screen.getByTestId('files-sort-created').querySelector('[data-sort-arrow]')).toBeNull()

    // Click Size again (current column): toggle to asc -> doc.txt (100) first, arrow flips.
    await act(async () => {
      fireEvent.click(sortControl('size'))
    })
    expect(firstRowName()).toBe('doc.txt')
    expect(screen.getByTestId('files-sort-size').querySelector('[data-sort-arrow="asc"]')).not.toBeNull()

    // Click Name (new field): desc by name -> raw.png first ('r' > 'p' > 'i' > 'd').
    await act(async () => {
      fireEvent.click(sortControl('name'))
    })
    expect(firstRowName()).toBe('raw.png')
    expect(screen.getByTestId('files-sort-name').querySelector('[data-sort-arrow="desc"]')).not.toBeNull()
    expect(screen.getByTestId('files-sort-size').querySelector('[data-sort-arrow]')).toBeNull()

    // Keyboard reachability: the control is a native <button> (focusable;
    // Enter/Space activation is native), so focus lands and click switches field.
    sortControl('size').focus()
    expect(document.activeElement).toBe(sortControl('size'))
    expect(sortControl('size').tagName).toBe('BUTTON')
  })

  it('clamps a restored offset to the scrollable range', async () => {
    rememberFilesTabScroll('document', 'list', 9999)
    render(<FilesPage />)
    await screen.findByText('doc.txt')
    expect(scroller().scrollTop).toBe(700)
  })
})
