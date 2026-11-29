'use client';

import {
  createContext,
  useCallback,
  useContext,
  useState,
  type ReactNode,
} from 'react';

export interface RuntimeCapabilitiesView {
  readonly mode: 'replay' | 'live';
  readonly liveReady: boolean;
  readonly consequentialLive: boolean;
  readonly disabledReason: string | null;
  readonly sandboxId: string;
  readonly businessDate: string;
  readonly features: {
    readonly revision: string;
    readonly consequentialLive: boolean;
    readonly liveChat: boolean;
    readonly liveVision: boolean;
    readonly liveEmbeddings: boolean;
    readonly liveReviewer: boolean;
  };
  readonly validation: {
    readonly configRevision: string;
    readonly status: string;
    readonly keyConfigured: boolean;
    readonly checkedAt: string | null;
    readonly expiresAt: string | null;
    readonly privacyZdrOnly: boolean;
  } | null;
}

interface RuntimeModeValue {
  readonly capabilities: RuntimeCapabilitiesView | null;
  readonly error: string | null;
  /**
   * Fetches runtime capabilities. Consumers mounted in the authenticated shell
   * call this on mount; the root provider never probes the endpoint on its own,
   * so the login page (which has no session) makes no failing request.
   */
  readonly refresh: () => void;
}

const RuntimeModeContext = createContext<RuntimeModeValue>({
  capabilities: null,
  error: null,
  refresh: () => undefined,
});

export function RuntimeModeProvider({ children }: { readonly children: ReactNode }) {
  const [value, setValue] = useState<{
    capabilities: RuntimeCapabilitiesView | null;
    error: string | null;
  }>({
    capabilities: null,
    error: null,
  });

  const refresh = useCallback((): void => {
    void (async () => {
      try {
        const response = await fetch('/api/v1/admin/runtime-capabilities', {
          cache: 'no-store',
          credentials: 'same-origin',
        });
        if (!response.ok) {
          throw new Error(`Runtime capabilities returned ${response.status}`);
        }
        const capabilities = (await response.json()) as RuntimeCapabilitiesView;
        setValue({ capabilities, error: null });
      } catch (error: unknown) {
        setValue({
          capabilities: null,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })();
  }, []);

  return (
    <RuntimeModeContext.Provider value={{ ...value, refresh }}>
      {children}
    </RuntimeModeContext.Provider>
  );
}

export function useRuntimeMode(): RuntimeModeValue {
  return useContext(RuntimeModeContext);
}
