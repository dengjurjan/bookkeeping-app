import dgram from 'node:dgram';
// Auto-find: what a server announces, what a client accepts from the network, and a real exchange over real sockets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import mdns from 'multicast-dns';
import { announce, browse, isLocalNetworkAddress, SERVICE, type MdnsLike } from '../src/discovery.ts';

const FP = 'ab'.repeat(32);

/** A pretend network: everything one end sends, every other end hears. Packets are plain objects, as the library hands them over. */
function bus() {
  const ends = new Set<{ q: ((p: any, r: any) => void)[]; r: ((p: any, r: any) => void)[] }>();
  const sent: any[] = [];
  const make = (): MdnsLike => {
    const me = { q: [] as any[], r: [] as any[] };
    ends.add(me);
    return {
      on: ((ev: string, fn: any) => { if (ev === 'query') me.q.push(fn); else if (ev === 'response') me.r.push(fn); }) as MdnsLike['on'],
      respond: (res: any, rinfo?: any) => { sent.push(res); for (const e of ends) if (e !== me) queueMicrotask(() => e.r.forEach((f) => f(res, { address: '192.168.1.50', port: 5353 }))); void rinfo; },
      query: (q: any) => { for (const e of ends) if (e !== me) queueMicrotask(() => e.q.forEach((f) => f(q, { address: '192.168.1.60', port: 40000 }))); },
      destroy: (cb) => { ends.delete(me); cb?.(); },
    };
  };
  return { make, sent };
}
/** An end that only says what it is told to, for sending a client packets from a stranger. */
const stranger = (packets: any[], source = '192.168.1.77'): (() => MdnsLike) => () => {
  let fn: any;
  return { on: ((ev: string, f: any) => { if (ev === 'response') fn = f; }) as MdnsLike['on'], respond: () => {}, query: () => { for (const p of packets) queueMicrotask(() => fn(p, { address: source, port: 5353 })); }, destroy: (cb) => cb?.() };
};
const good = (over: Record<string, any> = {}) => {
  const inst = `${over.label ?? 'Office'}.${SERVICE}`;
  return {
    answers: [{ name: SERVICE, type: 'PTR', ttl: 120, data: inst }],
    additionals: [
      { name: inst, type: 'SRV', ttl: 120, data: { port: over.port ?? 4443, target: `${String(over.label ?? 'Office').toLowerCase().replace(/[^a-z0-9]+/g, '-')}.local` } },
      { name: inst, type: 'TXT', ttl: 120, data: over.txt ?? ['v=1', `fp=${over.fp ?? FP}`] },
      ...(over.noAddress ? [] : [{ name: `${String(over.label ?? 'Office').toLowerCase().replace(/[^a-z0-9]+/g, '-')}.local`, type: 'A', ttl: 120, data: over.ip ?? '192.168.1.20' }]),
    ],
  };
};

test('a server is found, with its name, port, address and fingerprint, and nothing else', async () => {
  const b = bus();
  const a = announce({ name: 'Front Office', port: 4443, fingerprint: FP, addresses: ['192.168.1.20'] }, { create: b.make });
  const found = await browse({ create: b.make, timeoutMs: 60 });
  assert.deepEqual(found, [{ name: 'Front Office', address: '192.168.1.20', port: 4443, fingerprint: FP }]);
  const everything = JSON.stringify(b.sent);
  assert.match(everything, /v=1/);
  assert.ok(!/company|password|secret|credential|token/i.test(everything), 'only a name, a port, an address and a fingerprint are announced');
  await a.stop();
  assert.equal((await browse({ create: b.make, timeoutMs: 40 })).length, 0, 'after goodbye, nothing is found');
});

test('a goodbye (time to live 0) removes a server from what a client has heard', async () => {
  const bye = good(); bye.answers[0].ttl = 0;
  assert.deepEqual(await browse({ create: stranger([good(), bye]), timeoutMs: 40 }), []);
});

