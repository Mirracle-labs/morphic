import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { test } from 'node:test';
import postgres, { type Sql } from 'postgres';
import { copyTable } from '../src/db-clone.ts';

type MockRole = 'source' | 'destination';

function message(type: string, payload = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(5);
  header[0] = type.charCodeAt(0);
  header.writeInt32BE(payload.length + 4, 1);
  return Buffer.concat([header, payload]);
}

function startupResponse(): Buffer {
  return Buffer.concat([
    message('R', Buffer.alloc(4)),
    message('S', Buffer.concat([Buffer.from('server_version\0'), Buffer.from('16.0\0')])),
    message('S', Buffer.from('client_encoding\0UTF8\0')),
    message('Z', Buffer.from('I')),
  ]);
}

function copyResponse(): Buffer {
  return Buffer.concat([
    message('H', Buffer.from([0, 0, 0])),
    message('d', Buffer.alloc(64 * 1024, 97)),
    message('c'),
    message('C', Buffer.from('COPY 1\0')),
    message('Z', Buffer.from('I')),
  ]);
}

function selectResponse(): Buffer {
  const columnName = Buffer.from('value\0');
  const rowDescription = Buffer.alloc(2 + columnName.length + 18);
  rowDescription.writeUInt16BE(1, 0);
  columnName.copy(rowDescription, 2);
  const field = 2 + columnName.length;
  rowDescription.writeUInt32BE(0, field);
  rowDescription.writeUInt16BE(0, field + 4);
  rowDescription.writeUInt32BE(23, field + 6);
  rowDescription.writeInt16BE(4, field + 10);
  rowDescription.writeInt32BE(-1, field + 12);
  rowDescription.writeUInt16BE(0, field + 16);

  const dataRow = Buffer.alloc(7);
  dataRow.writeUInt16BE(1, 0);
  dataRow.writeInt32BE(1, 2);
  dataRow[6] = 49;
  return Buffer.concat([
    message('T', rowDescription),
    message('D', dataRow),
    message('C', Buffer.from('SELECT 1\0')),
    message('Z', Buffer.from('I')),
  ]);
}

function mockPostgres(role: MockRole): {
  server: Server;
  sockets: Set<Socket>;
  start(): Promise<number>;
  close(): Promise<void>;
  queries: string[];
} {
  const sockets = new Set<Socket>();
  const queries: string[] = [];
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let startup = true;
    let incoming = Buffer.alloc(0);

    socket.on('data', (chunk) => {
      incoming = Buffer.concat([incoming, chunk]);
      while (true) {
        if (startup) {
          if (incoming.length < 4) return;
          const length = incoming.readInt32BE(0);
          if (incoming.length < length) return;
          incoming = incoming.subarray(length);
          startup = false;
          socket.write(startupResponse());
          continue;
        }

        if (incoming.length < 5) return;
        const length = incoming.readInt32BE(1);
        if (incoming.length < length + 1) return;
        const type = String.fromCharCode(incoming[0]!);
        const body = incoming.subarray(5, length + 1);
        incoming = incoming.subarray(length + 1);

        if (type === 'Q') {
          const query = body.toString('utf8').replace(/\0$/, '');
          queries.push(query);
          if (role === 'source' && query.startsWith('COPY ')) {
            socket.write(copyResponse());
          } else if (role === 'destination' && query.startsWith('COPY ')) {
            socket.write(message('G', Buffer.from([0, 0, 0])));
          } else if (role === 'source' && query.startsWith('select 1')) {
            socket.write(selectResponse());
          }
        } else if (role === 'destination' && type === 'c') {
          socket.write(Buffer.concat([message('C', Buffer.from('COPY 1\0')), message('Z', Buffer.from('I'))]));
        }
      }
    });
  });

  return {
    server,
    sockets,
    queries,
    async start() {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      return (server.address() as AddressInfo).port;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('copyTable resumes the source socket before the next query', { timeout: 5000 }, async () => {
  const sourceServer = mockPostgres('source');
  const destinationServer = mockPostgres('destination');
  const options = { max: 1, connect_timeout: 2, idle_timeout: 0, ssl: false, fetch_types: false };
  const table = { name: 'probe', pkColumn: 'value', columns: ['value'] };
  const clients: Sql[] = [];
  let timeout: NodeJS.Timeout | undefined;

  try {
    const [sourcePort, destinationPort] = await Promise.all([sourceServer.start(), destinationServer.start()]);
    const src = postgres(`postgres://test:test@127.0.0.1:${sourcePort}/test`, options);
    const dst = postgres(`postgres://test:test@127.0.0.1:${destinationPort}/test`, options);
    clients.push(src, dst);

    await Promise.race([
      (async () => {
        await copyTable(src, dst, table);
        const [row] = await src.unsafe('select 1 as value').simple();
        assert.equal(row?.value, 1);
        assert.deepEqual(sourceServer.queries, ['COPY public."probe" ("value") TO STDOUT', 'select 1 as value']);
        assert.deepEqual(destinationServer.queries, ['COPY public."probe" ("value") FROM STDIN']);
      })(),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('copyTable regression test timed out')), 1500);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
    await Promise.allSettled(clients.map((client) => client.end({ timeout: 1 })));
    await Promise.all([sourceServer.close(), destinationServer.close()]);
  }
});
