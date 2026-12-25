import { EventSourceParserStream } from "eventsource-parser/stream";
import {
  EventStreamContentType,
  FatalError,
  ResponseError,
  RetriableError,
} from "./errors";
import type {
  ErrorDecision,
  EventSourceMessage,
  FetchEventSourceClose,
  FetchEventSourceInit,
  ResponseDecision,
} from "./types";
import {
  FetchEventSourceCloseReason,
  FetchEventSourceDecision,
  ReceiveState,
} from "./types";
import { setupVisibility } from "./visibility";

/** Default reconnection delay (ms) when no server-sent `retry:` is present. */
const DefaultRetryInterval = 1000;

/** Largest delay representable by a signed 32-bit timer. */
const MaxTimerDelay = 2_147_483_647;

/** Header name used for SSE stream resumption across reconnections. */
const LastEventId = "last-event-id";

// ---------------------------------------------------------------------------
// Internal decision types — normalize the user-facing union into a tagged
// discriminant so the rest of the code can use simple `.type` checks.
// ---------------------------------------------------------------------------

type NormalizedRetryDecision =
  | { type: "fatal" }
  | { type: "retry"; retryAfter?: number };

type NormalizedResponseDecision =
  | { type: "accept" }
  | NormalizedRetryDecision;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Fetch-based SSE client with automatic reconnection, `last-event-id`
 * tracking, and pluggable response / error classification.
 *
 * SSE parsing is delegated to
 * [`eventsource-parser`](https://github.com/rexxars/eventsource-parser),
 * a spec-compliant, streaming SSE parser.
 *
 * @param input - The resource to fetch (URL string, `Request`, or `URL`).
 * @param init  - Fetch options extended with SSE lifecycle callbacks.
 * @returns A promise covering all attempts. Normal EOF and caller cancellation
 *          resolve; fatal decisions and errors in an abort-close callback reject.
 */
export function fetchEventSource(
  input: RequestInfo | URL,
  {
    signal: inputSignal,
    headers: inputHeaders,
    fetch: inputFetch,
    openWhenHidden,
    classifyResponse: inputClassifyResponse,
    onOpen,
    onMessage,
    onClose,
    classifyError: inputClassifyError,
    ...rest
  }: FetchEventSourceInit = {},
) {
  return new Promise<void>((resolve, reject) => {
    // -----------------------------------------------------------------------
    // Header normalization
    // -----------------------------------------------------------------------
    // Merge headers from a `Request` object (if any) and explicit `headers`
    // into a mutable record so we can append `last-event-id` on reconnect.
    const headers: Record<string, string> = {};
    copyHeaders(headers, input instanceof Request ? input.headers : undefined);
    copyHeaders(headers, inputHeaders);
    if (!headers.accept) {
      headers.accept = EventStreamContentType;
    }

    // -----------------------------------------------------------------------
    // Mutable state — lives inside the promise closure.
    //
    // These flags form a lightweight state machine that guards against race
    // conditions between concurrent abort signals, visibility changes,
    // retry timers, and the streaming read loop.
    // -----------------------------------------------------------------------

    /** AbortController for the *current* in-flight fetch request. */
    let curRequestController: AbortController | undefined;
    /**
     * Active retry interval (ms). A server-sent `retry:` field updates this,
     * and the new value persists across subsequent reconnections — matching
     * the EventSource spec, where the reconnection time is remembered rather
     * than reset per connection.
     */
    let retryInterval = DefaultRetryInterval;
    /** Handle for a pending `setTimeout`-based retry. */
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    /** Tracks what kind of messages the stream has delivered so far. */
    let receiveState: ReceiveState = ReceiveState.IDLE;
    /** True while `create()` is executing (prevents re-entrant calls). */
    let isCreating = false;
    /** True when a new `create()` call has been requested but not yet started. */
    let pendingCreate = false;
    /** Terminal flag — once true, no further side-effects are allowed. */
    let finished = false;
    /** Guards `onClose` so it fires at most once per connection attempt. */
    let closeCalled = false;
    let attempted = false;
    // A Request exposes its body as a one-shot stream. Explicit reusable
    // bodies (strings, blobs, FormData, etc.) can be sent again by fetch.
    const body = rest.body ?? (input instanceof Request ? input.body : null);
    const oneShotBody = body instanceof ReadableStream;

    // -----------------------------------------------------------------------
    // External abort signal handling
    // -----------------------------------------------------------------------
    // Collect signals from both a `Request` input and explicit `signal` option.
    const externalSignals = [
      input instanceof Request ? input.signal : undefined,
      inputSignal,
    ].filter((signal): signal is AbortSignal => signal != null);

    // -----------------------------------------------------------------------
    // Cleanup helpers
    // -----------------------------------------------------------------------

    function clearRetryTimer() {
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
    }

    function abortCurrentRequest() {
      curRequestController?.abort();
      curRequestController = undefined;
    }

    /** Returns `true` when the page is hidden and we should defer connecting. */
    function shouldWaitForVisibility() {
      return (
        !openWhenHidden && typeof document !== "undefined" && document.hidden
      );
    }

    /**
     * Transition to the terminal state. Tears down every side-effect:
     * timers, visibility listeners, abort listeners, and the active request.
     */
    function stop() {
      if (finished) return;

      finished = true;
      pendingCreate = false;
      clearRetryTimer();
      disposeVisibility();
      for (const removeListener of removeAbortListeners) {
        removeListener();
      }
      abortCurrentRequest();
    }

    // -----------------------------------------------------------------------
    // Promise settlement — each path calls `stop()` first, ensuring
    // exactly-once resolution/rejection.
    // -----------------------------------------------------------------------

    /** Resolve the outer promise (used for silent EOF after `onClose`). */
    function resolveOnce() {
      stop();
      resolve();
    }

    /**
     * Resolve via the `onClose` callback (used for external abort).
     *
     * If `onClose` itself throws, the promise rejects with that error —
     * abort-path errors bypass `classifyError` intentionally.
     */
    async function resolveClosed(close: FetchEventSourceClose) {
      if (finished) return;
      stop();

      // An EOF close may have already invoked `onClose` for this attempt and,
      // if that callback threw, scheduled a retry. An external abort during
      // that retry window must still terminate: `stop()` above cleared the
      // pending timer, so just resolve — without invoking `onClose` a second
      // time, since it already fired for this connection.
      if (closeCalled) {
        resolve();
        return;
      }

      closeCalled = true;
      try {
        await onClose?.(close);
        resolve();
      } catch (error) {
        reject(error);
      }
    }

    /** Reject the outer promise with a fatal error. */
    function rejectOnce(error: unknown) {
      // An abort may have already settled the promise (via `resolveClosed`)
      // while an async classifier was in flight. Don't let a stale error
      // race past it.
      if (finished) return;
      stop();
      reject(error);
    }

    /**
     * Reject without aborting the current fetch controller. Used by the
     * fatal-response path so the caller can still read `ResponseError.response`
     * (e.g. `await error.response.text()`); aborting the controller before
     * rejecting would error the body in native `fetch`.
     */
    function rejectKeepingResponse(error: unknown) {
      // Same race guard as `rejectOnce` — an abort during `await
      // classifyResponse` must win over a fatal verdict that arrives late.
      if (finished) return;
      // Drop our reference so `stop()` -> `abortCurrentRequest()` is a no-op.
      curRequestController = undefined;
      stop();
      reject(error);
    }

    // -----------------------------------------------------------------------
    // Retry scheduling
    // -----------------------------------------------------------------------

    /** Schedule a reconnection attempt after `interval` ms. */
    function scheduleRetry(interval = retryInterval) {
      if (finished) return;
      clearRetryTimer();
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        requestCreate();
      }, Math.min(interval, MaxTimerDelay));
    }

    /**
     * Request a new connection. The actual `create()` call is deferred to
     * `maybeCreate()` so visibility and re-entrancy guards are respected.
     */
    function requestCreate() {
      if (finished) return;

      pendingCreate = true;
      maybeCreate();
    }

    /**
     * Start a connection if all preconditions are met:
     * 1. Not already terminated (`finished`).
     * 2. No in-flight `create()` call (`isCreating`).
     * 3. A connection was actually requested (`pendingCreate`).
     * 4. The page is visible (or `openWhenHidden` is set).
     */
    function maybeCreate() {
      if (
        finished ||
        isCreating ||
        !pendingCreate ||
        shouldWaitForVisibility()
      ) {
        return;
      }

      pendingCreate = false;
      void create();
    }

    // -----------------------------------------------------------------------
    // Visibility handling — pause when hidden, resume when visible.
    // -----------------------------------------------------------------------

    const disposeVisibility = openWhenHidden
      ? () => {}
      : setupVisibility(
          () => {
            // Page hidden: cancel in-flight request and pending retry.
            clearRetryTimer();
            abortCurrentRequest();
          },
          () => {
            // Page visible: re-establish the connection.
            clearRetryTimer();
            requestCreate();
          },
        );

    // -----------------------------------------------------------------------
    // External abort signal wiring
    // -----------------------------------------------------------------------

    const removeAbortListeners = externalSignals.map((signal) => {
      const abort = () => {
        void resolveClosed({
          reason: FetchEventSourceCloseReason.Aborted,
          receiveState,
        });
      };
      signal.addEventListener("abort", abort, { once: true });
      return () => signal.removeEventListener("abort", abort);
    });

    // If the signal is already aborted at call time, close immediately.
    if (externalSignals.some((signal) => signal.aborted)) {
      void resolveClosed({
        reason: FetchEventSourceCloseReason.Aborted,
        receiveState,
      });
      return;
    }

    // -----------------------------------------------------------------------
    // Resolve defaults
    // -----------------------------------------------------------------------

    const fetch = inputFetch ?? globalThis.fetch;
    const classifyResponse = inputClassifyResponse ?? defaultClassifyResponse;
    const classifyError = inputClassifyError ?? defaultClassifyError;

    // -----------------------------------------------------------------------
    // Response / error handling
    // -----------------------------------------------------------------------

    /** Safely discard a response body, ignoring cancellation errors. */
    async function disposeResponse(response: Response) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore body cancellation failures. The caller's retry/fatal
        // decision should still be honored.
      }
    }

    /**
     * Act on a response classification:
     * - `accept`: return `true` to continue into the read loop.
     * - `fatal`: reject the promise with a `ResponseError`.
     * - `retry`: schedule a reconnection attempt.
     */
    async function applyResponseDecision(
      response: Response,
      decision: NormalizedResponseDecision,
      signal: AbortSignal,
    ) {
      if (decision.type === "accept") return true;

      if (decision.type === "fatal") {
        // Reject with the response intact so the caller can inspect its
        // status, headers, and body (e.g. read an error payload). Ownership
        // of the body transfers to the caller — we must not cancel it here,
        // and we must not abort the fetch controller (native `fetch` errors
        // the body on signal abort).
        rejectKeepingResponse(new ResponseError(response));
        return false;
      }

      // Retry: the caller never sees this response, so release its body to
      // avoid leaking a connection on every reconnection attempt.
      await disposeResponse(response);
      if (!signal.aborted) scheduleRetry(decision.retryAfter);
      return false;
    }

    /**
     * Route a runtime error through `classifyError` and either schedule
     * a retry or reject the promise.
     */
    async function handleError(error: unknown, signal: AbortSignal) {
      const decision = normalizeRetryDecision(
        await classifyError(error, receiveState),
      );

      // `classifyError` may be async; an abort during its await must win
      // over a stale fatal/retry verdict. (Both `rejectOnce` and
      // `scheduleRetry` also guard on `finished`, but checking here keeps
      // the intent explicit.)
      if (finished || signal.aborted) return;

      if (decision.type === "fatal") {
        rejectOnce(error);
        return;
      }

      scheduleRetry(decision.retryAfter);
    }

    // -----------------------------------------------------------------------
    // Core connection lifecycle
    // -----------------------------------------------------------------------

    /**
     * Perform a single fetch → classify → stream → close cycle.
     *
     * On a successful stream, the flow is:
     *   fetch → classifyResponse → onOpen → [onMessage...] → onClose(eof)
     *
     * Errors at any stage are caught and routed through `classifyError`,
     * which decides whether to retry or reject.
     *
     * The `finally` block clears the `isCreating` flag and calls
     * `maybeCreate()` to flush any pending reconnection request (e.g.
     * one queued by a visibility change during the read loop).
     */
    async function create() {
      if (finished) return;

      if (attempted && oneShotBody) {
        rejectOnce(new FatalError(
          "Cannot retry a one-shot request body. Use a URL with a reusable init.body (such as a string or Blob).",
        ));
        return;
      }
      attempted = true;

      const controller = new AbortController();
      let response: Response | undefined;
      let reader: ReadableStreamDefaultReader<EventSourceMessage> | undefined;
      // A custom fetch may ignore the signal. Cancel whichever stream we own.
      const cancelStream = () => {
        const cancellation = reader ? reader.cancel() : response?.body?.cancel();
        void cancellation?.catch(() => {});
      };
      let keepResponse = false;
      isCreating = true;
      curRequestController = controller;
      receiveState = ReceiveState.IDLE;
      // Reset per attempt. `resolveClosed` reads this to know whether the
      // current attempt already fired `onClose` (e.g. via EOF) so an abort
      // arriving during a subsequent retry-window doesn't duplicate it.
      closeCalled = false;

      try {
        response = await fetch(input, {
          ...(rest.body instanceof ReadableStream ? { duplex: "half" } : {}),
          ...rest,
          headers,
          signal: controller.signal,
        });

        if (finished || controller.signal.aborted) {
          await disposeResponse(response);
          return;
        }
        controller.signal.addEventListener("abort", cancelStream, { once: true });

        // --- Phase 1: classify the HTTP response ---
        const responseDecision = normalizeResponseDecision(
          await classifyResponse(response),
        );

        // `classifyResponse` may be async; an abort (external or visibility)
        // can land while it awaits. Re-check before acting on the decision:
        // the retry/fatal branches have downstream guards in `scheduleRetry`
        // and `rejectKeepingResponse`, but the accept branch falls straight
        // into `await onOpen`, which has no guard of its own. Without this
        // check, an abort during `await classifyResponse` would still fire
        // the user's `onOpen` callback on a stream the caller cancelled.
        if (finished || controller.signal.aborted) {
          await disposeResponse(response);
          return;
        }

        keepResponse = responseDecision.type === "fatal";
        if (!(await applyResponseDecision(response, responseDecision, controller.signal))) {
          return;
        }

        if (finished || controller.signal.aborted) {
          await disposeResponse(response);
          return;
        }

        // --- Phase 2: notify the caller and begin streaming ---
        await onOpen?.(response);

        // `onOpen` is also awaited — an abort during it must not let the
        // read loop start. Re-check once more before opening the pipeline.
        if (finished || controller.signal.aborted) {
          await disposeResponse(response);
          return;
        }

        if (!response.body) {
          throw new FatalError("Response body is null");
        }

        // Pipe raw bytes through TextDecoder → SSE parser.
        // The parser emits `EventSourceMessage` objects and extracts
        // the server-sent `retry:` interval via the onRetry callback.
        const eventStream = response.body
          .pipeThrough(new TextDecoderStream())
          .pipeThrough(
            new EventSourceParserStream({
              onRetry(ms) {
                retryInterval = ms;
              },
            }),
          );

        // --- Phase 3: consume SSE messages ---
        reader = eventStream.getReader();
        try {
          for (;;) {
            if (finished || controller.signal.aborted) break;
            const { done, value: event } = await reader.read();
            if (done || finished || controller.signal.aborted) break;

            // Track `last-event-id` for automatic resumption:
            //  - Non-empty id  → store it (RECEIVED).
            //  - Empty id      → clear it (RECEIVED_NO_ID), per SSE spec.
            //  - No id field   → leave existing id, but mark RECEIVED_NO_ID
            //                    if this is the first message.
            if (event.id !== undefined) {
              if (event.id) {
                headers[LastEventId] = encodeEventIdHeader(event.id);
                receiveState = ReceiveState.RECEIVED;
              } else {
                delete headers[LastEventId];
                receiveState = ReceiveState.RECEIVED_NO_ID;
              }
            } else if (receiveState === ReceiveState.IDLE) {
              receiveState = ReceiveState.RECEIVED_NO_ID;
            }

            await onMessage?.(event);
          }
        } finally {
          // Release buffered events and propagate cancellation upstream on
          // every exit, including a caller abort during an async onMessage.
          await reader.cancel().catch(() => {});
          reader.releaseLock();
          reader = undefined;
        }

        // --- Phase 4: stream ended (EOF) ---
        // Guard against duplicate close if abort raced with EOF.
        if (finished || controller.signal.aborted || closeCalled) {
          return;
        }
        closeCalled = true;

        // Not using `resolveClosed` here: thrown/rejected values from an
        // EOF close must route through `classifyError` (retriable), whereas
        // `resolveClosed` rejects the promise directly (abort semantics).
        await onClose?.({
          reason: FetchEventSourceCloseReason.Eof,
          receiveState,
        });
        resolveOnce();
      } catch (error) {
        // Includes errors from response classification and pipeline setup,
        // before a reader exists to take ownership of cancellation.
        if (response && !keepResponse) await disposeResponse(response);
        if (!finished && !controller.signal.aborted) {
          try {
            await handleError(error, controller.signal);
          } catch (innerError) {
            if (!controller.signal.aborted) rejectOnce(innerError);
          }
        }
      } finally {
        controller.signal.removeEventListener("abort", cancelStream);
        // Only fatal HTTP responses transfer their body to the caller.
        if (!keepResponse) controller.abort();
        // Clear the controller reference if it still points to this attempt.
        if (curRequestController === controller) {
          curRequestController = undefined;
        }
        // Release the re-entrancy guard and flush any pending reconnection.
        isCreating = false;
        maybeCreate();
      }
    }

    // Kick off the first connection attempt.
    requestCreate();
  });
}

