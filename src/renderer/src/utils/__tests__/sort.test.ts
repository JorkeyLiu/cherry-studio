import { describe, expect, it } from 'vitest'

import { droppableReorder, selectDefaultTopic, selectTopicAfterRemoval, sortByEnglishFirst } from '../sort'

describe('sort', () => {
  describe('droppableReorder', () => {
    it('should reorder elements by moving single element forward', () => {
      const list = [1, 2, 3, 4, 5]
      const result = droppableReorder(list, 0, 2)
      expect(result).toEqual([2, 3, 1, 4, 5])
    })

    it('should reorder elements by moving single element backward', () => {
      const list = [1, 2, 3, 4, 5]
      const result = droppableReorder(list, 4, 1)
      expect(result).toEqual([1, 5, 2, 3, 4])
    })

    it('should support multi-element drag reordering while preserving group order', () => {
      const list = [1, 2, 3, 4, 5]
      const result = droppableReorder(list, 1, 3, 2)
      // 移动 [2,3] 到 '4' 后面，结果应为 [1, 4, 2, 3, 5]
      expect(result).toEqual([1, 4, 2, 3, 5])
    })

    it('should handle complex multi-element reordering while preserving group order', () => {
      const list = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
      const result = droppableReorder(list, 2, 5, 3)
      // 移动 [c,d,e] 到 'f' 后面，结果应为 ['a', 'b', 'f', 'c', 'd', 'e', 'g']
      expect(result).toEqual(['a', 'b', 'f', 'c', 'd', 'e', 'g'])
    })

    it('should maintain internal order of multi-element group when moving forward', () => {
      const list = [1, 2, 3, 4, 5, 6, 7]
      const result = droppableReorder(list, 1, 5, 3)
      // 移动 [2,3,4] 到 '6' 后面，结果应为 [1,5,6,2,3,4,7]
      expect(result).toEqual([1, 5, 6, 2, 3, 4, 7])
    })

    it('should maintain internal order of multi-element group when moving backward', () => {
      const list = [1, 2, 3, 4, 5, 6, 7]
      const result = droppableReorder(list, 4, 1, 3)
      // 移动 [5,6,7] 到 '2' 前面，结果应为 [1,5,6,7,2,3,4]
      expect(result).toEqual([1, 5, 6, 7, 2, 3, 4])
    })

    it('should handle empty list', () => {
      const list: number[] = []
      const result = droppableReorder(list, 0, 0)
      expect(result).toEqual([])
    })

    it('should not modify original list', () => {
      const list = [1, 2, 3, 4, 5]
      const originalList = [...list]
      droppableReorder(list, 0, 2)
      expect(list).toEqual(originalList)
    })

    it('should handle string list', () => {
      const list = ['a', 'b', 'c', 'd']
      const result = droppableReorder(list, 0, 2)
      expect(result).toEqual(['b', 'c', 'a', 'd'])
    })

    it('should handle object list', () => {
      const list = [{ id: 1 }, { id: 2 }, { id: 3 }]
      const result = droppableReorder(list, 0, 2)
      expect(result).toEqual([{ id: 2 }, { id: 3 }, { id: 1 }])
    })
  })

  describe('sortByEnglishFirst', () => {
    it('should place English characters before non-English', () => {
      expect(sortByEnglishFirst('apple', '苹果')).toBe(-1)
      expect(sortByEnglishFirst('苹果', 'apple')).toBe(1)
    })

    it('should sort two English strings alphabetically', () => {
      const result = sortByEnglishFirst('banana', 'apple')
      expect(result).toBeGreaterThan(0) // 'banana' comes after 'apple'
    })

    it('should sort two non-English strings using localeCompare', () => {
      const result = sortByEnglishFirst('苹果', '香蕉')
      // 由于依赖localeCompare，具体结果取决于当前环境，但应该是一致的
      expect(typeof result).toBe('number')
    })

    it('should handle empty strings', () => {
      expect(sortByEnglishFirst('', 'a')).toBeGreaterThan(0) // 空字符串不是英文字母开头
      expect(sortByEnglishFirst('a', '')).toBeLessThan(0)
    })

    it('should handle strings starting with numbers', () => {
      expect(sortByEnglishFirst('1apple', 'apple')).toBeGreaterThan(0) // 数字不算英文字母
      expect(sortByEnglishFirst('apple', '1apple')).toBeLessThan(0)
    })

    it('should handle uppercase and lowercase English letters', () => {
      expect(sortByEnglishFirst('Apple', 'banana')).toBeLessThan(0) // 大写字母也是英文
      expect(sortByEnglishFirst('apple', 'Banana')).toBeLessThan(0) // 按字母顺序排序
    })

    it('should handle special characters', () => {
      expect(sortByEnglishFirst('#apple', 'banana')).toBeGreaterThan(0) // 特殊字符不算英文字母
      expect(sortByEnglishFirst('apple', '#banana')).toBeLessThan(0)
    })
  })
})

