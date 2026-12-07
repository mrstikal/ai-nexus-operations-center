'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { TourAnchorId } from '@nexus/contracts';

/**
 * F79 closed tour anchors. Screens place these attributes on their real
 * regions; manifest data never supplies a selector or inline behavior.
 */

export type TourHighlightStatus = 'idle' | 'searching' | 'found' | 'missing';

const HIGHLIGHT_CLASS = 'nexus-tour-highlight';
const RETRY_INTERVAL_MS = 500;
const MAX_ATTEMPTS = 20;

let activeHighlight: HTMLElement | null = null;

function clearHighlight(): void {
  activeHighlight?.classList.remove(HIGHLIGHT_CLASS);
  activeHighlight = null;
}

function anchorSelector(anchorId: TourAnchorId, anchorKey: string | null): string {
  const base = `[data-tour-anchor="${CSS.escape(anchorId)}"]`;
  return anchorKey === null
    ? base
    : `${base}[data-tour-anchor-key="${CSS.escape(anchorKey)}"]`;
}

function isVisible(element: HTMLElement): boolean {
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function focusableWithin(element: HTMLElement): HTMLElement | null {
  if (element.matches('a[href], button, input, select, textarea, [tabindex]')) {
    return element;
  }
  return element.querySelector<HTMLElement>(
    'a[href], button, input, select, textarea, [tabindex]',
  );
}

export interface TourHighlight {
  readonly status: TourHighlightStatus;
  /** Scroll to and outline the current step anchor; retries for up to 10 s. */
  readonly show: () => void;
}

/**
 * Finds the first visible element for the closed anchor id (plus optional
 * key), scrolls it to the center and outlines it. A missing anchor degrades to
 * a bounded missing status so the dock can offer the retry guidance.
 */
export function useTourHighlight(input: {
  readonly anchorId: TourAnchorId | null;
  readonly anchorKey: string | null;
  /** Step/screen identity; a change cancels a pending search and outline. */
  readonly scopeKey: string;
}): TourHighlight {
  const { anchorId, anchorKey, scopeKey } = input;
  const [status, setStatus] = useState<TourHighlightStatus>('idle');
  const [generation, setGeneration] = useState(0);
  const latest = useRef({ anchorId, anchorKey, scopeKey });
  latest.current = { anchorId, anchorKey, scopeKey };
  const scopeVersion = useRef(0);

  useEffect(() => {
    scopeVersion.current += 1;
    clearHighlight();
    setStatus('idle');
  }, [anchorId, anchorKey, scopeKey]);

  useEffect(() => {
    if (generation === 0) {
      return;
    }
    const requestedScope = scopeVersion.current;
    const requested = latest.current;
    if (requested.anchorId === null) {
      setStatus('missing');
      return;
    }
    const selector = anchorSelector(requested.anchorId, requested.anchorKey);
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let cancelled = false;
    let attempts = 0;
    let timer: number | null = null;

    const finish = (found: HTMLElement | null): void => {
      if (cancelled || scopeVersion.current !== requestedScope) {
        return;
      }
      if (found === null) {
        setStatus('missing');
        return;
      }
      clearHighlight();
      activeHighlight = found;
      found.classList.add(HIGHLIGHT_CLASS);
      found.scrollIntoView({
        behavior: reducedMotion ? 'auto' : 'smooth',
        block: 'center',
      });
      focusableWithin(found)?.focus({ preventScroll: true });
      setStatus('found');
    };

    const attempt = (): void => {
      if (cancelled || scopeVersion.current !== requestedScope) {
        return;
      }
      const candidate = Array.from(
        document.querySelectorAll<HTMLElement>(selector),
      ).find(isVisible);
      if (candidate !== undefined) {
        finish(candidate);
        return;
      }
      attempts += 1;
      if (attempts >= MAX_ATTEMPTS) {
        finish(null);
        return;
      }
      timer = window.setTimeout(attempt, RETRY_INTERVAL_MS);
    };

    setStatus('searching');
    attempt();
    return () => {
      cancelled = true;
      if (timer !== null) {
        window.clearTimeout(timer);
      }
      clearHighlight();
    };
  }, [generation]);

  const show = useCallback(() => {
    setGeneration((value) => value + 1);
  }, []);

  return { status, show };
}
