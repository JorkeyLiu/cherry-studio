import { CloudServerOutlined, CloudSyncOutlined } from '@ant-design/icons'
import { FileText, FolderCog } from 'lucide-react'

/**
 * Single source for the data-settings sections: keys, route segments, i18n
 * titles and icons. The settings rail renders these as its expandable data
 * branch and DataSettings renders the matching panels/routes from the same
 * list, so the two surfaces can never drift apart.
 *
 * The divider group keys below are retained as data only: their captions are
 * no longer rendered anywhere (the section labels themselves carry the
 * grouping), which keeps the locale keys stable without dead render code.
 */
export const SECTION_GROUPS = [
  { key: 'basic', titleKey: 'settings.data.divider.basic' },
  { key: 'cloud_storage', titleKey: 'settings.data.divider.cloud_storage' },
  { key: 'export_settings', titleKey: 'settings.data.divider.export_settings' }
] as const

export const DATA_SECTION_LINKS = [
  {
    key: 'data',
    group: 'basic',
    segment: '',
    titleKey: 'settings.data.data.title',
    icon: <FolderCog size={16} />
  },
  {
    key: 'local_backup',
    group: 'cloud_storage',
    segment: 'local-backup',
    titleKey: 'settings.data.local.title',
    icon: <FolderCog size={16} />
  },
  {
    key: 'webdav',
    group: 'cloud_storage',
    segment: 'webdav',
    titleKey: 'settings.data.webdav.title',
    icon: <CloudSyncOutlined style={{ fontSize: 16 }} />
  },
  {
    key: 's3',
    group: 'cloud_storage',
    segment: 's3',
    titleKey: 'settings.data.s3.title.label',
    icon: <CloudServerOutlined style={{ fontSize: 16 }} />
  },
  {
    key: 'export_options',
    group: 'export_settings',
    segment: 'export-options',
    titleKey: 'settings.data.export_options.title',
    icon: <FileText size={16} />
  }
] as const

export type DataSectionKey = (typeof DATA_SECTION_LINKS)[number]['key']

const INDEX_SECTION_KEY: DataSectionKey = DATA_SECTION_LINKS[0].key

/** Active data section for a full settings pathname; null outside the data
 *  branch so an expanded data group never marks its index item active while
 *  another panel is current. Unknown segments under /data fall back to index. */
export const activeDataSectionKeyFor = (pathname: string): DataSectionKey | null => {
  if (!pathname.startsWith('/settings/data')) return null
  const segment =
    pathname
      .replace(/^\/settings\/data\/?/, '')
      .split('/')
      .filter(Boolean)[0] ?? ''
  return DATA_SECTION_LINKS.find((section) => section.segment === segment)?.key ?? INDEX_SECTION_KEY
}
