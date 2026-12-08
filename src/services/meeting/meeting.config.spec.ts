import { MeetingConfig } from './meeting.config';

describe('Meet configuration fail-closed defaults', () => {
  const original = { ...process.env };
  afterEach(() => {
    process.env = { ...original };
  });
  function configure() {
    process.env.MEETING_ENABLED = 'true';
    process.env.LIVEKIT_URL = 'ws://127.0.0.1:7880';
    process.env.LIVEKIT_API_URL = 'http://127.0.0.1:7880';
    process.env.LIVEKIT_API_KEY = 'local-test-key';
    process.env.LIVEKIT_API_SECRET = 's'.repeat(32);
    process.env.LIVEKIT_AUTO_CREATE_DISABLED = 'true';
    process.env.JAVIS_WORKER_SECRET = 'w'.repeat(32);
    process.env.JAVIS_WORKER_URL = 'http://127.0.0.1:7890';
    process.env.NODE_ENV = 'test';
  }
  it('stays disabled without an explicit opt-in', () => {
    configure();
    delete process.env.MEETING_ENABLED;
    expect(() => new MeetingConfig().assertEnabled()).toThrow();
  });
  it('requires explicit server auto-create-disabled configuration', () => {
    configure();
    delete process.env.LIVEKIT_AUTO_CREATE_DISABLED;
    expect(() => new MeetingConfig().assertEnabled()).toThrow();
  });
  it('rejects insecure production endpoints', () => {
    configure();
    process.env.NODE_ENV = 'production';
    expect(() => new MeetingConfig().assertEnabled()).toThrow();
  });
  it('never sends a worker secret to a remote control URL', () => {
    configure();
    process.env.JAVIS_WORKER_URL = 'http://example.com:7890';
    expect(() => new MeetingConfig().assertWorker()).toThrow();
  });
  it('permits an explicitly configured local transport without providers', () => {
    configure();
    const config = new MeetingConfig();
    expect(() => config.assertEnabled()).not.toThrow();
    expect(() => config.assertWorker()).not.toThrow();
  });
  it('derives apiUrl from LIVEKIT_URL when LIVEKIT_API_URL is blank', () => {
    configure();
    process.env.LIVEKIT_API_URL = '   ';
    const config = new MeetingConfig();
    expect(config.apiUrl).toBe('http://127.0.0.1:7880');
    expect(() => config.assertEnabled()).not.toThrow();
  });
});
