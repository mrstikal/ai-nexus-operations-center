import type {
  KnowledgeDocumentKind,
  KnowledgeVersion,
  KnowledgeVersionState,
} from '@nexus/contracts';
import type { StatusTone } from '@nexus/ui';

export const KNOWLEDGE_KIND_LABELS: Record<KnowledgeDocumentKind, string> = {
  policy: 'Executable policy source',
  informational: 'Informational',
  memory: 'Operational memory projection',
};

export const KNOWLEDGE_STATE_LABELS: Record<KnowledgeVersionState, string> = {
  draft: 'Draft · parsed, not published',
  published: 'Published · current',
  superseded: 'Historical · superseded',
  withdrawn: 'Historical · withdrawn',
};

export function knowledgeStateTone(state: KnowledgeVersionState): StatusTone {
  switch (state) {
    case 'published':
      return 'success';
    case 'draft':
      return 'review';
    case 'superseded':
    case 'withdrawn':
      return 'neutral';
  }
}

export function isCurrentKnowledgeVersion(
  version: KnowledgeVersion | null,
): boolean {
  return version?.state === 'published';
}

export function effectiveLabel(version: KnowledgeVersion): string {
  if (version.effectiveUntil === null) {
    return `${version.effectiveFrom} → until superseded or revoked`;
  }
  return `${version.effectiveFrom} → ${version.effectiveUntil}`;
}

export function policyAuthorityLabel(version: KnowledgeVersion): string {
  if (version.policyBundleVersion === null || version.policyContentHash === null) {
    return 'No canonical policy binding · informational only';
  }
  return `Canonical bundle ${version.policyBundleVersion} · hash ${version.policyContentHash.slice(0, 12)}…`;
}
