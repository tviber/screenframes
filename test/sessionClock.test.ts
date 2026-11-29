import { describe, expect, it } from 'vitest';
import { SessionClock } from '../src/recorder/sessionClock';

describe('SessionClock', () => {
  it('removes multiple pauses and translates timestamps captured before a prompt', () => {
    const clock = new SessionClock();
    expect(clock.elapsed(100)).toBe(0);
    clock.start(100);
    clock.pause(1100);
    expect(clock.elapsed(9000)).toBe(1000);
    clock.resume(9100);
    clock.pause(9600);
    clock.pause(12000);
    expect(clock.elapsed(13000)).toBe(1500);
    expect(clock.elapsed(500)).toBe(400);
    clock.resume(14000);
    expect(clock.elapsed(14500)).toBe(2000);
    clock.reset();
    expect(clock.elapsed(20000)).toBe(0);
  });
});
