import type { WorkNotesActor, WorkReportScope } from './work-notes.types';

export function isWorkNotesActorManager(actor: WorkNotesActor): boolean {
  return Boolean(actor.isManager);
}

export function isWorkNotesActorLeader(actor: WorkNotesActor): boolean {
  return Boolean(actor.isLeader) || (actor.canReview && !actor.isManager);
}

export function isWorkNotesActorPureMember(actor: WorkNotesActor): boolean {
  return !isWorkNotesActorManager(actor) && !isWorkNotesActorLeader(actor);
}

function toMemberUserIdString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (
    value &&
    typeof value === 'object' &&
    'toHexString' in value &&
    typeof (value as { toHexString?: unknown }).toHexString === 'function'
  ) {
    return (value as { toHexString: () => string }).toHexString();
  }
  return '';
}

/**
 * Canonical read-access policy shared by WorkNotesService and WorkReportAiService.
 * - LEADER reports: readable only by Managers or the authoring Leader.
 * - MEMBER reports: readable by Managers, Leaders, or the authoring Member.
 */
export function canViewWorkReport(
  actor: WorkNotesActor,
  report: { reportScope?: unknown; memberUserId: unknown },
): boolean {
  const reportScope: WorkReportScope =
    typeof report.reportScope === 'string' && report.reportScope === 'LEADER'
      ? 'LEADER'
      : 'MEMBER';
  const isOwner =
    toMemberUserIdString(report.memberUserId).trim().toLowerCase() ===
    actor.userId.trim().toLowerCase();
  if (reportScope === 'LEADER') {
    return (
      isWorkNotesActorManager(actor) ||
      (isWorkNotesActorLeader(actor) && isOwner)
    );
  }
  return (
    isWorkNotesActorLeader(actor) || isWorkNotesActorManager(actor) || isOwner
  );
}
