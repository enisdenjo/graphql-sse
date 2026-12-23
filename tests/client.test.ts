import { vitest, it, expect, describe } from 'vitest';
import http from 'http';
import {
  createClient,
  NetworkError,
  StreamMessage,
  StreamEvent,
} from '../src/client';
import { createTFetch } from './utils/tfetch';
import { tsubscribe } from './utils/tsubscribe';
import { pong } from './fixtures/simple';
import { queue, sleep } from './utils/testkit';
import { createHandler } from '../src/use/http';
import { schema } from './fixtures/simple';
import EventSource from 'eventsource';
import { startDisposableServer } from './utils/tserver';

function noop() {
  // do nothing
}

it('should use the provided headers', async () => {
  // single connection mode
  let headers!: Headers;
  let { fetch } = createTFetch({
    authenticate: (req) => {
      headers = req.raw.headers;
      return '';
    },
  });

  const singleConnClient = createClient({
    singleConnection: true,
    url: 'http://localhost',
    fetchFn: fetch,
    retryAttempts: 0,
    headers: () => {
      return { 'x-single': 'header' };
    },
  });

  let client = tsubscribe(singleConnClient, {
    query: '{ getValue }',
  });
  await Promise.race([client.throwOnError(), client.waitForComplete()]);
  client.dispose();

  expect(headers.get('x-single')).toBe('header');

  // distinct connections mode
  ({ fetch } = createTFetch({
    authenticate: (req) => {
      headers = req.raw.headers;
      return '';
    },
  }));

  const distinctConnClient = createClient({
    singleConnection: false,
    url: 'http://localhost',
    fetchFn: fetch,
    retryAttempts: 0,
    headers: (request) => ({
      'x-distinct': 'header',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ...(request.extensions?.http as any)?.headers,
    }),
  });

  client = tsubscribe(distinctConnClient, {
    query: '{ getValue }',
    extensions: {
      http: {
        headers: {
          'x-per-request': 'getValue',
        },
      },
    },
  });
  await Promise.race([client.throwOnError(), client.waitForComplete()]);
  client.dispose();

  expect(headers.get('x-distinct')).toBe('header');
  expect(headers.get('x-per-request')).toBe('getValue');
});

it('should supply all valid messages received to onMessage', async () => {
  const { fetch } = createTFetch();

  // single connection mode
  let msgs: StreamMessage<boolean, StreamEvent>[] = [];
  const singleConnClient = createClient({
    singleConnection: true,
    url: 'http://localhost',
    fetchFn: fetch,
    retryAttempts: 0,
    generateID: () => 'veryunique',
    onMessage: (msg) => msgs.push(msg),
  });
  let sub = tsubscribe(singleConnClient, {
    query: '{ getValue }',
  });
  await Promise.race([sub.throwOnError(), sub.waitForComplete()]);
  expect(msgs).toMatchInlineSnapshot(`
    [
      {
        "data": {
          "id": "veryunique",
          "payload": {
            "data": {
              "getValue": "value",
            },
          },
        },
        "event": "next",
      },
      {
        "data": {
          "id": "veryunique",
        },
        "event": "complete",
      },
    ]
  `);

  // distinct connection mode
  msgs = [];
  const distinctConnsClient = createClient({
    singleConnection: false,
    url: 'http://localhost',
    fetchFn: fetch,
    retryAttempts: 0,
    generateID: () => 'veryunique',
    onMessage: (msg) => msgs.push(msg),
  });
  sub = tsubscribe(distinctConnsClient, {
    query: '{ getValue }',
  });
  await Promise.race([sub.throwOnError(), sub.waitForComplete()]);
  expect(msgs).toMatchInlineSnapshot(`
    [
      {
        "data": {
          "data": {
            "getValue": "value",
          },
        },
        "event": "next",
      },
      {
        "data": null,
        "event": "complete",
      },
    ]
  `);
});

it('should report error to sink if server goes away', async () => {
  const { fetch, dispose } = createTFetch();

  const client = createClient({
    fetchFn: fetch,
    url: 'http://localhost',
    retryAttempts: 0,
  });

  const sub = tsubscribe(client, {
    query: `subscription { ping(key: "${Math.random()}") }`,
  });

  await dispose();

  await expect(sub.waitForError()).resolves.toMatchInlineSnapshot(
    `[NetworkError: Connection closed while having active streams]`,
  );
});

it('should report error to sink if server goes away during generator emission', async () => {
  const { fetch, dispose } = createTFetch();

  const client = createClient({
    fetchFn: fetch,
    url: 'http://localhost',
    retryAttempts: 0,
  });

  const sub = tsubscribe(client, {
    query: 'subscription { slowGreetings }',
  });
  await sub.waitForNext();

  await dispose();

  await expect(sub.waitForError()).resolves.toMatchInlineSnapshot(
    `[NetworkError: Connection closed while having active streams]`,
  );
});

