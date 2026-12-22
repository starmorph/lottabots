import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import type { RawData } from 'ws';
import type { Session } from './session.ts';
import type { OperatorSession } from './runtime-types.ts';
type Link = {
  s: Session;
  guest: WebSocket;
  viewer: WebSocket | null;
  closed: boolean;
  alive: boolean;
  changed: () => void;
  epoch?: number;
  request?: IncomingMessage;
  sessionId?: string;
  operatorIdentity?: string;
  viewerAlive?: boolean;
};
type Ticket = {
  desktopId: string;
  epoch: number;
  identity: string;
  sessionId: string;
  expiresAt: number;
};
type RelayOptions = {
  server: Server;
  session: (id: string) => Session;
  authenticate: (
    request: IncomingMessage,
  ) => OperatorSession | null | Promise<OperatorSession | null>;
  assertMembership?: () => Promise<unknown>;
  isReady: () => boolean;
  origins: string[];
};
import { randomBytes } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { equal } from './session.ts';

const reject = (socket: Duplex) => {
  if (!socket.destroyed)
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
};
const controlling = (s: Session) =>
  !s.stopped &&
  Date.now() < s.expiresAt &&
  s.status === 'ready' &&
  s.mode === 'human' &&
  !s.public().draining;

/** noVNC speaks RFB; this relay only authenticates and pairs two WebSockets.
 * The guest dials OUT and opens its loopback VNC socket only after admission.
 * Every viewer gets a fresh RFB connection. Input is never buffered for replay.
 */