test('what does not fit is ignored: a bad fingerprint, a low port, a public or loopback address, another version, no details', async () => {
  const packets = [
    good({ label: 'a', fp: 'zz'.repeat(32) }), good({ label: 'b', fp: 'ab' }), good({ label: 'c', port: 80 }), good({ label: 'd', port: 70000 }),
    good({ label: 'e', ip: '8.8.8.8' }), good({ label: 'f', ip: '127.0.0.1' }), good({ label: 'g', noAddress: true }),
    good({ label: 'h', txt: ['v=2', `fp=${FP}`] }), good({ label: 'i', txt: [] }),
    { answers: [{ name: SERVICE, type: 'PTR', ttl: 120, data: `j.${SERVICE}` }], additionals: [] }, // no SRV, no TXT
    { answers: 'not a list', additionals: null }, null, {},
    good({ label: 'Fine', fp: 'cd'.repeat(32) }),
  ];
  // heard from a public address: only an announced local address can be used, and the entries without one are dropped
  assert.deepEqual((await browse({ create: stranger(packets as any[], '8.8.4.4'), timeoutMs: 40 })).map((f) => f.name), ['Fine']);
  // heard from a local address: an entry with no usable announced address is found at the address it came from
  const near = await browse({ create: stranger(packets as any[], '192.168.1.77'), timeoutMs: 40 });
  assert.ok(near.some((f) => f.name === 'Fine'));
  assert.ok(near.every((f) => isLocalNetworkAddress(f.address)), 'never a public or loopback address');
  assert.ok(!near.some((f) => ['a', 'b', 'c', 'd', 'h', 'i', 'j'].includes(f.name)), 'malformed ones are never listed');
});

test('names are cleaned, repeats are joined, and no more than 25 are listed', async () => {
  const many = Array.from({ length: 40 }, (_, i) => good({ label: `Server ${String(i).padStart(2, '0')}`, ip: `192.168.1.${i + 1}`, fp: (i.toString(16).padStart(2, '0')).repeat(32) }));
  const found = await browse({ create: stranger([...many, good({ label: 'Server 00', ip: '192.168.1.1', fp: '00'.repeat(32) })]), timeoutMs: 40 });
  assert.equal(found.length, 25);
  assert.equal(new Set(found.map((f) => `${f.fingerprint}${f.address}`)).size, 25);
  const odd = await browse({ create: stranger([good({ label: 'Evil\u0000\u0007 <b>x</b>   Co' })]), timeoutMs: 40 });
  assert.equal(odd[0].name, 'Evil <b>x</b> Co', 'control characters are removed; the rest is shown as text');
});

test('local-network addresses only', () => {
  for (const ok of ['10.0.0.5', '172.16.0.1', '172.31.255.254', '192.168.0.1', '169.254.1.1', '100.64.0.1']) assert.equal(isLocalNetworkAddress(ok), true, ok);
  for (const bad of ['8.8.8.8', '172.32.0.1', '172.15.0.1', '192.169.0.1', '100.128.0.1', '999.1.1.1', '1.2.3', '::1', 'fe80::1', '', '10.0.0.5.6']) assert.equal(isLocalNetworkAddress(bad), false, bad);
  assert.equal(isLocalNetworkAddress('127.0.0.1'), false);
  assert.equal(isLocalNetworkAddress('127.0.0.1', true), true);
});

test('announcing refuses nonsense', () => {
  const b = bus();
  assert.throws(() => announce({ port: 4443, fingerprint: 'short' }, { create: b.make }));
  assert.throws(() => announce({ port: 0, fingerprint: FP }, { create: b.make }));
  assert.throws(() => announce({ port: 70000, fingerprint: FP }, { create: b.make }));
});

test('over real sockets: the announcement is encoded, sent, decoded and found (and the questions are answered directly to a client on an ordinary port)', async (t) => {
  // Real UDP between two sockets on this computer; the multicast address itself is not used, so this works wherever UDP does.
  let responder: any;
  let port: number;
  try {
    const probe = dgram.createSocket('udp4');
    port = await new Promise<number>((resolve, reject) => {
      probe.once('error', reject);
      probe.bind(0, '127.0.0.1', () => resolve(probe.address().port));
    });
    await new Promise<void>((r) => probe.close(() => r()));
    responder = mdns({ multicast: false, port, interface: '127.0.0.1' });
    await new Promise<void>((resolve, reject) => {
      responder.once('ready', resolve);
      responder.once('error', reject);
      setTimeout(() => reject(new Error('no socket')), 3000).unref();
    });
  } catch {
    try { responder?.destroy(); } catch { /* nothing to close */ }
    t.skip('this system will not open the sockets the test needs');
    return;
  }
  const a = announce({ name: 'Real Socket Server', port: 4443, fingerprint: FP, addresses: ['127.0.0.1'] }, { create: () => responder as MdnsLike });
  const found = await browse({ create: () => mdns({ multicast: false, port: 0, interface: '127.0.0.1' }) as unknown as MdnsLike, target: { address: '127.0.0.1', port }, allowLoopback: true, timeoutMs: 1200 });
  await a.stop();
  assert.deepEqual(found, [{ name: 'Real Socket Server', address: '127.0.0.1', port: 4443, fingerprint: FP }]);
});
