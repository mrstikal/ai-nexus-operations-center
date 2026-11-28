'use client';

import { useId, useRef } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';

export interface TabDefinition {
  readonly key: string;
  readonly label: string;
  readonly panel: ReactNode;
}

export interface TabsProps {
  readonly tabs: readonly TabDefinition[];
  readonly activeKey: string;
  readonly onChange: (key: string) => void;
  readonly label: string;
  readonly testId?: string;
}

export function Tabs({ tabs, activeKey, onChange, label, testId }: TabsProps) {
  const baseId = useId();
  const refs = useRef(new Map<string, HTMLButtonElement>());

  const move = (direction: -1 | 1): void => {
    const index = tabs.findIndex((tab) => tab.key === activeKey);
    const next = tabs[(index + direction + tabs.length) % tabs.length];
    if (!next) {
      return;
    }
    onChange(next.key);
    refs.current.get(next.key)?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      move(1);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      move(-1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      const first = tabs[0];
      if (first) {
        onChange(first.key);
        refs.current.get(first.key)?.focus();
      }
    } else if (event.key === 'End') {
      event.preventDefault();
      const last = tabs[tabs.length - 1];
      if (last) {
        onChange(last.key);
        refs.current.get(last.key)?.focus();
      }
    }
  };

  const active = tabs.find((tab) => tab.key === activeKey) ?? tabs[0];

  return (
    <div className="nexus-tabs" data-testid={testId}>
      <div className="nexus-tabs__list" role="tablist" aria-label={label}>
        {tabs.map((tab) => {
          const selected = tab.key === active?.key;
          return (
            <button
              key={tab.key}
              ref={(element) => {
                if (element) {
                  refs.current.set(tab.key, element);
                } else {
                  refs.current.delete(tab.key);
                }
              }}
              type="button"
              role="tab"
              id={`${baseId}-${tab.key}-tab`}
              aria-controls={`${baseId}-${tab.key}-panel`}
              aria-selected={selected}
              tabIndex={selected ? 0 : -1}
              className="nexus-tabs__tab"
              onClick={() => onChange(tab.key)}
              onKeyDown={onKeyDown}
            >
              {tab.label}
            </button>
          );
        })}
      </div>
      {active ? (
        <div
          className="nexus-tabs__panel"
          role="tabpanel"
          id={`${baseId}-${active.key}-panel`}
          aria-labelledby={`${baseId}-${active.key}-tab`}
          tabIndex={0}
        >
          {active.panel}
        </div>
      ) : null}
    </div>
  );
}
