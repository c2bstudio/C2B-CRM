import { useRef } from 'react';

/**
 * A UUIDv7: the time in milliseconds, then random bits. The API takes one
 * from the client on create, so a retried request returns the same record.
 */
export function uuidv7(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  let ms = Date.now();
  for (let i = 5; i >= 0; i--) {
    b[i] = ms % 256;
    ms = Math.floor(ms / 256);
  }
  b[6] = (b[6]! & 0x0f) | 0x70; // version 7
  b[8] = (b[8]! & 0x3f) | 0x80; // RFC 4122 variant
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * The id for a "New …" dialog. A create that was sent but never answered
 * keeps its id, so closing and reopening the dialog retries the same record
 * instead of making a second one.
 */
export function useCreateId() {
  const unconfirmed = useRef<string | null>(null);
  return {
    next: () => unconfirmed.current ?? uuidv7(),
    sending: (id: string) => { unconfirmed.current = id; },
    made: (id: string) => { if (unconfirmed.current === id) unconfirmed.current = null; },
  };
}