// ---------------------------------------------------------------------------
// Default classifiers
// ---------------------------------------------------------------------------

/**
 * Default response policy: accept only `2xx` responses with the
 * `text/event-stream` media type (case-insensitive, parameters allowed).
 * Everything else is treated as fatal.
 */
function defaultClassifyResponse(response: Response): ResponseDecision {
  // Compare the media type by its `;`-delimited boundary (case-insensitively)
  // rather than a raw prefix: accept `text/event-stream; charset=utf-8` but
  // reject look-alikes such as `text/event-streamevil`.
  const mediaType = response.headers
    .get("content-type")
    ?.split(";", 1)[0]
    .trim()
    .toLowerCase();
  return response.ok && mediaType === EventStreamContentType
    ? FetchEventSourceDecision.Accept
    : FetchEventSourceDecision.Fatal;
}

/**
 * Default error policy:
 * - `RetriableError`: retry, honouring its `retryAfter` if set.
 * - `FatalError` / `ResponseError`: fatal (stop retrying).
 * - Everything else: retry with the current interval.
 */
function defaultClassifyError(error: unknown): ErrorDecision {
  if (error instanceof RetriableError) {
    return error.retryAfter === undefined
      ? FetchEventSourceDecision.Retry
      : { retryAfter: error.retryAfter };
  }

  if (error instanceof FatalError || error instanceof ResponseError) {
    return FetchEventSourceDecision.Fatal;
  }

  return FetchEventSourceDecision.Retry;
}

