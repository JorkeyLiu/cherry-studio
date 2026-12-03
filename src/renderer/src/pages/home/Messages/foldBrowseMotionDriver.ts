/**
 * Fold browse motion compatibility surface.
 *
 * The implementation moved to `heightMotionDriver`, the one generic
 * interruptible inline-height driver shared by fold browse, measured thinking
 * expansion and streamed-content growth. This module keeps the fold-specific
 * names (and their exact defaults/curve) so the fold gesture, its consumers
 * and its tests are unchanged.
 */
export type {
  HeightMotionHandle as FoldBrowseMotionHandle,
  HeightMotionOptions as FoldBrowseMotionOptions,
  HeightMotionScheduler as FoldBrowseMotionScheduler
} from './heightMotionDriver'
export {
  createCubicBezierEasing,
  DEFAULT_HEIGHT_MOTION_MS as FOLD_BROWSE_MOTION_MS,
  heightSpaceEasing as foldBrowseSpaceEasing,
  runHeightMotion as runFoldBrowseMotion
} from './heightMotionDriver'
