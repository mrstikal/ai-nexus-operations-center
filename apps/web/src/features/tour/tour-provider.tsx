'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { ReactNode } from 'react';
import type { SandboxSummary } from '@nexus/contracts';
import {
  clearTourState,
  getSessionStorage,
  readTourState,
  type DemoTourState,
} from './tour-storage';
import {
  createEpochGuard,
  restoredTourMatchesSandbox,
  type TourEpochGuard,
} from './tour-state';

export interface TourSessionAccount {
  readonly displayName: string;
  readonly username: string;
  readonly roles: readonly string[];
  readonly expiresAt: string | null;
}

export interface TourSessionInfo {
  readonly account: TourSessionAccount;
  readonly sandbox: SandboxSummary | null;
}

export interface TourScreenRegistration {
  readonly screen: string;
  readonly key?: string | null;
}

export interface TourProviderValue {
  /** Structurally valid stored progress; not yet reconciled with a catalog. */
  readonly restored: DemoTourState | null;
  readonly storageAvailable: boolean;
  readonly session: TourSessionInfo | null;
  readonly activeScreen: TourScreenRegistration | null;
  readonly registerSession: (session: TourSessionInfo) => () => void;
  readonly registerScreen: (registration: TourScreenRegistration) => () => void;
  readonly getEpoch: () => number;
  readonly advanceEpoch: () => number;
}

const TourContext = createContext<TourProviderValue | null>(null);

function sessionSignature(session: TourSessionInfo): string {
  return [
    session.account.username,
    session.account.expiresAt ?? '',
    session.account.roles.join(','),
    session.sandbox?.id ?? '',
    session.sandbox?.status ?? '',
    session.sandbox?.businessEffectiveAt ?? '',
  ].join('|');
}

/**
 * Root provider for the demo tour player. In F75 it is deliberately inert:
 * it restores structurally valid per-tab state, tracks the authenticated
 * session/screen and invalidates epochs, but performs no catalog/progress
 * reads, timers or automatic navigation.
 */
export function TourProvider({ children }: { readonly children: ReactNode }) {
  const [restored, setRestored] = useState<DemoTourState | null>(null);
  const [storageAvailable, setStorageAvailable] = useState(true);
  const [session, setSession] = useState<TourSessionInfo | null>(null);
  const [activeScreen, setActiveScreen] = useState<TourScreenRegistration | null>(null);
  const [epochGuard] = useState<TourEpochGuard>(createEpochGuard);
  const sessionRef = useRef<TourSessionInfo | null>(null);
  const generationRef = useRef(0);
  const screenRef = useRef<TourScreenRegistration | null>(null);

  useEffect(() => {
    const storage = getSessionStorage();
    if (storage === null) {
      setStorageAvailable(false);
      return;
    }
    const read = readTourState(storage);
    if (read.outcome === 'unavailable') {
      setStorageAvailable(false);
      return;
    }
    setRestored(read.state);
  }, []);

  useEffect(() => {
    if (restored === null) {
      return;
    }
    const sandboxId = session?.sandbox?.id ?? null;
    if (!restoredTourMatchesSandbox(restored, sandboxId)) {
      clearTourState(getSessionStorage());
      setRestored(null);
      epochGuard.advance();
    }
  }, [restored, session, epochGuard]);

  const registerSession = useCallback(
    (next: TourSessionInfo) => {
      const generation = generationRef.current + 1;
      generationRef.current = generation;
      const previous = sessionRef.current;
      const sandboxChanged =
        previous !== null &&
        (previous.sandbox?.id ?? null) !== (next.sandbox?.id ?? null);
      if (sandboxChanged) {
        clearTourState(getSessionStorage());
        setRestored(null);
        epochGuard.advance();
      } else if (
        previous !== null &&
        sessionSignature(previous) !== sessionSignature(next)
      ) {
        epochGuard.advance();
      }
      sessionRef.current = next;
      setSession(next);
      return () => {
        queueMicrotask(() => {
          if (generationRef.current !== generation) {
            return;
          }
          generationRef.current += 1;
          sessionRef.current = null;
          epochGuard.advance();
          setSession(null);
        });
      };
    },
    [epochGuard],
  );

  const registerScreen = useCallback((registration: TourScreenRegistration) => {
    screenRef.current = registration;
    setActiveScreen(registration);
    return () => {
      if (screenRef.current === registration) {
        screenRef.current = null;
        setActiveScreen(null);
      }
    };
  }, []);

  const getEpoch = useCallback(() => epochGuard.current(), [epochGuard]);
  const advanceEpoch = useCallback(() => epochGuard.advance(), [epochGuard]);

  const value = useMemo<TourProviderValue>(
    () => ({
      restored,
      storageAvailable,
      session,
      activeScreen,
      registerSession,
      registerScreen,
      getEpoch,
      advanceEpoch,
    }),
    [
      restored,
      storageAvailable,
      session,
      activeScreen,
      registerSession,
      registerScreen,
      getEpoch,
      advanceEpoch,
    ],
  );

  return <TourContext.Provider value={value}>{children}</TourContext.Provider>;
}

export function useTourProvider(): TourProviderValue {
  const value = useContext(TourContext);
  if (value === null) {
    throw new Error('The demo tour provider is not mounted.');
  }
  return value;
}

export function useTourSessionRegistration(): (
  session: TourSessionInfo,
) => () => void {
  return useTourProvider().registerSession;
}