it('should accept and handle multiline responses', async () => {
  const { fetch, dispose } = createTFetch();

  const client = createClient({
    fetchFn: fetch,
    url: 'http://localhost',
    retryAttempts: 0,
  });

  const sub = tsubscribe(client, {
    query: '{ getMultiline }',
  });

  await expect(sub.waitForNext()).resolves.toMatchInlineSnapshot(`
    {
      "data": {
        "getMultiline": "some

    thing",
      },
    }
  `);

  await dispose();
});

describe('single connection mode', () => {
  it('should not call complete after subscription error', async () => {
    const { fetch } = createTFetch();

    const client = createClient({
      singleConnection: true,
      url: 'http://localhost',
      fetchFn: fetch,
      retryAttempts: 0,
    });

    const sub = tsubscribe(client, {
      query: '}}',
    });

    await expect(
      Promise.race([sub.waitForError(), sub.waitForComplete()]),
    ).resolves.toMatchInlineSnapshot(
      `[NetworkError: Server responded with 400: Bad Request]`,
    );
  });

  it('should execute a simple query', async () => {
    const { fetch } = createTFetch();

    const client = createClient({
      singleConnection: true,
      url: 'http://localhost',
      fetchFn: fetch,
      retryAttempts: 0,
    });

    const sub = tsubscribe(client, {
      query: '{ getValue }',
    });

    await expect(sub.waitForNext()).resolves.toMatchInlineSnapshot(`
      {
        "data": {
          "getValue": "value",
        },
      }
    `);

    await sub.waitForComplete();
  });

  it('should complete subscriptions when disposing them', async () => {
    const { fetch } = createTFetch();

    const client = createClient({
      singleConnection: true,
      url: 'http://localhost',
      fetchFn: fetch,
      retryAttempts: 0,
      lazy: true,
    });

    const key = Math.random().toString();
    const sub = tsubscribe(client, {
      query: `subscription { ping(key: "${key}") }`,
    });

    setTimeout(() => pong(key), 0);

    await expect(sub.waitForNext()).resolves.toMatchInlineSnapshot(`
      {
        "data": {
          "ping": "pong",
        },
      }
    `);

    sub.dispose();

    await sub.waitForComplete();
  });

  it('should not leak client listeners when the subscription is disposed', async () => {
    const { fetch, waitForOperation } = createTFetch();

    let abortCalls = 0;
    class TAbortController extends AbortController {
      abort() {
        abortCalls++;
        super.abort();
      }
    }

    const client = createClient({
      singleConnection: true,
      url: 'http://localhost',
      fetchFn: fetch,
      retryAttempts: 0,
      abortControllerImpl: TAbortController,
    });

    const sub = tsubscribe(client, {
      query: `subscription { ping(key: "${Math.random()}") }`,
    });
    await waitForOperation();

    sub.dispose();
    await sub.waitForComplete();

    // stale listeners would abort again on client dispose
    const callsBeforeDispose = abortCalls;
    client.dispose();
    expect(abortCalls).toBe(callsBeforeDispose);
  });

  describe('lazy', () => {
    it('should connect on first subscribe and disconnect on last complete', async () => {
      const { fetch, waitForOperation, waitForRequest } = createTFetch();

      const client = createClient({
        singleConnection: true,
        lazy: true,
        url: 'http://localhost',
        fetchFn: fetch,
        retryAttempts: 0,
      });

      const sub1 = tsubscribe(client, {
        query: `subscription { ping(key: "${Math.random()}") }`,
      });
      await waitForOperation();

      // put
      await waitForRequest();
      // stream
      const streamReq = await waitForRequest();

      const sub2 = tsubscribe(client, {
        query: `subscription { ping(key: "${Math.random()}") }`,
      });
      await waitForOperation();

      sub1.dispose();
      await sub1.waitForComplete();
      await sleep(20);
      expect(streamReq.signal.aborted).toBeFalsy();

      sub2.dispose();
      await sub2.waitForComplete();
      await sleep(20);
      expect(streamReq.signal.aborted).toBeTruthy();
    });

    it('should disconnect after the lazyCloseTimeout has passed after last unsubscribe', async () => {
      const { fetch, waitForOperation, waitForRequest } = createTFetch();

      const client = createClient({
        singleConnection: true,
        lazy: true, // default
        lazyCloseTimeout: 20,
        url: 'http://localhost',
        fetchFn: fetch,
        retryAttempts: 0,
      });

      const sub = tsubscribe(client, {
        query: `subscription { ping(key: "${Math.random()}") }`,
      });
      await waitForOperation();

      // put
      await waitForRequest();
      // stream
      const streamReq = await waitForRequest();

      sub.dispose();
      await sub.waitForComplete();

      await sleep(10);
      // still connected due to timeout
      expect(streamReq.signal.aborted).toBeFalsy();

      await sleep(10);
      // but will disconnect after timeout
      expect(streamReq.signal.aborted).toBeTruthy();
    });
  });

  describe('non-lazy', () => {
    it('should connect as soon as the client is created and disconnect when disposed', async () => {
      const { fetch, waitForRequest } = createTFetch();

      const client = createClient({
        singleConnection: true,
        url: 'http://localhost',
        fetchFn: fetch,
        retryAttempts: 0,
        lazy: false,
        onNonLazyError: noop, // avoiding premature close errors
      });

      // put
      await waitForRequest();
      // stream
      const stream = await waitForRequest();

      client.dispose();

      expect(stream.signal.aborted).toBeTruthy();
    });

    it('should respect retry attempts when operation requests fail', async () => {
      const { fetch } = createTFetch();

      let posts = 0;
      const client = createClient({
        singleConnection: true,
        lazy: false,
        url: 'http://localhost',
        fetchFn: (input: RequestInfo, init?: RequestInit) => {
          if (init?.method === 'POST' && ++posts > 10) {
            // hang to avoid retrying forever
            return new Promise(noop);
          }
          return fetch(input, init);
        },
        retryAttempts: 2,
        retry: () => Promise.resolve(),
        onNonLazyError: noop, // avoiding premature close errors
      });

      const sub = tsubscribe(client, { query: '{ notExists }' });
      const err = await Promise.race([sub.waitForError(), sleep(100)]);
      expect(posts).toBe(3); // initial request + 2 retries
      expect(err).toBeInstanceOf(NetworkError);

      client.dispose();
    });

    it('should keep the connection when disposing a subscription waiting for retry', async () => {
      const { fetch, waitForRequest } = createTFetch();

      const retrying = queue<void>();
      let continueRetry = noop;
      const client = createClient({
        singleConnection: true,
        lazy: false,
        url: 'http://localhost',
        fetchFn: fetch,
        retry: () => {
          retrying.add();
          return new Promise((resolve) => (continueRetry = resolve));
        },
        onNonLazyError: noop, // avoiding premature close errors
      });
      await waitForRequest(); // reservation
      const stream = await waitForRequest();

      const sub = tsubscribe(client, { query: '{ notExists }' });
      await retrying.next();
      sub.dispose();
      continueRetry();
      await sub.waitForComplete();
      expect(stream.signal.aborted).toBeFalsy();

      const nextSub = tsubscribe(client, { query: '{ getValue }' });
      await Promise.race([nextSub.throwOnError(), nextSub.waitForNext()]);

      client.dispose();
    });

    it('should not count reconnects as failed operation requests', async () => {
      const { fetch, waitForOperation, dispose } = createTFetch();

      const retries: number[] = [];
      const client = createClient({
        singleConnection: true,
        lazy: false,
        url: 'http://localhost',
        fetchFn: fetch,
        retryAttempts: 2,
        retry: async (n) => {
          retries.push(n);
        },
        onNonLazyError: noop, // avoiding premature close errors
      });

      const pingKey = Math.random().toString();
      const quiet = tsubscribe(client, {
        query: `subscription { ping(key: "${Math.random()}") }`,
      });
      const chatty = tsubscribe(client, {
        query: `subscription { ping(key: "${pingKey}") }`,
      });
      let quietErr: unknown;
      quiet.waitForError().then((err) => (quietErr = err));

      for (let i = 0; i < 4; i++) {
        await waitForOperation();
        await waitForOperation();
        pong(pingKey);
        await chatty.waitForNext();
        await dispose(); // connection drops
      }
      await waitForOperation();
      await waitForOperation();

      expect(quietErr).toBeUndefined();
      expect(retries).toEqual([0, 0, 0, 0]);

      client.dispose();
    });
  });

  it('should respect retry attempts when server goes away after connecting', async () => {
    const { fetch, waitForRequest, dispose } = createTFetch();

    const client = createClient({
      singleConnection: true,
      fetchFn: fetch,
      url: 'http://localhost',
      retryAttempts: 2,
      retry: () => Promise.resolve(),
    });

    const sub = tsubscribe(client, {
      query: `subscription { ping(key: "${Math.random()}") }`,
    });

    // start
    await waitForRequest(); // reservation
    await waitForRequest(); // connect
    await waitForRequest(); // operation
    await dispose();

    // 1st retry
    await waitForRequest(); // reservation
    await waitForRequest(); // connect
    await waitForRequest(); // operation
    await dispose();

    // 2nd retry
    await waitForRequest(); // reservation
    await waitForRequest(); // connect
    await waitForRequest(); // operation
    await dispose();

    // no more retries
    await expect(
      Promise.race([waitForRequest(), sub.waitForError()]),
    ).resolves.toMatchInlineSnapshot(
      `[NetworkError: Connection closed while having active streams]`,
    );
  });
});

