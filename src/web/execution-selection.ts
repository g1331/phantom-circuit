import type { ExecutionSelection } from '../shared/execution-profiles.ts';
import type { createLocale } from './locale/core.ts';

type Translator = ReturnType<typeof createLocale>['t'];

/** Format an immutable ExecutionSelection rationale in the active UI locale. */
export function formatExecutionRationale(
  selection: ExecutionSelection | undefined,
  t: Translator,
): string {
  if (!selection) return '';
  const responsibility = t(`responsibility.${selection.responsibility}`);
  const scope =
    selection.scope === 'project'
      ? t('execProfiles.scope.project')
      : selection.scope === 'owner'
        ? t('execProfiles.scope.owner')
        : t('execProfiles.scope.global');
  const capability = t(`capability.${selection.matchedCapability ?? selection.requestedCapability}`);
  const requested = t(`capability.${selection.requestedCapability}`);
  switch (selection.code) {
    case 'preferred_profile':
      return t('execProfiles.rationale.preferred', {
        responsibility,
        profile: selection.profileName,
        scope,
      });
    case 'capability_match':
      return t('execProfiles.rationale.capabilityMatch', {
        responsibility,
        capability,
        profile: selection.profileName,
        scope,
      });
    case 'capability_fallback':
      return t('execProfiles.rationale.capabilityFallback', {
        responsibility,
        requested,
        capability,
        profile: selection.profileName,
        scope,
      });
    case 'secondary_review_diverse': {
      const excluded = selection.excludedModels?.filter(Boolean).join(' / ');
      if (excluded) {
        return t('execProfiles.rationale.secondaryDiverse', {
          excluded,
          capability,
          profile: selection.profileName,
          scope,
        });
      }
      return t('execProfiles.rationale.secondaryDiverseNoExcluded', {
        capability,
        profile: selection.profileName,
        scope,
      });
    }
    default:
      return selection.rationale;
  }
}
