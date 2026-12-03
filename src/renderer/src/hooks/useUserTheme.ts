import { useAppSelector } from '@renderer/store'
import type { UserTheme } from '@renderer/store/settings'

export default function useUserTheme() {
  const userTheme = useAppSelector((state) => state.settings.userTheme)

  const initUserTheme = (theme: UserTheme = userTheme) => {
    // Set font family CSS variables (accent theme colors are retired in favor of neutral monochrome tokens)
    document.documentElement.style.setProperty('--user-font-family', `'${theme.userFontFamily}'`)
    document.documentElement.style.setProperty('--user-code-font-family', `'${theme.userCodeFontFamily}'`)
  }

  return { initUserTheme }
}
