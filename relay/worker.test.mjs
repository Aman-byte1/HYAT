import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { relay } from './worker.mjs';

const env = { TX_KEY: 'local-test-only' };
const body = 'device=TX-001&boot=1&ctr=2&field1=0&status=A%2BB';
const signed = body + '&sig=' + createHmac('sha256', env.TX_KEY).update(body).digest('hex');
const url = 'http://example.test/api/update';
const get = data => new Request(url + '?' + data);
const post = data => new Request(url, {method:'POST', body:data, headers:{'content-length':String(data.length)}});

test('health and invalid requests never reach HYAT', async () => {
  let calls = 0;
  for (const [request, status] of [
    [new Request('http://example.test/health'), 200], [get(''), 401],
    [get(body), 401], [post(signed.replace('field1=0','field1=1')), 401],
    [post('x'.repeat(32769)), 413], [get('key=unsafe&'+signed), 400],
  ]) assert.equal((await relay(request, env, () => calls++)).status, status);
  assert.equal(calls, 0);
});

for (const build of [get, post]) test(build.name + ' preserves signed bytes over HTTPS', async () => {
  const res = await relay(build(signed), env, async (target, init) => {
    assert.equal(target, 'https://hyat-nine.vercel.app/api/update');
    assert.equal(init.body, signed);
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'manual');
    return new Response('OK');
  });
  assert.equal(await res.text(), 'OK');
});

test('upstream failures never acknowledge a reading', async () => {
  for (const send of [() => new Response('login'), () => {throw Error();}]) {
    assert.equal((await relay(get(signed), env, send)).status, 502);
  }
});

const bridge = { TX_BRIDGE: JSON.stringify({device:'test-device',upstream:'test-signing'}) };
const prefix = 'device=TX-001&key=test-device&';
for (const data of ['v2=230&v4=0&v6=na','d1=230&d2=0&d3=na','dn1=230&dn2=0&dn3=na','field2=230&field4=0&field6=na']) {
  test('downstream only ' + data, async () => {
    const response = await relay(get(prefix+data), bridge, async (_, init) => {
      const [raw, sig] = init.body.split('&sig=');
      assert.equal(sig,createHmac('sha256','test-signing').update(raw).digest('hex'));
      assert(!raw.includes('test-device'));
      const p = new URLSearchParams(raw);
      assert.deepEqual([1,2,3,4,5,6].map(i=>p.get('v'+i)),[null,'230',null,'0',null,'na']);
      return new Response('OK');
    });
    assert.equal(response.status,200);
  });
}
test('reject missing, duplicate and conflicting data', async () => {
  let calls=0;
  for(const data of ['','key=other&v2=1','v2=1&d1=1','sig=bad&v2=2','csq=8']) {
    assert.equal((await relay(get(prefix+data),bridge,()=>calls++)).status,400);
  }
  assert.equal((await relay(get('device=TX-001&key=bad&v2=2'),bridge,()=>calls++)).status,401);
  assert.equal(calls,0);
});
