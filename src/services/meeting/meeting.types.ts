import { Types } from 'mongoose';

export const MEETING_DATABASE_NAME = 'continuum_meeting';
export const MEETING_COLLECTION = 'meetings';
export const MAX_HUMAN_PARTICIPANTS = 50;
export const JAVIS_IDENTITY = 'javis';
export type JavisState = 'ABSENT' | 'CONNECTING' | 'CONNECTED' | 'ERROR';

export interface MeetingReservation {
  identity: string;
  userId: Types.ObjectId;
  expiresAt: Date;
}

export interface MeetingDocument {
  _id: Types.ObjectId;
  organizationId: Types.ObjectId;
  projectId: Types.ObjectId;
  title: string;
  createdBy: Types.ObjectId;
  createdByName: string;
  status: 'OPEN' | 'ENDED';
  createdAt: Date;
  endedAt: Date | null;
  maxParticipants: number;
  roomName: string;
  version: number;
  operationOwner: string | null;
  operationUntil: Date;
  javisState: JavisState;
  javisSessionId: string | null;
  javisLeaseUntil: Date | null;
  reservations: MeetingReservation[];
}

export interface MeetingView {
  id: string;
  organizationId: string;
  projectId: string;
  title: string;
  createdBy: string;
  createdByName: string;
  status: 'OPEN' | 'ENDED';
  createdAt: string;
  endedAt: string | null;
  maxParticipants: number;
  canManage: boolean;
  javis: { name: 'Javis'; state: JavisState; brainConnected: boolean };
}

export interface MeetingRequestContext {
  authorization?: string;
  cookie?: string;
  csrf?: string;
  organizationHeader?: string;
}

export interface MediaParticipant {
  identity: string;
  isAgent: boolean;
  name?: string;
}

export interface MeetingPresence {
  state: 'AVAILABLE' | 'UNAVAILABLE';
  participants: { identity: string; name: string; isAgent: boolean }[];
}

export function meetingView(
  row: MeetingDocument,
  actorId: string,
  brainEnabled = false,
): MeetingView {
  return {
    id: row._id.toHexString(),
    organizationId: row.organizationId.toHexString(),
    projectId: row.projectId.toHexString(),
    title: row.title,
    createdBy: row.createdBy.toHexString(),
    createdByName: row.createdByName,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    endedAt: row.endedAt?.toISOString() ?? null,
    maxParticipants: row.maxParticipants,
    canManage: row.createdBy.toHexString() === actorId,
    javis: {
      name: 'Javis',
      state: row.javisState,
      brainConnected: Boolean(brainEnabled && row.javisState === 'CONNECTED'),
    },
  };
}
