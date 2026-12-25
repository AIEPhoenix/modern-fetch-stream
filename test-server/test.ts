/**
 * End-to-end tests for modern-fetch-stream against a real Hono SSE server.
 *
 * Usage:
 *   1. npm --prefix test-server test
 *   2. Optional: BASE_URL=http://localhost:3939 npm --prefix test-server test
 */

import { randomUUID } from 'node:crypto'
import {
  EventStreamContentType,
  type FetchEventSourceClose,
  FetchEventSourceCloseReason,
  FetchEventSourceDecision,
  ResponseError,
  RetriableError,
  ReceiveState,
  fetchEventSource,
} from '../src/index'
import { resetTestState, startTestServer, stopTestServer } from './server'

const externalBase = process.env.BASE_URL
let passed = 0
let failed = 0

async function test(name: string, fn: () => Promise<void>) {
  resetTestState()

  try {
    await fn()
    console.log(`  ✓ ${name}`)
    passed++
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.log(`  ✗ ${name}`)
    console.log(`    ${message}`)
    failed++
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`)
  }
}

async function readJsonEvent<T>(
  input: RequestInfo | URL,
  init?: Parameters<typeof fetchEventSource>[1],
) {
  let payload: T | undefined

  await fetchEventSource(input, {
    ...init,
    async onMessage(event) {
      payload = JSON.parse(event.data) as T
      await init?.onMessage?.(event)
    },
  })

  assert(payload !== undefined, 'expected at least one SSE message')
  return payload
}

async function main() {
  const startedServer = externalBase ? undefined : await startTestServer()
  const baseUrl = externalBase ?? startedServer?.baseUrl
  assert(baseUrl, 'missing base url for e2e tests')

  try {
    console.log('\nmodern-fetch-stream e2e tests\n')

    await test('receives basic messages', async () => {
      const messages: string[] = []
      await fetchEventSource(`${baseUrl}/basic`, {
        onMessage(event) {
          messages.push(event.data)
        },
      })

      assert(messages.length === 5, `expected 5 messages, got ${messages.length}`)
      assert(messages[0] === 'message 0', `first message was "${messages[0]}"`)
      assert(messages[4] === 'message 4', `last message was "${messages[4]}"`)
    })

    await test('receives typed events', async () => {
      const events: Array<{ type?: string; data: string }> = []

      await fetchEventSource(`${baseUrl}/typed-events`, {
        onMessage(event) {
          events.push({ type: event.event, data: event.data })
        },
      })

      assert(events.length === 5, `expected 5 events, got ${events.length}`)
      assert(events[0].type === 'start', `first event type was "${events[0].type}"`)
      assert(events[1].type === 'delta', `second event type was "${events[1].type}"`)
      assert(events[4].type === 'done', `last event type was "${events[4].type}"`)
    })

    await test('receives ids from a real SSE stream', async () => {
      const ids: string[] = []

      await fetchEventSource(`${baseUrl}/with-id?start=10&count=4`, {
        onMessage(event) {
          if (event.id) ids.push(event.id)
        },
      })

      assert(ids.join(',') === '10,11,12,13', `unexpected ids: ${ids.join(',')}`)
    })

    await test('handles multi-line data', async () => {
      const messages: string[] = []

      await fetchEventSource(`${baseUrl}/multiline`, {
        onMessage(event) {
          messages.push(event.data)
        },
      })

      assert(messages.length === 2, `expected 2 messages, got ${messages.length}`)
      assert(messages[0] === 'line one\nline two\nline three', 'multiline payload mismatch')
      const parsed = JSON.parse(messages[1]) as { key: string; nested: { a: number } }
      assert(parsed.key === 'value', 'json payload mismatch')
      assert(parsed.nested.a === 1, 'nested json payload mismatch')
    })

    await test('handles a large stream', async () => {
      const messages: string[] = []

      await fetchEventSource(`${baseUrl}/large`, {
        onMessage(event) {
          messages.push(event.data)
        },
      })

      assert(messages.length === 100, `expected 100 messages, got ${messages.length}`)
      assert(messages[0] === 'item 0', 'first large payload item mismatch')
      assert(messages[99] === 'item 99', 'last large payload item mismatch')
    })

    await test('aborts cleanly via AbortController', async () => {
      const controller = new AbortController()
      const messages: string[] = []
      let closeReason: string | undefined

      setTimeout(() => controller.abort(), 280)

      await fetchEventSource(`${baseUrl}/slow`, {
        signal: controller.signal,
        onClose(close) {
          closeReason = close.reason
        },
        onMessage(event) {
          messages.push(event.data)
        },
      })

      assert(closeReason === FetchEventSourceCloseReason.Aborted, `unexpected close reason: ${closeReason}`)
      assert(messages.length > 0, 'expected to receive some messages before abort')
      assert(messages.length < 5, `expected fewer than 5 messages, got ${messages.length}`)
    })

    await test('preserves Request headers on a real HTTP request', async () => {
      const request = new Request(`${baseUrl}/inspect-request`, {
        headers: { Authorization: 'Bearer real-request-token' },
      })

      const payload = await readJsonEvent<{
        authorization: string | null
        accept: string | null
      }>(request)

      assert(payload.authorization === 'Bearer real-request-token', 'authorization header was lost')
      assert(payload.accept?.startsWith(EventStreamContentType), 'accept header mismatch')
    })

    await test('sends POST JSON bodies to the server', async () => {
      const messages: string[] = []

      await fetchEventSource(`${baseUrl}/echo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hello: 'world' }),
        onMessage(event) {
          messages.push(event.data)
        },
      })

      assert(messages.length === 1, `expected 1 message, got ${messages.length}`)
      const parsed = JSON.parse(messages[0]) as { hello: string }
      assert(parsed.hello === 'world', 'body echo mismatch')
    })

    await test('calls onOpen after the response is accepted', async () => {
      let openCalled = false

      await fetchEventSource(`${baseUrl}/basic`, {
        onOpen(response) {
          openCalled = true
          assert(response.ok, 'unexpected response')
        },
      })

      assert(openCalled, 'onOpen was not called')
    })

    await test('rejects wrong content-type with ResponseError', async () => {
      await assertRejects(
        fetchEventSource(`${baseUrl}/wrong-content-type`),
        (error) => {
          assert(error instanceof ResponseError, 'expected ResponseError')
        },
      )
    })

    await test('classifyResponse can mark 401 as fatal', async () => {
      await assertRejects(
        fetchEventSource(`${baseUrl}/error-401`, {
          classifyResponse(response) {
            return response.ok
              ? FetchEventSourceDecision.Accept
              : FetchEventSourceDecision.Fatal
          },
        }),
        (error) => {
          assert(error instanceof ResponseError, 'expected ResponseError for 401')
          assert(error.response.status === 401, `unexpected status: ${error.response.status}`)
        },
      )
    })

    await test('calls onClose with ReceiveState on normal end', async () => {
      let finalState: ReceiveState | undefined
      let closeReason: string | undefined

      await fetchEventSource(`${baseUrl}/with-id`, {
        onClose(close) {
          finalState = close.receiveState
          closeReason = close.reason
        },
      })

      assert(closeReason === FetchEventSourceCloseReason.Eof, `unexpected close reason: ${closeReason}`)
      assert(finalState === ReceiveState.RECEIVED, `unexpected receive state: ${finalState}`)
    })

    await test('retries and resumes after a broken stream using last-event-id', async () => {
      const session = randomUUID()
      const messages: string[] = []
      let attempts = 0
      let firstClose: FetchEventSourceClose | undefined

      await fetchEventSource(`${baseUrl}/break-after-3?session=${session}&total=5`, {
        onOpen() {
          attempts++
        },
        onMessage(event) {
          messages.push(event.data)
        },
        onClose(close) {
          if (attempts < 2) {
            firstClose = close
            throw new RetriableError('retry to resume stream', 50)
          }
        },
      })

      assert(attempts === 2, `expected 2 attempts, got ${attempts}`)
      assert(firstClose?.reason === FetchEventSourceCloseReason.Eof, `unexpected close reason during reconnect: ${firstClose?.reason}`)
      assert(firstClose.receiveState === ReceiveState.RECEIVED, `unexpected receive state during reconnect: ${firstClose.receiveState}`)
      assert(messages.join(',') === 'item 0,item 1,item 2,item 3,item 4', 'resume sequence mismatch')
    })

    await test('respects server-sent retry hints across reconnects', async () => {
      const session = randomUUID()
      const openTimes: number[] = []
      const messages: string[] = []
      let firstClose: FetchEventSourceClose | undefined

      await fetchEventSource(`${baseUrl}/retry-then-break?session=${session}&retry=250&total=3`, {
        onOpen() {
          openTimes.push(Date.now())
        },
        onMessage(event) {
          messages.push(event.data)
        },
        onClose(close) {
          if (openTimes.length < 2) {
            firstClose = close
            throw new RetriableError('retry using server hint')
          }
        },
      })

      assert(openTimes.length === 2, `expected 2 opens, got ${openTimes.length}`)
      assert(firstClose?.reason === FetchEventSourceCloseReason.Eof, `unexpected close reason during hinted reconnect: ${firstClose?.reason}`)
      assert(firstClose.receiveState === ReceiveState.RECEIVED, `unexpected receive state during hinted reconnect: ${firstClose.receiveState}`)
      assert(openTimes[1] - openTimes[0] >= 200, `retry hint was not respected: ${openTimes[1] - openTimes[0]}ms`)
      assert(messages.join(',') === 'before retry hint break,after retry 1,after retry 2', 'retry sequence mismatch')
    })
  } finally {
    if (startedServer) {
      await stopTestServer(startedServer.server)
    }
  }

  console.log(`\n  ${passed} passed, ${failed} failed\n`)
  process.exit(failed > 0 ? 1 : 0)
}

await main()

async function assertRejects(
  promise: Promise<unknown>,
  check: (error: unknown) => void,
) {
  let rejected = false

  try {
    await promise
  } catch (error) {
    rejected = true
    check(error)
  }

  assert(rejected, 'expected promise to reject')
}
