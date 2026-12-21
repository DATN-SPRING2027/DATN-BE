import { isTrustedInternalIp } from './meeting-javis-internal.controller';

describe('MeetingJavisInternalController trusted IP CIDR guard', () => {
  it('allows loopback addresses by default and rejects non-loopback IPs when no CIDR allowlist is configured', () => {
    expect(isTrustedInternalIp('127.0.0.1', '')).toBe(true);
    expect(isTrustedInternalIp('::1', '')).toBe(true);
    expect(isTrustedInternalIp('::ffff:127.0.0.1', '')).toBe(true);
    expect(isTrustedInternalIp('172.18.0.5', '')).toBe(false);
    expect(isTrustedInternalIp('203.0.113.10', '')).toBe(false);
  });

  it('allows configured Docker bridge CIDRs while still blocking external IPs', () => {
    const cidrs = '172.16.0.0/12, 10.0.0.0/8';
    expect(isTrustedInternalIp('172.18.0.5', cidrs)).toBe(true);
    expect(isTrustedInternalIp('::ffff:172.24.1.9', cidrs)).toBe(true);
    expect(isTrustedInternalIp('10.1.2.3', cidrs)).toBe(true);
    expect(isTrustedInternalIp('192.168.1.10', cidrs)).toBe(false);
    expect(isTrustedInternalIp('8.8.8.8', cidrs)).toBe(false);
  });
});
