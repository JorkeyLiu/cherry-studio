import { useCodeStyle } from '@renderer/context/CodeStyleProvider'
import type { HighlightChunkResult } from '@renderer/services/ShikiStreamService'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ThemedToken } from 'shiki/core'

interface HighlightRequest {
  content: string
  language: string
  callerId: string
  highlight: (content: string, language: string, callerId: string) => Promise<HighlightChunkResult>
  generation: number
}

interface UseCodeHighlightOptions {
  rawLines: string[]
  language: string
  callerId: string
}

interface UseCodeHighlightReturn {
  tokenLines: ThemedToken[][]
  highlightLines: (count?: number) => Promise<void>
  resetHighlight: () => void
}

/**
 * 用于 shiki 流式代码高亮
 */
export const useCodeHighlight = ({ rawLines, language, callerId }: UseCodeHighlightOptions): UseCodeHighlightReturn => {
  const { activeShikiTheme, highlightStreamingCode, cleanupTokenizers } = useCodeStyle()
  const [tokenLines, setTokenLines] = useState<ThemedToken[][]>([])
  const processingRef = useRef(false)
  const latestRequestRef = useRef<HighlightRequest | null>(null)
  const tokenLinesCountRef = useRef(0)
  const generationRef = useRef(0)
  const generationLanguageRef = useRef(language)
  // The last content that actually produced tokens in the current generation.
  // Callers may legitimately ask twice for the same target (a coalesced stream
  // commit and a coalesced scroll window overlap), so this is what keeps those
  // overlapping asks from tokenizing the same text again.
  const committedRequestRef = useRef<{ content: string; generation: number } | null>(null)
  const shikiThemeRef = useRef(activeShikiTheme)
  // The debounced caller recreates `highlightLines` only when the context
  // service changes, not on every streamed line. Always read the newest lines.
  const rawLinesRef = useRef(rawLines)
  rawLinesRef.current = rawLines

  const invalidateLanguage = useCallback((nextLanguage: string) => {
    if (generationLanguageRef.current === nextLanguage) return
    generationLanguageRef.current = nextLanguage
    generationRef.current += 1
    tokenLinesCountRef.current = 0
    setTokenLines([])
  }, [])

  // A language switch invalidates tokens from the previous tokenizer even if
  // no new highlight request has arrived yet.
  useEffect(() => {
    invalidateLanguage(language)
  }, [language, invalidateLanguage])

  useEffect(() => {
    tokenLinesCountRef.current = tokenLines.length
  }, [tokenLines])

  const highlightLines = useCallback(
    async (count?: number) => {
      const lines = rawLinesRef.current
      const targetCount = count === undefined ? lines.length : Math.min(count, lines.length)

      // 数量相等也可能内容不同，交给 ShikiStreamService 处理
      if (targetCount < tokenLinesCountRef.current) return

      const currentContent = lines.slice(0, targetCount).join('\n').trimEnd()

      // Guard against a caller holding a pre-switch callback.
      invalidateLanguage(language)

      const committed = committedRequestRef.current
      if (committed && committed.generation === generationRef.current && committed.content === currentContent) {
        return
      }

      // The pending request carries its own language and highlighter: the loop
      // started under the old language must not tokenize new content with its
      // stale closure.
      latestRequestRef.current = {
        content: currentContent,
        language,
        callerId,
        highlight: highlightStreamingCode,
        generation: generationRef.current
      }

      // 如果正在处理，先跳出，等到完成后会检查是否有新内容
      if (processingRef.current) return

      processingRef.current = true

      try {
        // 循环处理，确保会处理最新内容
        while (latestRequestRef.current !== null) {
          const request = latestRequestRef.current
          latestRequestRef.current = null

          const result = await request.highlight(request.content, request.language, request.callerId)

          // A newer generation supersedes this result entirely. The tokenizer
          // is a singleton per caller, and the superseded request may have
          // written its own state into it after it settled (a cache keyed by
          // the same content), so that state is removed before the newest
          // request is drained - otherwise the newest request could be
          // answered from the stale cache with no tokens at all.
          if (request.generation !== generationRef.current) {
            cleanupTokenizers(request.callerId)
            continue
          }

          // 如有结果，更新 tokenLines
          if (result.lines.length > 0 || result.recall !== 0) {
            committedRequestRef.current = { content: request.content, generation: request.generation }
            setTokenLines((prev) => {
              return result.recall === -1
                ? result.lines
                : [...prev.slice(0, Math.max(0, prev.length - result.recall)), ...result.lines]
            })
          }
        }
      } finally {
        processingRef.current = false
      }
    },
    [callerId, cleanupTokenizers, highlightStreamingCode, invalidateLanguage, language]
  )

  const resetHighlight = useCallback(() => {
    generationRef.current += 1
    // The tokens are dropped: a request issued after this boundary must not be
    // rejected by the "already covered" checks, not even before the cleared
    // token state has been committed.
    tokenLinesCountRef.current = 0
    committedRequestRef.current = null
    cleanupTokenizers(callerId)
    setTokenLines([])
  }, [callerId, cleanupTokenizers])

  // 主题变化时强制重新高亮。An effective theme switch starts a new highlight
  // generation: tokens of the previous theme are dropped and any in-flight
  // result of the old theme is discarded. The caller owns the follow-up request
  // because only it knows the visible target, so it must issue one in the same
  // commit. Effects here are registered before the caller's effects, so the
  // generation bump and the token reset are already in place when the caller's
  // effect asks for the visible target again.
  useEffect(() => {
    if (shikiThemeRef.current !== activeShikiTheme) {
      shikiThemeRef.current = activeShikiTheme
      resetHighlight()
    }
  }, [activeShikiTheme, resetHighlight])

  // 组件卸载时清理资源
  useEffect(() => {
    return () => {
      // Unmount is a generation boundary too: a late result must neither commit
      // nor keep tokenizer state alive.
      generationRef.current += 1
      cleanupTokenizers(callerId)
    }
  }, [callerId, cleanupTokenizers])

  return {
    tokenLines,
    highlightLines,
    resetHighlight
  }
}
