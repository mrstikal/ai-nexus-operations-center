'use client';

import {
  createContext,
  useContext,
  useEffect,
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
}

const RuntimeModeContext = createContext<RuntimeModeValue>({
  capabilities: null,
  error: null,
});

export function RuntimeModeProvider({ children }: { readonly children: ReactNode }) {
  const [value, setValue] = useState<RuntimeModeValue>({
    capabilities: null,
    error: null,
  });

  useEffect(() => {
    let active = true;
    void fetch('/api/v1/admin/runtime-capabilities', {
      cache: 'no-store',
      credentials: 'same-origin',
    })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(`Runtime capabilities returned ${response.status}`);
        }
        return (await response.json()) as RuntimeCapabilitiesView;
      })
      .then((capabilities) => {
        if (active) {
          setValue({ capabilities, error: null });
        }
      })
      .catch((error: unknown) => {
        if (active) {
          setValue({
            capabilities: null,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      });
    return () => {
      active = false;
    };
  }, []);

  return (
    <RuntimeModeContext.Provider value={value}>{children}</RuntimeModeContext.Provider>
  );
}

export function useRuntimeMode(): RuntimeModeValue {
  return useContext(RuntimeModeContext);
}
