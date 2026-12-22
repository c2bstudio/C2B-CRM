import { HttpException, HttpStatus, Injectable, type MessageEvent } from '@nestjs/common';
import { Observable } from 'rxjs';

/** How long after the last inbox was closed the team still counts as there. */
const LINGER_MS = 2 * 60_000;
const PING_MS = 25_000;

/**
 * Tells open pages that something changed. An event says only which
 * conversation; the page then asks the API, which checks who may see it.
 * shortcut: lives in this one API process, move to Redis or Postgres notify when there is a second.
 */
@Injectable()
export class LiveHub {
  private readonly rooms = new Map<string, Set<(data: object) => void>>();
  private readonly perOwner = new Map<string, number>();
  private readonly lastSeen = new Map<string, number>();

  tell(room: string, data: object = {}): void {
    for (const send of this.rooms.get(room) ?? []) send(data);
  }

  /** Someone of the workspace has the inbox open, or had a moment ago. */
  online(workspaceId: string): boolean {
    return this.rooms.has(`team:${workspaceId}`) || Date.now() - (this.lastSeen.get(workspaceId) ?? 0) < LINGER_MS;
  }

  /**
   * A stream of what happens in a room. `owner` may hold at most `max` at once.
   * `check` runs with every ping; when it fails (signed out, removed) the stream ends.
   */
  stream(room: string, owner: string, max: number, check?: () => Promise<unknown>): Observable<MessageEvent> {
    if ((this.perOwner.get(owner) ?? 0) >= max) {
      throw new HttpException({ error: { code: 'rate_limited', message: 'Too many open pages. Close some and try again.' } }, HttpStatus.TOO_MANY_REQUESTS);
    }
    return new Observable((page) => {
      const send = (data: object) => page.next({ data });
      const listeners = this.rooms.get(room) ?? new Set();
      this.rooms.set(room, listeners.add(send));
      this.perOwner.set(owner, (this.perOwner.get(owner) ?? 0) + 1);
      send({}); // whatever happened before the stream was open is fetched now
      const ping = setInterval(() => {
        page.next({ type: 'ping', data: '' });
        check?.().catch(() => page.complete());
      }, PING_MS);
      return () => {
        clearInterval(ping);
        listeners.delete(send);
        if (!listeners.size) {
          this.rooms.delete(room);
          if (room.startsWith('team:')) this.seen(room.slice('team:'.length));
        }
        const left = (this.perOwner.get(owner) ?? 1) - 1;
        if (left > 0) this.perOwner.set(owner, left);
        else this.perOwner.delete(owner);
      };
    });
  }

  private seen(workspaceId: string): void {
    const now = Date.now();
    for (const [id, at] of this.lastSeen) if (now - at >= LINGER_MS) this.lastSeen.delete(id);
    this.lastSeen.set(workspaceId, now);
  }
}
