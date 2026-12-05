/**
 * Message-selection region identity.
 *
 * The chat scroll host (`#messages`) is the functional focus landing of edit
 * mode: a message gesture hands focus here so edit-mode clipboard/navigation
 * keys belong to the selection instead of a previously focused composer or
 * editor. Identity lives in ONE dependency-free place: the message view
 * declares it, the central pointer policy reads the declaration, and the
 * edit-mode focus handoff asks the predicate instead of inferring the region
 * from scattered DOM state. This module imports nothing from the app or the
 * policy, so both sides may depend on it without a cycle.
 */

/** Stable element id of the chat scroll host. */
export const MESSAGE_SELECTION_ROOT_ID = 'messages'

/**
 * Declaration attribute set by the message view while edit mode is active.
 *
 * Mode-scoped on purpose: the pointer policy only needs to know that a
 * pointer-landed focus on the region is deliberate while the region is
 * functional. The handoff uses the stable id instead, because it must still
 * recognize the region while the mode is being turned off.
 */
export const MESSAGE_SELECTION_ROOT_ATTRIBUTE = 'data-message-selection-root'

/** The stable region root element, when the chat view is mounted. */
export function getMessageSelectionRoot(): HTMLElement | null {
  return document.getElementById(MESSAGE_SELECTION_ROOT_ID)
}

/**
 * True only when `active` IS the message-selection root.
 *
 * This is an identity test, not an ownership policy: body/null mean "no
 * owner", and a real editor, overlay or other functional control is an owner
 * of its own even when it lives inside the region's subtree. Callers decide
 * what "no owner" means for their handoff.
 */
export function isMessageSelectionRoot(active: Element | null): boolean {
  const root = getMessageSelectionRoot()
  return active !== null && root !== null && active === root
}