describe('distinct connections mode', () => {
  it('should use the provided url', async () => {
    const { fetch, waitForRequest, waitForOperation } = createTFetch();

    const client = createClient({
      singleConnection: false,
      url: (request) => `http://localhost/${request.operationName}`,
      retryAttempts: 0,
      fetchFn: fetch,
    });

    const sub1 = tsubscribe(client, {
      operationName: 'Ping1',
      query: `subscription Ping1 { ping(key: "${Math.random()}") }`,
    });
    await waitForOperation();
    const stream1 = await waitForRequest();

    sub1.dispose();
    await Promise.race([sub1.throwOnError(), sub1.waitForComplete()]);

    expect(stream1.url).toBe('http://localhost/Ping1');
  });

  it('should not call complete after subscription error', async () => {
    const { fetch } = createTFetch();

    const client = createClient({
      url: 'http://localhost',
      fetchFn: fetch,
      retryAttempts: 0,
    });

    const sub = tsubscribe(client, {
      query: '}}',
    });

    await sub.waitForError();

    await Promise.race([
      sleep(20),
      sub.waitForComplete().then(() => {
        throw new Error("Shouldn't have completed");
      }),
    ]);
  });

  it('should establish separate connections for each subscribe', async () => {
    const { fetch, waitForRequest, waitForOperation } = createTFetch();

    const client = createClient({
      singleConnection: false,
      url: 'http://localhost',
      retryAttempts: 0,
      fetchFn: fetch,
    });

    const sub1 = tsubscribe(client, {
      query: `subscription { ping(key: "${Math.random()}") }`,
    });
    await waitForOperation();
    const stream1 = await waitForRequest();

    const sub2 = tsubscribe(client, {
      query: `subscription { ping(key: "${Math.random()}") }`,
    });
    await waitForOperation();
    const stream2 = await waitForRequest();

    sub1.dispose();
    await Promise.race([sub1.throwOnError(), sub1.waitForComplete()]);
    expect(stream1.signal.aborted).toBeTruthy();

    sub2.dispose();
    await Promise.race([sub2.throwOnError(), sub2.waitForComplete()]);
    expect(stream2.signal.aborted).toBeTruthy();
  });

  it('should complete all connections when client disposes', async () => {
    const { fetch, waitForRequest, waitForOperation } = createTFetch();

    const client = createClient({
      singleConnection: false,
      url: 'http://localhost',
      retryAttempts: 0,
      fetchFn: fetch,
    });

    tsubscribe(client, {
      query: `subscription { ping(key: "${Math.random()}") }`,
    });
    await waitForOperation();
    const stream1 = await waitForRequest();

    tsubscribe(client, {
      query: `subscription { ping(key: "${Math.random()}") }`,
    });
    await waitForOperation();
    const stream2 = await waitForRequest();

    client.dispose();

    expect(stream1.signal.aborted).toBeTruthy();
    expect(stream2.signal.aborted).toBeTruthy();
  });

  it('should respect retry attempts when server goes away after connecting', async () => {
    const { fetch, waitForRequest, dispose } = createTFetch();

    const client = createClient({
      singleConnection: false,
      fetchFn: fetch,
      url: 'http://localhost',
      retryAttempts: 2,
      retry: () => Promise.resolve(),
    });

    const sub = tsubscribe(client, {
      query: `subscription { ping(key: "${Math.random()}") }`,
    });

    // start
    await waitForRequest();
    await dispose();

    // 1st retry
    await waitForRequest();
    await dispose();

    // 2nd retry
    await waitForRequest();
    await dispose();

    // no more retries
    await expect(
      Promise.race([waitForRequest(), sub.waitForError()]),
    ).resolves.toMatchInlineSnapshot(
      `[NetworkError: Connection closed while having active streams]`,
    );
  });

  it('should disconnect on unsubscribe even if no events are emitted', async () => {
    const { fetch, waitForRequest } = createTFetch();

    const client = createClient({
      singleConnection: false,
      url: 'http://localhost',
      fetchFn: fetch,
      retryAttempts: 0,
    });

    const sub = tsubscribe(client, {
      query: `subscription { ping(key: "${Math.random()}") }`,
    });

    const req = await waitForRequest();

    sub.dispose();

    expect(req.signal.aborted).toBeTruthy();
  });

  it('should not leak client listeners when the subscription is disposed', async () => {
    const { fetch, waitForOperation } = createTFetch();

    let abortCalls = 0;
    class TAbortController extends AbortController {
      abort() {
        abortCalls++;
        super.abort();
      }
    }

    const client = createClient({
      singleConnection: false,
      url: 'http://localhost',
      fetchFn: fetch,
      retryAttempts: 0,
      abortControllerImpl: TAbortController,
    });

    const sub = tsubscribe(client, {
      query: `subscription { ping(key: "${Math.random()}") }`,
    });
    await waitForOperation();

    sub.dispose();
    await sub.waitForComplete();

    // stale listeners would abort again on client dispose
    const callsBeforeDispose = abortCalls;
    client.dispose();
    expect(abortCalls).toBe(callsBeforeDispose);
  });

  it('should not leak client listeners when the subscription errors', async () => {
    const { fetch, waitForOperation, dispose } = createTFetch();

    let abortCalls = 0;
    class TAbortController extends AbortController {
      abort() {
        abortCalls++;
        super.abort();
      }
    }

    const client = createClient({
      singleConnection: false,
      url: 'http://localhost',
      fetchFn: fetch,
      retryAttempts: 0,
      abortControllerImpl: TAbortController,
    });

    const sub = tsubscribe(client, {
      query: `subscription { ping(key: "${Math.random()}") }`,
    });
    await waitForOperation();

    await dispose(); // server goes away
    await sub.waitForError();
    await new Promise((resolve) => setTimeout(resolve, 0)); // flush finally

    // stale listeners would abort again on client dispose
    const callsBeforeDispose = abortCalls;
    client.dispose();
    expect(abortCalls).toBe(callsBeforeDispose);
  });
});