describe('selectDefaultTopic', () => {
  const topic = (id: string, pinned?: boolean) => ({ id, pinned })

  it('returns the first ordinary topic when pinned topics lead', () => {
    const topics = [topic('p1', true), topic('o1'), topic('o2')]
    expect(selectDefaultTopic(topics)?.id).toBe('o1')
  })

  it('keeps ordinary order across multiple ordinary topics', () => {
    const topics = [topic('p1', true), topic('o1'), topic('o2'), topic('o3')]
    expect(selectDefaultTopic(topics)?.id).toBe('o1')
  })

  it('falls back to topics[0] when every topic is pinned', () => {
    const topics = [topic('p1', true), topic('p2', true)]
    expect(selectDefaultTopic(topics)?.id).toBe('p1')
  })

  it('treats an unset pinned flag as ordinary', () => {
    const topics = [topic('o1'), topic('o2')]
    expect(selectDefaultTopic(topics)?.id).toBe('o1')
  })

  it('returns undefined for an empty list', () => {
    expect(selectDefaultTopic([])).toBeUndefined()
  })

  it('keeps a still-valid remembered id, including a pinned one', () => {
    const topics = [topic('p1', true), topic('o1'), topic('o2')]
    expect(selectDefaultTopic(topics, 'p1')?.id).toBe('p1')
    expect(selectDefaultTopic(topics, 'o2')?.id).toBe('o2')
  })

  it('falls back to the default when the remembered id is stale', () => {
    const topics = [topic('p1', true), topic('o1')]
    expect(selectDefaultTopic(topics, 'gone')?.id).toBe('o1')
  })
})

describe('selectTopicAfterRemoval', () => {
  const topic = (id: string, pinned?: boolean) => ({ id, pinned })

  it('keeps the selection when a non-active topic is removed', () => {
    const remaining = [topic('p1', true), topic('o1')]
    expect(selectTopicAfterRemoval(remaining, 'o2', 'o1')).toBeUndefined()
    expect(selectTopicAfterRemoval(remaining, new Set(['o2']), 'o1')).toBeUndefined()
  })

  it('moves to the first remaining ordinary topic when the active one is removed', () => {
    const remaining = [topic('p1', true), topic('o2'), topic('o3')]
    expect(selectTopicAfterRemoval(remaining, 'o1', 'o1')?.id).toBe('o2')
    expect(selectTopicAfterRemoval(remaining, new Set(['o1', 'o3']), 'o1')?.id).toBe('o2')
  })

  it('falls back to the first remaining topic when every survivor is pinned', () => {
    const remaining = [topic('p1', true), topic('p2', true)]
    expect(selectTopicAfterRemoval(remaining, 'o1', 'o1')?.id).toBe('p1')
  })

  it('returns undefined when the active topic is unknown or nothing remains', () => {
    expect(selectTopicAfterRemoval([topic('o1')], 'o2')).toBeUndefined()
    expect(selectTopicAfterRemoval([], 'o1', 'o1')).toBeUndefined()
  })
})