export function createDesktopRelay({
  server,
  session,
  authenticate,
  assertMembership = async () => {},
  isReady,
  origins,
}: RelayOptions) {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 1024 * 1024,
    perMessageDeflate: false,
    handleProtocols: (protocols) => (protocols.has('binary') ? 'binary' : false),
  });
  const links = new Map<string, Link>(),
    tickets = new Map<string, Ticket>();
  let closed = false;
  const finish = (link: Link) => {
    if (link.closed) return;
    link.closed = true;
    if (links.get(link.s.id) === link) {
      links.delete(link.s.id);
      link.s.vncReady = false;
      link.s.manualActive = false;
      if (link.viewer) link.s.manualDraining = true;
    }
    link.s.listeners.delete(link.changed);
    link.guest.terminate();
    link.viewer?.terminate();
    link.s.emit();
  };
  const valid = (link: Link) =>
    !closed &&
    isReady() &&
    !link.s.stopped &&
    Date.now() < link.s.expiresAt &&
    (!link.viewer || (controlling(link.s) && link.epoch === link.s.epoch));
  const forward = (link: Link, target: WebSocket | null, data: RawData) => {
    if (
      !valid(link) ||
      target?.readyState !== WebSocket.OPEN ||
      target.bufferedAmount +
        (Array.isArray(data)
          ? data.reduce((size, part) => size + part.byteLength, 0)
          : data.byteLength) >
        4 * 1024 * 1024
    ) {
      finish(link);
      return;
    }
    target.send(data, { binary: true }, (error) => {
      if (error) finish(link);
    });
  };
  const identity = (s: OperatorSession) =>
    JSON.stringify([s.id, s.userId, s.workspaceId, s.authorizationVersion]);
  const issue = (s: Session, operator: OperatorSession, epoch: unknown) => {
    for (const [key, ticket] of tickets)
      if (ticket.expiresAt < Date.now() || ticket.desktopId === s.id) tickets.delete(key);
    const link = links.get(s.id);
    if (
      !controlling(s) ||
      s.epoch !== epoch ||
      s.pending.size ||
      !link ||
      link.viewer ||
      link.closed
    )
      throw new Error(
        'Computer connection unavailable. Reopen the computer and take control again.',
      );
    if (tickets.size >= 128) throw new Error('Too many computer connections');
    const token = randomBytes(32).toString('hex');
    tickets.set(token, {
      desktopId: s.id,
      epoch,
      identity: identity(operator),
      sessionId: operator.id,
      expiresAt: Date.now() + 15000,
    });
    return { ticket: token };
  };
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    void (async () => {
      if (closed || !isReady()) throw new Error('Unavailable');
      const path = new URL(req.url || '/', 'http://localhost').pathname;
      const guest = /^\/bridge\/([a-f0-9-]+)\/vnc$/.exec(path),
        viewer = /^\/api\/desktops\/([a-f0-9-]+)\/vnc$/.exec(path);
      if (!guest && !viewer) throw new Error('Unknown upgrade');
      const s = session((guest || viewer)![1]);
      if (s.stopped || Date.now() >= s.expiresAt) throw new Error('Ended');
      await assertMembership();
      if (guest) {
        if (!equal(req.headers.authorization?.replace(/^Bearer /, ''), s.token) || links.has(s.id))
          throw new Error('Unauthorized');
        if (closed || !isReady() || s.stopped || socket.destroyed) throw new Error('Ended');
        wss.handleUpgrade(req, socket, head, (ws) => {
          const link: Link = {
            s,
            guest: ws,
            viewer: null,
            closed: false,
            alive: true,
            changed: () => {},
          };
          link.changed = () => {
            if (!valid(link)) finish(link);
          };
          // A fresh guest connection is advertised only after the previous local
          // VNC client was closed and held keys/buttons were released.
          links.set(s.id, link);
          monitor();
          s.vncReady = true;
          s.manualDraining = false;
          s.listeners.add(link.changed);
          s.emit();
          ws.on('message', (data, binary) => {
            if (!binary || !link.viewer) {
              finish(link);
              return;
            }
            forward(link, link.viewer, data);
          });
          ws.on('pong', () => {
            link.alive = true;
          });
          ws.on('close', () => finish(link));
          ws.on('error', () => finish(link));
        });
      } else {
        if (!origins.includes(req.headers.origin || '')) throw new Error('Origin');
        const protocols = String(req.headers['sec-websocket-protocol'] || '')
          .split(',')
          .map((s) => s.trim());
        const token = protocols.find((p) => /^ticket\.[a-f0-9]{64}$/.test(p))?.slice(7) || '',
          ticket = tickets.get(token);
        tickets.delete(token); // Single use, including failed handshakes.
        const operator = await authenticate(req),
          link = links.get(s.id);
        if (
          !ticket ||
          ticket.expiresAt < Date.now() ||
          ticket.desktopId !== s.id ||
          ticket.epoch !== s.epoch ||
          !operator ||
          ticket.identity !== identity(operator) ||
          !controlling(s) ||
          s.pending.size ||
          !link ||
          link.viewer ||
          link.closed ||
          closed ||
          !isReady()
        )
          throw new Error('Unauthorized');
        wss.handleUpgrade(req, socket, head, (ws) => {
          link.viewer = ws;
          link.epoch = ticket.epoch;
          link.request = req;
          link.sessionId = operator.id;
          link.operatorIdentity = ticket.identity;
          link.viewerAlive = true;
          s.manualActive = true;
          ws.on('message', (data, binary) => {
            if (!binary) {
              finish(link);
              return;
            }
            forward(link, link.guest, data);
          });
          ws.on('pong', () => {
            link.viewerAlive = true;
          });
          ws.on('close', () => finish(link));
          ws.on('error', () => finish(link));
          link.guest.send(JSON.stringify({ connect: true }), (error) => {
            if (error) finish(link);
          });
        });
      }
    })().catch(() => reject(socket));
  });
  let checking = false,
    ticks = 0;
  let timer: NodeJS.Timeout | undefined;
  function monitor() {
    if (timer || closed) return;
    timer = setInterval(() => {
      if (!links.size && !tickets.size) {
        clearInterval(timer);
        timer = undefined;
        return;
      }
      for (const [key, ticket] of tickets) if (ticket.expiresAt < Date.now()) tickets.delete(key);
      for (const link of links.values()) if (!valid(link)) finish(link);
      if (++ticks % 10 === 0)
        for (const link of links.values()) {
          if (!link.alive || (link.viewer && !link.viewerAlive)) {
            finish(link);
            continue;
          }
          link.alive = false;
          link.guest.ping();
          if (link.viewer) {
            link.viewerAlive = false;
            link.viewer.ping();
          }
        }
      if (checking || closed || !links.size) return;
      checking = true;
      void (async () => {
        try {
          await assertMembership();
          for (const link of links.values())
            if (link.viewer) {
              const operator = await authenticate(link.request!);
              if (!operator || identity(operator) !== link.operatorIdentity) finish(link);
            }
        } catch {
          for (const link of links.values()) finish(link);
        } finally {
          checking = false;
        }
      })();
    }, 1000);
    timer.unref();
  }
  return {
    issue,
    endSession(id: string) {
      for (const [key, ticket] of tickets) if (ticket.sessionId === id) tickets.delete(key);
      for (const link of links.values()) if (link.sessionId === id) finish(link);
    },
    close() {
      closed = true;
      clearInterval(timer);
      tickets.clear();
      for (const link of links.values()) finish(link);
      wss.close();
    },
  };
}