// ---------------------------------------------------------------------------
// Decision normalizers — convert the user-facing union types into tagged
// discriminants so core logic can use simple `.type` checks.
// ---------------------------------------------------------------------------

function normalizeResponseDecision(
  decision: ResponseDecision,
): NormalizedResponseDecision {
  if (decision === FetchEventSourceDecision.Accept) {
    return { type: "accept" };
  }

  return normalizeRetryDecision(decision);
}

function normalizeRetryDecision(
  decision: ErrorDecision,
): NormalizedRetryDecision {
  if (decision === FetchEventSourceDecision.Fatal) {
    return { type: "fatal" };
  }

  if (decision === FetchEventSourceDecision.Retry) {
    return { type: "retry" };
  }

  const retryAfter = decision.retryAfter;
  if (!Number.isFinite(retryAfter) || retryAfter < 0) {
    throw new TypeError(
      `retryAfter must be a finite non-negative number, received: ${retryAfter}`,
    );
  }

  return { type: "retry", retryAfter };
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

/** Fetch header values are byte strings. Last-Event-ID carries UTF-8 bytes. */
function encodeEventIdHeader(id: string): string {
  if (!/[^\x00-\x7f]/.test(id)) return id;
  let value = "";
  for (const byte of new TextEncoder().encode(id)) {
    value += String.fromCharCode(byte);
  }
  return value;
}

/**
 * Copy headers from a `HeadersInit` source into a mutable
 * `Record<string, string>`, normalizing keys to lowercase.
 */
function copyHeaders(
  target: Record<string, string>,
  source?: HeadersInit,
) {
  if (!source) return;

  new Headers(source).forEach((value, key) => {
    target[key.toLowerCase()] = value;
  });
}
