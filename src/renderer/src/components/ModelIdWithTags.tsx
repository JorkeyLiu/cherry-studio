import { useModelMetadataStatus } from '@renderer/hooks/useModelMetadataStatus'
import type { Model, Provider } from '@renderer/types'
import type { InputModality } from '@renderer/utils/inputModalities'
import { shouldShowModelId } from '@renderer/utils/modelDisplayName'
import { getModelPresentation, type ModelPresentation } from '@renderer/utils/modelPresentation'
import { memo, useMemo } from 'react'

import ModelNameWithId from './ModelNameWithId'
import ModelTagsWithLabel from './ModelTagsWithLabel'

interface ModelIdWithTagsProps {
  model: Model
  /** Exact owning provider when the caller already has it; otherwise strict resolution applies. */
  provider?: Provider | null
  /**
   * Pre-resolved row presentation owned by the caller. When provided no
   * metadata lookup runs in this component.
   */
  presentation?: ModelPresentation
  /** Pre-resolved compact modalities forwarded to the tags (empty list is a projection, not a miss). */
  modalities?: InputModality[]
  fontSize?: number
  showIdentifier?: boolean
  style?: React.CSSProperties
}

const ModelIdWithTags = ({
  ref,
  model,
  provider,
  presentation,
  modalities,
  fontSize = 14,
  showIdentifier = false,
  style
}: ModelIdWithTagsProps & { ref?: React.RefObject<HTMLDivElement> | null }) => {
  // Subscribe to cached-metadata transitions so a row that rendered before the
  // async snapshot arrived re-renders with the same presentation projection
  // (display name, canonical lab, capability icons) instead of staying raw.
  const metadataStatus = useModelMetadataStatus()
  const resolvedPresentation = useMemo(
    () => presentation ?? getModelPresentation(model, provider),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- metadataStatus re-reads the module snapshot after a cached transition
    [presentation, model, provider, metadataStatus]
  )
  // The original id stays secondary whenever the presented name differs from
  // it; callers may still force the name+id layout.
  const showId = showIdentifier || shouldShowModelId(resolvedPresentation.displayName, model.id)
  return (
    <div
      ref={ref}
      className="flex min-w-0 items-center gap-2.5 font-semibold text-(--color-text) leading-[1.2]"
      style={{ fontSize, ...style }}>
      {showId ? (
        <ModelNameWithId
          model={model}
          displayName={resolvedPresentation.displayName}
          className="flex min-w-0 flex-1 items-center gap-2"
          nameClassName="block min-w-0 shrink overflow-hidden text-ellipsis whitespace-nowrap leading-[1.3]"
          idClassName="min-w-0 max-w-[50%] shrink truncate font-mono text-(--color-text-3) text-[12px]! leading-[1.2]"
        />
      ) : (
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="block min-w-0 shrink overflow-hidden text-ellipsis whitespace-nowrap leading-[1.3]">
            {resolvedPresentation.displayName}
          </span>
        </div>
      )}
      <ModelTagsWithLabel
        model={model}
        provider={provider}
        modalities={modalities}
        size={11}
        style={{ flexShrink: 0 }}
      />
    </div>
  )
}

export default memo(ModelIdWithTags)