describe('retries', () => {
  it('should keep retrying network errors until the retry attempts are exceeded', async () => {
    let tried = 0;
    const { fetch } = createTFetch({
      authenticate() {
        tried++;
        return [null, { status: 403, statusText: 'Forbidden' }];
      },
    });

    // non-lazy
    tried = 0;
    await new Promise<void>((resolve) => {
      const client = createClient({
        singleConnection: true,
        url: 'http://localhost',
        fetchFn: fetch,
        retryAttempts: 2,
        retry: () => Promise.resolve(),
        lazy: false,
        onNonLazyError: (err) => {
          expect(err).toMatchInlineSnapshot(
            `[NetworkError: Server responded with 403: Forbidden]`,
          );
          expect(tried).toBe(3); // initial + 2 retries
          resolve();
          client.dispose();
        },
      });
    });

    // lazy
    tried = 0;
    const singleConnClient = createClient({
      singleConnection: true,
      url: 'http://localhost',
      fetchFn: fetch,
      retryAttempts: 2,
      retry: () => Promise.resolve(),
    });
    let sub = tsubscribe(singleConnClient, { query: '{ getValue }' });
    await expect(sub.waitForError()).resolves.toMatchInlineSnapshot(
      `[NetworkError: Server responded with 403: Forbidden]`,
    );
    expect(tried).toBe(3); // initial + 2 retries
    singleConnClient.dispose();

    // distinct connections mode
    tried = 0;
    const distinctConnsClient = createClient({
      singleConnection: false,
      url: 'http://localhost',
      fetchFn: fetch,
      retryAttempts: 2,
      retry: () => Promise.resolve(),
    });
    sub = tsubscribe(distinctConnsClient, { query: '{ getValue }' });
    await expect(sub.waitForError()).resolves.toMatchInlineSnapshot(
      `[NetworkError: Server responded with 403: Forbidden]`,
    );
    expect(tried).toBe(3); // initial + 2 retries
    distinctConnsClient.dispose();
  });

  it('should retry network errors even if they occur during event emission', async () => {
    const { fetch, dispose } = createTFetch();

    const retryFn = vitest.fn(async () => {
      // noop
    });
    const client = createClient({
      url: 'http://localhost',
      fetchFn: fetch,
      retryAttempts: 1,
      retry: retryFn,
    });

    const sub = tsubscribe(client, {
      query: 'subscription { slowGreetings }',
    });

    await sub.waitForNext();

    await dispose();

    expect(retryFn).toHaveBeenCalled();

    client.dispose();
  });

  it('should not retry fatal errors occurring during event emission', async () => {
    const { fetch } = createTFetch();

    let msgsCount = 0;
    const fatalErr = new Error('Boom, I am fatal');
    const retryFn = vitest.fn(async () => {
      // noop
    });

    const client = createClient({
      url: 'http://localhost',
      fetchFn: fetch,
      retryAttempts: 1,
      retry: retryFn,
      onMessage: () => {
        // onMessage is in the middle of stream processing, throwing from it is considered fatal
        msgsCount++;
        if (msgsCount > 3) {
          throw fatalErr;
        }
      },
    });

    const sub = tsubscribe(client, {
      query: 'subscription { slowGreetings }',
    });

    await sub.waitForNext();

    await expect(sub.waitForError()).resolves.toBe(fatalErr);

    expect(retryFn).not.toHaveBeenCalled();
  });
});

