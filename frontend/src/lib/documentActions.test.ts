import { describe, expect, it } from 'vitest';
import { formatActionPhone } from './documentActions';

describe('formatActionPhone', () => {
  it.each([
    ['5551234567', '555-123-4567'],
    ['(555) 123-4567', '555-123-4567'],
    ['15551234567', '1-555-123-4567'],
    ['+1 555 123 4567 ext. 42', '+1-555-123-4567 ext. 42'],
    ['5551234567 x42', '555-123-4567 x42'],
    ['+44 20 7946 0958', '+44 20 7946 0958'],
    ['5551234', '5551234'],
    ['1-800-FLOWERS', '1-800-FLOWERS'],
    ['555123456789', '555123456789'],
  ])('formats %s as %s', (input, expected) => {
    expect(formatActionPhone(input)).toBe(expected);
  });
});
