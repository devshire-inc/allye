import { EpicStatus, SpecStatus } from '@prisma/client';
import {
  allowedEpicActions,
  computeEpicProgress,
  computeEpicStatus,
  deriveEpicStatus,
} from '../../../../modules/epics/domain/epic-status.js';

const S = SpecStatus;

describe('epic status (design §7.3)', () => {
  it.each<[string, SpecStatus[], EpicStatus]>([
    ['no specs', [], EpicStatus.planned],
    ['only drafts', [S.draft, S.in_review, S.approved], EpicStatus.planned],
    ['only cancelled', [S.cancelled, S.cancelled], EpicStatus.planned],
    ['one in progress', [S.draft, S.in_progress], EpicStatus.in_progress],
    ['one done, one draft', [S.done, S.draft], EpicStatus.in_progress],
    ['one done, one approved', [S.done, S.approved], EpicStatus.in_progress],
    ['all done', [S.done, S.done], EpicStatus.done],
    ['done and cancelled', [S.done, S.cancelled], EpicStatus.done],
    ['in progress and cancelled', [S.in_progress, S.cancelled], EpicStatus.in_progress],
  ])('%s → %s', (_label, statuses, expected) => {
    expect(deriveEpicStatus(statuses)).toBe(expected);
    expect(computeEpicStatus(EpicStatus.planned, statuses)).toBe(expected);
    expect(computeEpicStatus(EpicStatus.done, statuses)).toBe(expected);
  });

  it('cancelled is sticky', () => {
    expect(computeEpicStatus(EpicStatus.cancelled, [S.done, S.done])).toBe(EpicStatus.cancelled);
    expect(computeEpicStatus(EpicStatus.cancelled, [])).toBe(EpicStatus.cancelled);
  });

  it('progress counts done over non-cancelled specs', () => {
    expect(computeEpicProgress([])).toEqual({ done: 0, total: 0, percent: 0 });
    expect(computeEpicProgress([S.done, S.draft, S.cancelled])).toEqual({ done: 1, total: 2, percent: 50 });
    expect(computeEpicProgress([S.done, S.done, S.in_progress])).toEqual({ done: 2, total: 3, percent: 67 });
    expect(computeEpicProgress([S.cancelled])).toEqual({ done: 0, total: 0, percent: 0 });
  });

  it.each<[EpicStatus, string[]]>([
    [EpicStatus.planned, ['cancel']],
    [EpicStatus.in_progress, ['cancel']],
    [EpicStatus.done, []],
    [EpicStatus.cancelled, ['reopen']],
  ])('allowed actions from %s', (status, actions) => {
    expect(allowedEpicActions(status)).toEqual(actions);
  });
});