describe('iterate', () => {
  it('should iterate a single result query', async () => {
    const { fetch } = createTFetch();

    const client = createClient({
      url: 'http://localhost',
      fetchFn: fetch,
      retryAttempts: 0,
    });

    const iterator = client.iterate({
      query: '{ getValue }',
    });

    await expect(iterator.next()).resolves.toMatchInlineSnapshot(`
      {
        "done": false,
        "value": {
          "data": {
            "getValue": "value",
          },
        },
      }
    `);

    await expect(iterator.next()).resolves.toMatchInlineSnapshot(`
      {
        "done": true,
        "value": undefined,
      }
    `);
  });

  it('should iterate over subscription events', async () => {
    const { fetch } = createTFetch();

    const client = createClient({
      url: 'http://localhost',
      fetchFn: fetch,
      retryAttempts: 0,
    });

    const iterator = client.iterate({
      query: 'subscription { greetings }',
    });

    // Hi
    await expect(iterator.next()).resolves.toBeDefined();
    // Bonjour
    await expect(iterator.next()).resolves.toBeDefined();
    // Hola
    await expect(iterator.next()).resolves.toBeDefined();
    // Ciao
    await expect(iterator.next()).resolves.toBeDefined();
    // Zdravo
    await expect(iterator.next()).resolves.toBeDefined();

    await expect(iterator.next()).resolves.toMatchInlineSnapshot(`
      {
        "done": true,
        "value": undefined,
      }
    `);
  });

  it('should report execution errors to iterator', async () => {
    const { fetch } = createTFetch();

    const client = createClient({
      url: 'http://localhost',
      fetchFn: fetch,
      retryAttempts: 0,
    });

    const iterator = client.iterate({
      query: 'subscription { throwing }',
    });

    await expect(iterator.next()).resolves.toMatchInlineSnapshot(`
      {
        "done": false,
        "value": {
          "errors": [
            {
              "locations": [
                {
                  "column": 16,
                  "line": 1,
                },
              ],
              "message": "Kaboom!",
              "path": [
                "throwing",
              ],
            },
          ],
        },
      }
    `);

    await expect(iterator.next()).resolves.toMatchInlineSnapshot(`
      {
        "done": true,
        "value": undefined,
      }
    `);
  });

  it('should throw in iterator connection errors', async () => {
    const { fetch, dispose } = createTFetch();

    const client = createClient({
      fetchFn: fetch,
      url: 'http://localhost',
      retryAttempts: 0,
    });

    const pingKey = Math.random().toString();
    const iterator = client.iterate({
      query: `subscription { ping(key: "${pingKey}") }`,
    });

    pong(pingKey);
    await expect(iterator.next()).resolves.toMatchInlineSnapshot(`
      {
        "done": false,
        "value": {
          "data": {
            "ping": "pong",
          },
        },
      }
    `);

    await dispose();

    await expect(iterator.next()).rejects.toMatchInlineSnapshot(
      `[NetworkError: Connection closed while having active streams]`,
    );
  });

  it('should complete subscription when iterator loop breaks', async () => {
    const { fetch, waitForRequest } = createTFetch();

    const client = createClient({
      fetchFn: fetch,
      url: 'http://localhost',
      retryAttempts: 0,
    });

    const pingKey = Math.random().toString();
    const iterator = client.iterate({
      query: `subscription { ping(key: "${pingKey}") }`,
    });
    iterator.return = vitest.fn(iterator.return!);

    const req = await waitForRequest();

    setTimeout(() => pong(pingKey), 0);

    for await (const val of iterator) {
      expect(val).toMatchInlineSnapshot(`
        {
          "data": {
            "ping": "pong",
          },
        }
      `);
      break;
    }

    expect(iterator.return).toHaveBeenCalled();

    expect(req.signal.aborted).toBeTruthy();
  });

  it('should complete subscription when iterator loop throws', async () => {
    const { fetch, waitForRequest } = createTFetch();

    const client = createClient({
      fetchFn: fetch,
      url: 'http://localhost',
      retryAttempts: 0,
    });

    const pingKey = Math.random().toString();
    const iterator = client.iterate({
      query: `subscription { ping(key: "${pingKey}") }`,
    });
    iterator.return = vitest.fn(iterator.return!);

    const req = await waitForRequest();

    setTimeout(() => pong(pingKey), 0);

    await expect(async () => {
      for await (const val of iterator) {
        expect(val).toMatchInlineSnapshot(`
          {
            "data": {
              "ping": "pong",
            },
          }
        `);
        throw new Error(':)');
      }
    }).rejects.toBeDefined();

    expect(iterator.return).toHaveBeenCalled();

    expect(req.signal.aborted).toBeTruthy();
  });

  it('should complete subscription when calling return directly on iterator', async () => {
    const { fetch, waitForRequest } = createTFetch();

    const client = createClient({
      fetchFn: fetch,
      url: 'http://localhost',
      retryAttempts: 0,
    });

    const pingKey = Math.random().toString();
    const iterator = client.iterate({
      query: `subscription { ping(key: "${pingKey}") }`,
    });

    const req = await waitForRequest();

    pong(pingKey);

    await expect(iterator.next()).resolves.toMatchInlineSnapshot(`
      {
        "done": false,
        "value": {
          "data": {
            "ping": "pong",
          },
        },
      }
    `);

    await expect(iterator.return?.()).resolves.toMatchInlineSnapshot(`
      {
        "done": true,
        "value": undefined,
      }
    `);

    await expect(iterator.next()).resolves.toMatchInlineSnapshot(`
      {
        "done": true,
        "value": undefined,
      }
    `);

    expect(req.signal.aborted).toBeTruthy();
  });
});

