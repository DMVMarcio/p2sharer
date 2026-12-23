import { t } from '../../../i18n/index.ts';
import { BusinessApiError } from '../../../services/business_workspace.ts';

const KEY_BY_CODE: Record<string, string> = {
  INVALID_ROOM_PASSWORD: 'business.room.errPassword',
  ADMISSION_DENIED: 'business.room.errDenied',
  GUESTS_DISABLED: 'business.room.errGuests',
  GUEST_LIMIT_REACHED: 'business.room.errGuestLimit',
  ROOM_ACCESS_DENIED: 'business.room.errAccess',
  MEETING_CANCELED: 'business.room.errCanceled',
  ROOM_NOT_FOUND: 'business.room.errNotFound',
  ORG_NOT_FOUND: 'business.room.errNotFound',
  ROOM_EXPIRED: 'business.room.errNotFound',
  MEETING_HOURS_QUOTA_EXCEEDED: 'business.room.errQuota',
  BANDWIDTH_QUOTA_EXCEEDED: 'business.room.errQuota',
  STORAGE_QUOTA_EXCEEDED: 'business.room.errStorage',
  TRANSCRIPTION_QUOTA_EXCEEDED: 'business.room.errMinutes',
};

export function roomErrorMessage(error: unknown, fallbackKey = 'business.room.errGeneric'): string {
  const code = error instanceof BusinessApiError ? error.code : undefined;
  return t((code && KEY_BY_CODE[code]) || fallbackKey);
}
