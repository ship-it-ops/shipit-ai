// A stand-in Redis for tests of how a BullMQ queue or worker closes while its
// connection is still being set up (exported through @shipit-ai/agents/testing;
// app code never imports it). It speaks just enough of the protocol for ioredis
// to connect and for BullMQ to start, and it holds back one answer: BullMQ sets
// a connection up by asking for the server version with INFO. That is the
// second INFO on a connection (the first is ioredis's own ready check), and it
// is answered only after `setupDelayMs`.
import { createServer, type Socket } from 'node:net';

export interface SlowSetupRedis {
  url: string;
  /** Resolves once a set-up INFO has arrived and is waiting for its answer. */
  setupAsked: Promise<void>;
  close(): Promise<void>;
}

const OK = '+OK\r\n';
const INFO_BODY = 'redis_version:7.2.0\r\nloading:0\r\n';
const INFO = `$${Buffer.byteLength(INFO_BODY)}\r\n${INFO_BODY}\r\n`;

/** Takes one complete command (an array of bulk strings) off the front of `text`. */
function takeCommand(text: string): { args: string[]; length: number } | null {
  const head = /^\*(\d+)\r\n/.exec(text);
  if (!head) return null;
  let at = head[0].length;
  const args: string[] = [];
  for (let i = 0; i < Number(head[1]); i++) {
    const size = /^\$(\d+)\r\n/.exec(text.slice(at));
    if (!size) return null;
    const start = at + size[0].length;
    const end = start + Number(size[1]);
    if (text.length < end + 2) return null;
    args.push(text.slice(start, end));
    at = end + 2;
  }
  return { args, length: at };
}

export async function startRedisWithSlowSetup(opts: {
  setupDelayMs: number;
}): Promise<SlowSetupRedis> {
  const sockets = new Set<Socket>();
  let asked!: () => void;
  const setupAsked = new Promise<void>((resolve) => (asked = resolve));

  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    // latin1 keeps one character per byte, so lengths in the protocol hold.
    let pending = '';
    let infos = 0;
    socket.on('data', (chunk) => {
      pending += chunk.toString('latin1');
      for (let command = takeCommand(pending); command; command = takeCommand(pending)) {
        pending = pending.slice(command.length);
        switch (command.args[0]?.toLowerCase()) {
          case 'info':
            infos += 1;
            if (infos === 1) {
              socket.write(INFO);
            } else {
              asked();
              setTimeout(() => {
                if (!socket.destroyed) socket.write(INFO);
              }, opts.setupDelayMs);
            }
            break;
          case 'quit':
            socket.end(OK);
            break;
          // BullMQ's scripts: say the script is not cached, then give its EVAL
          // an empty result (no job to work on).
          case 'evalsha':
            socket.write('-NOSCRIPT No matching script.\r\n');
            break;
          case 'eval':
            socket.write('*0\r\n');
            break;
          // A worker's blocking wait for a job: no answer until it hangs up.
          case 'bzpopmin':
            break;
          default:
            socket.write(OK);
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port to listen on');

  return {
    url: `redis://127.0.0.1:${address.port}`,
    setupAsked,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