it('should support distinct connections mode with EventSource', async () => {
  const [serverUrl] = startDisposableServer(
    http.createServer(createHandler({ schema })),
  );

  const url = new URL(serverUrl);
  url.searchParams.set('query', 'subscription { greetings }');

  const source = new EventSource(url.toString());

  await expect(
    new Promise((resolve, reject) => {
      const msgs: unknown[] = [];
      source.addEventListener('next', ({ data }) => msgs.push(data));
      source.addEventListener('error', (e) => {
        source.close();
        reject(e);
      });
      source.addEventListener('complete', () => {
        source.close();
        resolve(msgs);
      });
    }),
  ).resolves.toMatchInlineSnapshot(`
    [
      "{"data":{"greetings":"Hi"}}",
      "{"data":{"greetings":"Bonjour"}}",
      "{"data":{"greetings":"Hola"}}",
      "{"data":{"greetings":"Ciao"}}",
      "{"data":{"greetings":"Zdravo"}}",
    ]
  `);
});

describe('event listeners', () => {
  describe('single connection mode', () => {
    it('should emit connection events', async () => {
      const { fetch } = createTFetch();

      const onConnecting = vitest.fn();
      const onConnected = vitest.fn();

      const client = createClient({
        singleConnection: true,
        url: 'http://localhost',
        fetchFn: fetch,
        retryAttempts: 0,
        on: {
          connecting: onConnecting,
          connected: onConnected,
        },
      });

      const iter = client.iterate({ query: '{ getValue }' });

      await iter.next(); // next
      await iter.next(); // complete

      expect(onConnecting).toHaveBeenCalledWith(false);
      expect(onConnected).toHaveBeenCalledWith(false);
    });

    it('should emit connection events when reconnecting', async () => {
      const { fetch, dispose } = createTFetch();

      const onConnecting = vitest.fn();
      const onConnected = vitest.fn();

      const client = createClient({
        singleConnection: true,
        url: 'http://localhost',
        fetchFn: fetch,
        retryAttempts: 1,
        retry: () => Promise.resolve(),
        on: {
          connecting: onConnecting,
          connected: onConnected,
        },
      });

      const pingId = Math.random() + '';
      const iter = client.iterate({
        query: `subscription { ping(key: "${pingId}") }`,
      });
      pong(pingId);

      await iter.next(); // next

      expect(onConnecting).toHaveBeenCalledWith(false);
      expect(onConnected).toHaveBeenCalledWith(false);

      await dispose();
      pong(pingId);

      await iter.next(); // next

      expect(onConnecting).toHaveBeenCalledWith(true);
      expect(onConnected).toHaveBeenCalledWith(true);
    });

    it('should emit "message" events', async () => {
      const { fetch } = createTFetch();

      const onMessage = vitest.fn();

      const client = createClient({
        singleConnection: true,
        url: 'http://localhost',
        fetchFn: fetch,
        retryAttempts: 0,
        generateID() {
          return '1';
        },
        on: {
          message: onMessage,
        },
      });

      const iter = client.iterate({ query: '{ getValue }' });

      await iter.next(); // next
      await iter.next(); // complete

      expect(onMessage.mock.calls).toMatchInlineSnapshot(`
        [
          [
            {
              "data": {
                "id": "1",
                "payload": {
                  "data": {
                    "getValue": "value",
                  },
                },
              },
              "event": "next",
            },
          ],
          [
            {
              "data": {
                "id": "1",
              },
              "event": "complete",
            },
          ],
        ]
      `);
    });

    it('should not emit events on subscription listeners', async () => {
      const { fetch } = createTFetch();

      const onConnecting = vitest.fn();
      const onMessage = vitest.fn();
      const onConnected = vitest.fn();

      const client = createClient({
        singleConnection: true,
        url: 'http://localhost',
        fetchFn: fetch,
        retryAttempts: 0,
        generateID() {
          return '1';
        },
        on: {
          connecting: onConnecting,
          message: onMessage,
          connected: onConnected,
        },
      });

      const iter = client.iterate(
        { query: '{ getValue }' },
        // @ts-expect-error testing
        {
          connecting: onConnecting,
          message: onMessage,
          connected: onConnected,
        },
      );
      await iter.next(); // next
      await iter.next(); // complete

      expect(onConnecting).toBeCalledTimes(1);
      expect(onMessage).toBeCalledTimes(2); // next + complete
      expect(onConnected).toBeCalledTimes(1);
    });
  });

  describe('distinct connections mode', () => {
    it('should emit connection events', async () => {
      const { fetch } = createTFetch();

      const onConnecting = vitest.fn();
      const onConnected = vitest.fn();

      const client = createClient({
        singleConnection: false,
        url: 'http://localhost',
        fetchFn: fetch,
        retryAttempts: 0,
        on: {
          connecting: onConnecting,
          connected: onConnected,
        },
      });

      const iter = client.iterate(
        { query: '{ getValue }' },
        { connecting: onConnecting, connected: onConnected },
      );
      await iter.next(); // next
      await iter.next(); // complete

      expect(onConnecting).toHaveBeenCalledTimes(2);
      expect(onConnecting).toHaveBeenCalledWith(false);
      expect(onConnected).toHaveBeenCalledTimes(2);
      expect(onConnected).toHaveBeenCalledWith(false);
    });

    it('should emit connection events when reconnecting', async () => {
      const { fetch, waitForRequest, dispose } = createTFetch();

      const onConnecting = vitest.fn();
      const onConnected = vitest.fn();

      const client = createClient({
        singleConnection: false,
        url: 'http://localhost',
        fetchFn: fetch,
        retryAttempts: 1,
        retry: () => Promise.resolve(),
        on: {
          connecting: onConnecting,
          connected: onConnected,
        },
      });

      client.iterate(
        {
          query: `subscription { ping(key: "${Math.random()}") }`,
        },
        { connecting: onConnecting, connected: onConnected },
      );
      await waitForRequest();

      await dispose();

      await waitForRequest();

      expect(onConnecting.mock.calls).toMatchInlineSnapshot(`
        [
          [
            false,
          ],
          [
            false,
          ],
          [
            true,
          ],
          [
            true,
          ],
        ]
      `);
      expect(onConnected.mock.calls).toMatchInlineSnapshot(`
        [
          [
            false,
          ],
          [
            false,
          ],
          [
            true,
          ],
          [
            true,
          ],
        ]
      `);
    });

    it('should emit "message" events', async () => {
      const { fetch } = createTFetch();

      const onMessage = vitest.fn();

      const client = createClient({
        singleConnection: false,
        url: 'http://localhost',
        fetchFn: fetch,
        retryAttempts: 1,
        retry: () => Promise.resolve(),
        on: {
          message: onMessage,
        },
      });

      const iter = client.iterate(
        {
          query: '{ getValue }',
        },
        { message: onMessage },
      );
      await iter.next(); // next
      await iter.next(); // complete

      expect(onMessage.mock.calls).toMatchInlineSnapshot(`
        [
          [
            {
              "data": {
                "data": {
                  "getValue": "value",
                },
              },
              "event": "next",
            },
          ],
          [
            {
              "data": {
                "data": {
                  "getValue": "value",
                },
              },
              "event": "next",
            },
          ],
          [
            {
              "data": null,
              "event": "complete",
            },
          ],
          [
            {
              "data": null,
              "event": "complete",
            },
          ],
        ]
      `);
    });
  });
});
