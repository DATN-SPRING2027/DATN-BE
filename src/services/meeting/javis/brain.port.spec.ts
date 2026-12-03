import {
  JavisBrainUnavailableError,
  UnconfiguredJavisBrain,
} from './brain.port';

describe('unconfigured Javis boundary', () => {
  it('reports unavailable rather than fabricating an answer', async () => {
    const brain = new UnconfiguredJavisBrain();
    expect(brain.connected).toBe(false);
    const request = {
      requestId: 'one',
      meetingId: 'meeting',
      actorId: 'actor',
      scope: 'PRIVATE' as const,
      text: 'hello',
    };
    await expect(
      brain
        .respond(request, new AbortController().signal)
        [Symbol.asyncIterator]()
        .next(),
    ).rejects.toThrow(JavisBrainUnavailableError);
    await expect(brain.close()).resolves.toBeUndefined();
  });
});
