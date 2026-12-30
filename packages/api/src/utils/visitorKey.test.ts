import { describe, it, expect } from 'vitest';
import { visitorKey } from './visitorKey.js';

describe('visitorKey', () => {
  it('counts every address in one IPv6 /64 as the same visitor', () => {
    const key = visitorKey('2001:db8:1:2:3:4:5:6');
    expect(visitorKey('2001:db8:1:2:ffff::1')).toBe(key);
    expect(visitorKey('2001:0DB8:0001:0002::9')).toBe(key);
  });

  it('keeps different IPv6 blocks apart', () => {
    expect(visitorKey('2001:db8:1:3::1')).not.toBe(visitorKey('2001:db8:1:2::1'));
  });

  it('counts IPv4 addresses one by one, however they are written', () => {
    expect(visitorKey('203.0.113.9')).not.toBe(visitorKey('203.0.113.8'));
    expect(visitorKey('::ffff:203.0.113.9')).toBe(visitorKey('203.0.113.9'));
  });
});
