import { invoke } from '@tauri-apps/api/core';
import { savedRooms } from '../core/room/saved_rooms';
import { stateStore } from '../core/state_store';
import { apiUrl } from '../platform/website';
import { roomService } from './room_service';

/** Why a report was not sent; the native side answers with one of these. */
export type ReportFailure = 'limited' | 'offline' | 'failed';

export const MAX_REPORT_DESCRIPTION = 2000;

const registeredTerms = new Map<string, readonly string[]>();

/** Lets a surface name people and rooms that only it knows, so a report never carries them. */
export function setPrivateReportTerms(source: string, terms: readonly string[]): void {
  registeredTerms.set(source, terms);
}

async function privateReportTerms(): Promise<string[]> {
  const saved = await savedRooms.list().catch(() => []);
  const terms = [
    stateStore.username,
    stateStore.currentRoomName,
    stateStore.currentRoomCode,
    stateStore.currentRoomPassword,
    ...roomService.peers.map((peer) => peer.username),
    ...[...registeredTerms.values()].flat(),
    ...saved.flatMap((room) => [room.name, room.password]),
  ];
  return [...new Set(terms.filter((term): term is string => Boolean(term)))];
}

/** Sends the logs of this computer and resolves with the code that names the report. */
export async function sendDiagnosticReport(description: string): Promise<string> {
  return invoke<string>('send_diagnostic_report', {
    endpoint: apiUrl('/api/diagnostics'),
    description,
    privateTerms: await privateReportTerms(),
  });
}

export function toReportFailure(reason: unknown): ReportFailure {
  return reason === 'limited' || reason === 'offline' ? reason : 'failed';
}
