import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { io, Socket } from 'socket.io-client';
import { environment } from '../../environments/environment';
import { TokenStorageService } from './token-storage.service';

/**
 * Wraps the raw socket.io-client connection. One socket per browser tab,
 * created lazily on first use and authenticated with the current access
 * token (read fresh at connect time, not cached, since it can be rotated by
 * the HTTP refresh interceptor independently of this socket's lifecycle).
 */
@Injectable({ providedIn: 'root' })
export class SocketService {
  private tokens = inject(TokenStorageService);
  private socket: Socket | null = null;
  private connectedToken: string | null = null;
  private activeMatchId: string | null = null;
  private listeners = new Map<string, Set<(payload: unknown) => void>>();

  private connect(): Socket {
    const token = this.tokens.getAccessToken();
    if (this.socket && this.connectedToken !== token) {
      this.socket.disconnect();
      this.socket = null;
    }
    if (this.socket) return this.socket;

    this.connectedToken = token;
    this.socket = io(environment.socketUrl, {
      auth: { token },
      transports: ['websocket', 'polling'],
    });

    this.socket.on('connect', () => {
      if (this.activeMatchId) {
        this.socket?.emit('match:join', { matchId: this.activeMatchId });
      }
    });

    for (const [event, handlers] of this.listeners.entries()) {
      for (const handler of handlers) {
        this.socket.on(event, handler);
      }
    }
    if (this.activeMatchId) {
      this.socket.emit('match:join', { matchId: this.activeMatchId });
    }
    return this.socket;
  }

  reconnect(): Promise<void> {
    if (this.socket) {
      this.socket.disconnect();
      this.socket = null;
    }
    const socket = this.connect();
    if (socket.connected) return Promise.resolve();
    return new Promise((resolve) => {
      socket.once('connect', () => resolve());
      setTimeout(() => resolve(), 3000);
    });
  }

  reconnectIfConnected(): void {
    if (this.socket) {
      void this.reconnect();
    }
  }

  joinMatch(matchId: string): void {
    this.activeMatchId = matchId;
    this.connect().emit('match:join', { matchId });
  }

  leaveMatch(matchId: string): void {
    if (this.activeMatchId === matchId) {
      this.activeMatchId = null;
    }
    this.socket?.emit('match:leave', { matchId });
  }

  /** Generic typed listener factory — wraps socket.on/off as an Observable so it auto-cleans on unsubscribe. */
  on<T>(event: string): Observable<T> {
    return new Observable<T>((subscriber) => {
      const socket = this.connect();
      const handler = (payload: unknown) => subscriber.next(payload as T);
      let set = this.listeners.get(event);
      if (!set) {
        set = new Set();
        this.listeners.set(event, set);
      }
      set.add(handler);
      socket.on(event, handler);
      return () => {
        set?.delete(handler);
        this.socket?.off(event, handler);
      };
    });
  }

  emitWithAck<TPayload, TAck>(event: string, payload: TPayload): Promise<TAck> {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve({ success: false, message: 'Connection timed out — please retry' } as TAck);
        }
      }, 15000);
      this.connect().emit(event, payload, (ack: TAck) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(ack);
        }
      });
    });
  }

  disconnect(): void {
    this.activeMatchId = null;
    this.connectedToken = null;
    this.socket?.disconnect();
    this.socket = null;
  }
}
