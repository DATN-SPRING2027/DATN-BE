import { ConflictException } from '@nestjs/common';
import { RoomServiceClient } from 'livekit-server-sdk';
import { MeetingMedia } from './meeting.media';
import type { MeetingConfig } from './meeting.config';

jest.mock('@livekit/protocol', () => ({ ParticipantInfo_Kind: { AGENT: 4 } }));
jest.mock('livekit-server-sdk', () => ({ RoomServiceClient: jest.fn() }));

function fixture() {
  const client = {
    createRoom: jest.fn().mockResolvedValue({ maxParticipants: 50 }),
    listParticipants: jest.fn().mockResolvedValue([]),
    deleteRoom: jest.fn().mockResolvedValue(undefined),
  };
  (RoomServiceClient as jest.Mock).mockImplementation(() => client);
  const media = new MeetingMedia({
    assertEnabled: jest.fn(),
  } as unknown as MeetingConfig);
  return { client, media };
}

describe('Meet hard media capacity', () => {
  it('requests the hard limit of 50 standard humans', async () => {
    const f = fixture();
    await f.media.ensureRoom('test-room');
    expect(f.client.createRoom).toHaveBeenCalledWith(
      expect.objectContaining({ maxParticipants: 50 }),
    );
  });
  it('rejects even an empty legacy room without a racy roster lookup or deletion', async () => {
    const f = fixture();
    f.client.createRoom.mockResolvedValueOnce({ maxParticipants: 6 });
    // An old valid admission JWT can connect after an empty roster snapshot.
    f.client.listParticipants.mockResolvedValue([]);
    await expect(f.media.ensureRoom('test-room')).rejects.toThrow(
      ConflictException,
    );
    expect(f.client.listParticipants).not.toHaveBeenCalled();
    expect(f.client.deleteRoom).not.toHaveBeenCalled();
    expect(f.client.createRoom).toHaveBeenCalledTimes(1);
  });
  it('reports occupied legacy capacity without deleting humans or Javis', async () => {
    const f = fixture();
    f.client.createRoom.mockResolvedValueOnce({ maxParticipants: 6 });
    f.client.listParticipants.mockResolvedValue([{ identity: 'javis' }]);
    await expect(f.media.ensureRoom('test-room')).rejects.toThrow(
      ConflictException,
    );
    expect(f.client.listParticipants).not.toHaveBeenCalled();
    expect(f.client.deleteRoom).not.toHaveBeenCalled();
  });
});
