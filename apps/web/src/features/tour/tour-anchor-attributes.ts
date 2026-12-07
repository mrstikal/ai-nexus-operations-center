import type { TourAnchorId } from '@nexus/contracts';

/**
 * Pure attribute helper for the closed tour anchors. It has no React or DOM
 * dependency so both server-rendered screens and client components can place
 * the same contractual attributes.
 */
export interface TourAnchorAttributes {
  readonly 'data-tour-anchor': TourAnchorId;
  readonly 'data-tour-anchor-key'?: string;
}

export function tourAnchorProps(
  anchorId: TourAnchorId,
  anchorKey?: string | null,
): TourAnchorAttributes {
  return anchorKey === undefined || anchorKey === null
    ? { 'data-tour-anchor': anchorId }
    : { 'data-tour-anchor': anchorId, 'data-tour-anchor-key': anchorKey };
}
