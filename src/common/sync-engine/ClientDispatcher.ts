import { AuthenticationError, Error as AnsweredError } from '@anupheaus/common';
import type { Logger, Record as MXDBRecord } from '@anupheaus/common';
import { hashRecord } from '../auditor/hash';
import {
  type ClientDispatcherEnqueueItem,
  type ClientDispatcherRequest,
  type MXDBRecordStates,
  type MXDBRecordStatesRequest,
  type MXDBSyncEngineResponse,
  type MXDBSyncStall,
  type MXDBUpdateRequest,
} from './models';
import { SYNC_ATTEMPTS_BEFORE_STALLED, syncRetryDelayMs } from './syncRetryPolicy';
import type { ClientReceiver } from './ClientReceiver';
import type { MXDBSyncAmendment, MXDBSyncRejection } from '../models';
import { isActiveRecordState, getStateId } from './utils';
import {
  MAX_DISPATCH_BYTES, MAX_RECORD_DISPATCH_BYTES, batchDispatchRecords, estimateDispatchBytes, type DispatchBatch, type DispatchRecord, type MXDBSyncTooLarge,
} from './dispatchBatches';

interface ClientDispatcherProps {
  clientReceiver: ClientReceiver;
  onPayloadRequest<T extends MXDBRecord>(request: MXDBRecordStatesRequest): MXDBRecordStates<T>;
  onDispatching(isDispatching: boolean): void;
  onDispatch(payload: ClientDispatcherRequest): Promise<MXDBSyncEngineResponse>;
  onUpdate(updates: MXDBUpdateRequest): void;
  timerInterval?: number;
  onStart(): MXDBRecordStates;
  /** Called when the server rejects a dispatch with an {@link AuthenticationError}.
   *  Typically triggers a sign-out so the user is prompted to re-authenticate. */
  onUnauthorized?(): void;
  /** Called with the dispatched records the server refused (a collection before-write hook threw). They
   *  are settled like acknowledged records — the server has already pushed their reverted state. */
  onRejected?(rejections: MXDBSyncRejection[]): void;
  /** Called with the dispatched records the server saved but partly amended, with the hook's note for the user.
   *  One call per server response, so a burst of edits is one report. The amended records are pushed as usual. */
  onAmended?(amendments: MXDBSyncAmendment[]): void;
  /** Called once when a change has failed {@link SYNC_ATTEMPTS_BEFORE_STALLED} times in a row. It keeps
   *  retrying with backoff (see `syncRetryPolicy.ts`); this only lets the app tell the user. */
  onStalled?(stall: MXDBSyncStall): void;
  /** The most one sync emit may carry (default {@link MAX_DISPATCH_BYTES}); a backlog is sent in several (sc-623). */
  maxDispatchBytes?: number;
  /** The most one record may be (default {@link MAX_RECORD_DISPATCH_BYTES}); a bigger one is refused locally. */
  maxRecordDispatchBytes?: number;
  /**
   * Called once per session for each change too large to ever reach the server ({@link MXDBSyncTooLarge}). It is not
   * sent and not retried; it never blocks the other changes.
   */
  onTooLarge?(refusal: MXDBSyncTooLarge): void;
}

/** What the logging reads off a caught value, which may or may not be an `Error`. */
interface ErrorLike {
  message?: string;
  stack?: string;
  name?: string;
}

/** An emit that failed, with its records' states. */
interface FailedEmit {
  error: unknown;
  states: MXDBRecordStates;
}

/** What sending a dispatch's emits came to. */
interface BatchedDispatchResult {
  /** stop() ran while it was in flight: nothing more may be touched. */
  isStopped: boolean;
  /** How many emits the server answered (each was settled). */
  answered: number;
  /**
   * The emits that failed. A failure the server answered leaves the others alone — a deterministically failing emit never
   * starves the ones after it. An authentication failure, a timeout or a lost connection stops the rest (not sent, and
   * not counted as failures: they wait for the next tick).
   */
  failures: FailedEmit[];
}

/** Why a record the server answered for, but did not acknowledge, is being retried. */
const SERVER_DID_NOT_ACCEPT = 'the server did not accept the change';

/** Backoff bookkeeping for a queued record that has failed at least once. */
interface RecordRetryState {
  attempts: number;
  /** Earliest time (ms since epoch) the record may be dispatched again. */
  nextAttemptAt: number;
  hasBeenReported: boolean;
}

/** The "collectionName:recordId" key the dispatcher tracks queued records by. */
function queueKeyOf(collectionName: string, recordId: string): string {
  return `${collectionName}:${recordId}`;
}

export class ClientDispatcher {
  readonly #logger: Logger;
  readonly #props: ClientDispatcherProps;
  #started = false;
  #inFlight = false;
  #timer: ReturnType<typeof setTimeout> | undefined = undefined;
  #timerResolve: (() => void) | undefined = undefined;
  #queue: ClientDispatcherEnqueueItem[] = [];
  // Shadow Set<"collectionName:recordId"> for O(1) existence checks on #queue.
  #queueSet = new Set<string>();
  #pendingReEnqueue = new Set<string>(); // "collectionName:recordId" keys
  #retries = new Map<string, RecordRetryState>(); // "collectionName:recordId" keys
  /** When the pending #timer fires (ms since epoch), so an enqueue can bring a long backoff wait forward. */
  #timerDueAt: number | undefined = undefined;
  /** Changes reported as too large this session ("collectionName:recordId"), so each is reported once. */
  #reportedTooLarge = new Set<string>();
  #epoch = 0;

  constructor(logger: Logger, props: ClientDispatcherProps) {
    this.#logger = logger;
    this.#props = props;
    this.#logger.debug('[CD] ClientDispatcher created');
  }

  /** True while the dispatcher is running. Goes false when stop() runs — including the
   *  self-stop on an unauthorized dispatch — so callers can detect a dispatcher that stopped
   *  itself and needs restarting on the next connect. */
  get isStarted(): boolean {
    return this.#started;
  }

  enqueue(item: ClientDispatcherEnqueueItem): void {
    if (!this.#started) return;
    const key = `${item.collectionName}:${item.recordId}`;
    // If already in queue, mark for re-enqueue after the current dispatch so that
    // updates arriving while a record is in-flight are not lost when
    // #processSuccessResponse removes the in-flight entry.
    if (this.#queueSet.has(key)) {
      // Only track for re-enqueue when in-flight. When not in-flight the existing
      // queue entry has not yet been snapshotted, so it will naturally pick up the
      // latest state when onPayloadRequest is called at dispatch time.
      if (this.#inFlight) {
        this.#pendingReEnqueue.add(key);
      }
      return;
    }
    this.#queue.push(item);
    this.#queueSet.add(key);
    if (this.#inFlight) return;
    if (!this.#timer) {
      this.#startTimer(this.#nextTickDelay());
      return;
    }
    // The pending tick may be a long backoff wait for another record — don't make this one wait for it.
    const interval = this.#props.timerInterval ?? 250;
    if (this.#isDue(key, Date.now()) && (this.#timerDueAt ?? 0) > Date.now() + interval) {
      clearTimeout(this.#timer);
      this.#startTimer(interval);
    }
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#logger.info('[CD] starting');
    void this.#doStart().catch(err => {
      this.#logger.error('[CD] #doStart unhandled error', {
        error: (err as ErrorLike | undefined)?.message ?? String(err),
        stack: (err as ErrorLike | undefined)?.stack,
      });
    });
  }

  stop(): void {
    this.#epoch++;
    if (this.#timer != null) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    this.#timerResolve?.();
    this.#timerResolve = undefined;
    this.#timerDueAt = undefined;
    this.#queue = [];
    this.#queueSet.clear();
    this.#pendingReEnqueue.clear();
    // A fresh session re-sweeps everything, so it starts from fast retries again.
    this.#retries.clear();
    this.#reportedTooLarge.clear();
    // Reset in-flight / dispatching state here since the stale coroutine's
    // finally block will skip the reset (epoch mismatch guard).
    if (this.#inFlight) {
      this.#inFlight = false;
      this.#props.onDispatching(false);
      this.#props.clientReceiver.resume();
    }
    this.#started = false;
    this.#logger.info('[CD] stopped');
  }

  async #doStart(): Promise<void> {
    const startEpoch = this.#epoch;
    const interval = this.#props.timerInterval ?? 250;
    let sweepFailures = 0;

    // eslint-disable-next-line no-constant-condition
    while (true) {
      if (this.#epoch !== startEpoch) return;

      const states = this.#props.onStart();

      if (this.#epoch !== startEpoch) return;

      // Seed the queue from the states being dispatched. Without this step, an
      // enqueue() that fires while the initial dispatch is in flight would see
      // an empty queue (exists=false), push a fresh entry, and then be silently
      // removed by #processSuccessResponse's success-id filter — losing the edit.
      // #timerTick already does this implicitly via its filter at line 180; the
      // initial onStart path needs the equivalent so that concurrent enqueues
      // route through the #pendingReEnqueue mechanism.
      for (const col of states) {
        for (const s of col.records) {
          const recordId = getStateId(s);
          const key = `${col.collectionName}:${recordId}`;
          if (!this.#queueSet.has(key)) {
            this.#queue.push({ collectionName: col.collectionName, recordId });
            this.#queueSet.add(key);
          }
        }
      }

      // Mark in-flight before awaiting #buildRequest (see #timerTick for rationale).
      const dispatchEpoch = this.#epoch;
      this.#inFlight = true;

      const batches = await this.#buildBatches(states);
      this.#props.onDispatching(true);
      this.#props.clientReceiver.pause();

      try {
        // A large backlog goes in several emits; each one the server answers is settled as it comes back
        const { isStopped, answered, failures } = await this.#dispatchInBatches(batches, dispatchEpoch);

        if (isStopped) {
          // stop() was called mid-flight — discard response
          return;
        }
        const unauthorized = failures.find(({ error }) => error instanceof AuthenticationError);
        // Nothing got through (or the session is gone): the sweep itself failed — retried as a whole, below
        if (unauthorized != null) throw unauthorized.error;
        if (answered === 0 && failures.length > 0) throw failures[0]!.error;
        // Some got through: each failed emit's records back off on their own, and the timer retries them
        for (const { error, states: failedStates } of failures) {
          this.#logger.warn('[CD] onStart emit failed; its records will retry', { error: describeError(error) });
          this.#recordFailures(failedStates, describeError(error));
        }

        // Start timer if queue has items
        if (this.#queue.length > 0 && this.#epoch === startEpoch) {
          this.#startTimer(this.#nextTickDelay());
        }
        return; // Success — exit loop

      } catch (err) {
        if (this.#epoch !== startEpoch) return;
        // AuthenticationError means the socket has no valid session. Retrying every 250ms
        // hammers the server indefinitely with no hope of success. Stop the dispatcher
        // and trigger sign-out so the user can re-authenticate.
        if (err instanceof AuthenticationError) {
          this.#logger.warn('[CD] onStart dispatch failed: Unauthorized — signing out', { error: err });
          this.stop();
          this.#props.onUnauthorized?.();
          return;
        }
        sweepFailures += 1;
        this.#logger.warn('[CD] onStart dispatch failed, retrying', { error: err, attempts: sweepFailures });
        if (sweepFailures === SYNC_ATTEMPTS_BEFORE_STALLED) this.#reportStall({ attempts: sweepFailures, reason: describeError(err) });
        // Fall through to retry delay
      } finally {
        // Only mutate shared state if this coroutine still owns the current epoch.
        // A stop() → start() cycle may have launched a new #doStart whose
        // pause/inFlight state we must not clobber.
        if (this.#epoch === dispatchEpoch) {
          this.#inFlight = false;
          this.#props.onDispatching(false);
          this.#props.clientReceiver.resume();
        }
      }

      // Retry delay — reuses #timer
      await new Promise<void>(resolve => {
        this.#timerResolve = resolve;
        this.#timer = setTimeout(() => {
          this.#timer = undefined;
          this.#timerResolve = undefined;
          resolve();
        }, syncRetryDelayMs({ attempts: sweepFailures, intervalMs: interval }));
      });

      if (this.#epoch !== startEpoch) return;
    }
  }

  #startTimer(delayMs: number = this.#props.timerInterval ?? 250): void {
    this.#timerDueAt = Date.now() + delayMs;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#timerDueAt = undefined;
      // #timerTick is async but called from setTimeout. Attach a .catch() so
      // that any rejection that escapes #timerTick's internal try/catch (e.g.
      // socket.io _clearAcks firing a rejection after the transport closes)
      // is captured instead of surfacing as an unhandled promise rejection.
      void this.#timerTick().catch(err => {
        this.#logger.warn('[CD] #timerTick unhandled error', {
          error: (err as ErrorLike | undefined)?.message ?? String(err),
        });
      });
    }, delayMs);
  }

  /** How long until the earliest queued record may be dispatched (never sooner than the normal interval). */
  #nextTickDelay(): number {
    const interval = this.#props.timerInterval ?? 250;
    let earliest = Number.POSITIVE_INFINITY;
    for (const item of this.#queue) {
      earliest = Math.min(earliest, this.#retries.get(queueKeyOf(item.collectionName, item.recordId))?.nextAttemptAt ?? 0);
    }
    return Math.max(interval, earliest - Date.now());
  }

  #isDue(key: string, now: number): boolean {
    return (this.#retries.get(key)?.nextAttemptAt ?? 0) <= now;
  }

  /** Records another failed attempt for each dispatched record, backing it off and reporting it once stalled. */
  #recordFailures(states: MXDBRecordStates, reason: string): void {
    const interval = this.#props.timerInterval ?? 250;
    for (const col of states) {
      for (const state of col.records) {
        const recordId = getStateId(state);
        const key = queueKeyOf(col.collectionName, recordId);
        const previous = this.#retries.get(key);
        const attempts = (previous?.attempts ?? 0) + 1;
        const retry: RecordRetryState = {
          attempts,
          nextAttemptAt: Date.now() + syncRetryDelayMs({ attempts, intervalMs: interval }),
          hasBeenReported: previous?.hasBeenReported ?? false,
        };
        this.#retries.set(key, retry);
        if (attempts < SYNC_ATTEMPTS_BEFORE_STALLED || retry.hasBeenReported) continue;
        retry.hasBeenReported = true;
        this.#reportStall({ collectionName: col.collectionName, recordId, attempts, reason });
      }
    }
  }

  #reportStall(stall: MXDBSyncStall): void {
    this.#logger.warn('[CD] a change keeps failing to sync; still retrying with backoff', { ...stall });
    this.#props.onStalled?.(stall);
  }

  async #timerTick(): Promise<void> {
    if (!this.#started) return;

    // Records still backing off wait for their own retry time; the rest go now.
    const now = Date.now();
    const dueItems = this.#queue.filter(item => this.#isDue(queueKeyOf(item.collectionName, item.recordId), now));
    if (dueItems.length === 0) {
      if (this.#queue.length > 0) this.#startTimer(this.#nextTickDelay());
      return;
    }

    // Step 1: Group due queued items into MXDBRecordStatesRequest
    const grouped = new Map<string, string[]>();
    for (const item of dueItems) {
      if (!grouped.has(item.collectionName)) grouped.set(item.collectionName, []);
      grouped.get(item.collectionName)!.push(item.recordId);
    }
    const request: MXDBRecordStatesRequest = [];
    for (const [collectionName, recordIds] of grouped) {
      request.push({ collectionName, recordIds });
    }

    // Step 2: Get states
    const states = this.#props.onPayloadRequest(request);

    // Drop queue entries whose state has disappeared (e.g. record deleted by an
    // incoming S2C push while it was waiting in the queue).  Keeping them would
    // cause the entry to sit in the queue indefinitely since onPayloadRequest
    // will never return a state for a record that no longer exists locally.
    const stateKeys = new Set<string>();
    for (const col of states) {
      for (const s of col.records) {
        stateKeys.add(`${col.collectionName}:${getStateId(s)}`);
      }
    }
    const requestedKeys = new Set(dueItems.map(item => queueKeyOf(item.collectionName, item.recordId)));
    this.#queue = this.#queue.filter(q => {
      const key = queueKeyOf(q.collectionName, q.recordId);
      if (!requestedKeys.has(key) || stateKeys.has(key)) return true;
      this.#retries.delete(key);
      return false;
    });
    // Rebuild the shadow set to match the filtered queue.
    this.#queueSet = new Set(this.#queue.map(q => `${q.collectionName}:${q.recordId}`));

    // Mark in-flight BEFORE awaiting #buildRequest so that any enqueue() calls
    // during async hash computation are captured in #pendingReEnqueue.
    const epoch = this.#epoch;
    this.#inFlight = true;

    // Step 3: Build the dispatch — in emits small enough for the socket (sc-623)
    const batches = await this.#buildBatches(states);
    this.#props.onDispatching(true);
    this.#props.clientReceiver.pause();

    try {
      const { isStopped, failures } = await this.#dispatchInBatches(batches, epoch);

      if (isStopped) {
        // stop() was called — skip steps 6-7
        return;
      }

      // Only the emits that failed back off; the others were settled
      for (const { error, states: failedStates } of failures) {
        if (this.#handleTimerDispatchFailure(error, failedStates, epoch)) return;
      }

    } catch (err) {
      if (this.#handleTimerDispatchFailure(err, states, epoch)) return;
    } finally {
      // Only mutate shared state if this tick still owns the current epoch.
      // A stop() → start() cycle may have launched a new #doStart whose
      // pause/inFlight state we must not clobber.
      if (epoch === this.#epoch) {
        this.#inFlight = false;
        this.#props.onDispatching(false);
        this.#props.clientReceiver.resume();
      }
    }

    // Post-finally: schedule the next tick for whatever is still queued (a failed record stays queued,
    // backed off by its retry state).
    if (epoch === this.#epoch && this.#queue.length > 0) {
      this.#startTimer(this.#nextTickDelay());
    }
  }

  /**
   * The dispatch for these states, as emits of at most `maxDispatchBytes` each (sc-623): nexus closes a socket whose
   * message passes 10 MB, and an oversize payload would be retried forever, so nothing on the device would sync again.
   * Each record goes whole into one emit (its changes stay in order); a record too big to ever get through is refused
   * here instead of being sent.
   */
  async #buildBatches(states: MXDBRecordStates): Promise<DispatchBatch[]> {
    const records: DispatchRecord[] = [];
    for (const col of states) {
      for (const state of col.records) {
        const id = getStateId(state);
        const entry: ClientDispatcherRequest[number]['records'][number] = isActiveRecordState(state)
          ? { id, hash: await hashRecord(state.record), entries: state.audit }
          // Deleted — no hash
          : { id, entries: state.audit };
        records.push({ collectionName: col.collectionName, state, entry, bytes: estimateDispatchBytes(entry) });
      }
    }
    const { batches, oversize } = batchDispatchRecords(records, {
      maxBatchBytes: this.#props.maxDispatchBytes ?? MAX_DISPATCH_BYTES,
      maxRecordBytes: this.#props.maxRecordDispatchBytes ?? MAX_RECORD_DISPATCH_BYTES,
    });
    this.#refuseOversize(oversize);
    // Nothing at all to send is still one (empty) dispatch: the start-up sweep's answer is how the server learns the
    // client is ready. When there were records but every one was refused, nothing is sent.
    if (records.length === 0) return [{ states: [], request: [], bytes: 0 }];
    return batches;
  }

  /**
   * Records too big to ever send: taken off the queue (so they never block the others) and reported — once per session
   * each — through `onTooLarge`. Not retried: the pending audit carries the oversize entry, so a later, smaller edit does
   * not get it through either; someone has to deal with it. The next session's sweep finds it again (and reports it once).
   */
  #refuseOversize(oversize: DispatchRecord[]): void {
    if (oversize.length === 0) return;
    const limitBytes = this.#props.maxRecordDispatchBytes ?? MAX_RECORD_DISPATCH_BYTES;
    const refused = new Set(oversize.map(({ collectionName, entry }) => queueKeyOf(collectionName, entry.id)));
    this.#queue = this.#queue.filter(item => !refused.has(queueKeyOf(item.collectionName, item.recordId)));
    this.#queueSet = new Set(this.#queue.map(item => queueKeyOf(item.collectionName, item.recordId)));
    for (const { collectionName, entry, bytes } of oversize) {
      const key = queueKeyOf(collectionName, entry.id);
      this.#retries.delete(key);
      this.#pendingReEnqueue.delete(key);
      if (this.#reportedTooLarge.has(key)) continue;
      this.#reportedTooLarge.add(key);
      this.#logger.error(`[CD] a change is too large to sync (${formatMegabytes(bytes)}; the limit is ${formatMegabytes(limitBytes)}) and was not sent`, {
        collectionName, recordId: entry.id, bytes, limitBytes,
      });
      this.#props.onTooLarge?.({ collectionName, recordId: entry.id, bytes, limitBytes });
    }
  }

  /**
   * Sends the emits one after another, settling each as its answer arrives. A failure the server answered (its error came
   * back in the acknowledgement) does not stop the ones after it; anything else — an authentication failure, a timeout, a
   * lost connection — does, since the next emit would only fail the same way.
   */
  async #dispatchInBatches(batches: DispatchBatch[], epoch: number): Promise<BatchedDispatchResult> {
    let answered = 0;
    const failures: FailedEmit[] = [];
    for (const batch of batches) {
      let response: MXDBSyncEngineResponse;
      try {
        response = await this.#props.onDispatch(batch.request);
      } catch (error) {
        if (epoch !== this.#epoch) return { isStopped: true, answered, failures };
        failures.push({ error, states: batch.states });
        // Only an error the server sent back (nexus rebuilds it as the common Error) means the connection still works
        if (error instanceof AuthenticationError || !(error instanceof AnsweredError)) break;
        continue;
      }
      if (epoch !== this.#epoch) return { isStopped: true, answered, failures };
      answered += 1;
      this.#processSuccessResponse(response, batch.states);
    }
    return { isStopped: false, answered, failures };
  }

  /** A timer dispatch that failed: signs out on an authentication error (returns true), else backs the records off. */
  #handleTimerDispatchFailure(err: unknown, failedStates: MXDBRecordStates, epoch: number): boolean {
    const msg = (err as ErrorLike | undefined)?.message ?? String(err);
    const stack = (err as ErrorLike | undefined)?.stack;
    const name = (err as ErrorLike | undefined)?.name;
    if (err instanceof AuthenticationError) {
      this.#logger.warn('[CD] timer dispatch failed: Unauthorized — signing out', { error: msg });
      this.stop();
      this.#props.onUnauthorized?.();
      return true;
    }
    this.#logger.warn(`[CD] timer dispatch failed: ${name ?? 'Error'}: ${msg}`, { error: msg, stack });
    if (epoch === this.#epoch) this.#recordFailures(failedStates, describeError(err));
    return false;
  }

  /** Acknowledged records start afresh; dispatched records the server did not acknowledge back off. */
  #settleRetries(response: MXDBSyncEngineResponse, states: MXDBRecordStates): void {
    const failed: MXDBRecordStates = [];
    for (const col of states) {
      const successIds = new Set(response.find(r => r.collectionName === col.collectionName)?.successfulRecordIds ?? []);
      const failedRecords = col.records.filter(state => {
        const id = getStateId(state);
        if (!successIds.has(id)) return true;
        this.#retries.delete(queueKeyOf(col.collectionName, id));
        return false;
      });
      if (failedRecords.length > 0) failed.push({ collectionName: col.collectionName, records: failedRecords });
    }
    if (failed.length > 0) this.#recordFailures(failed, SERVER_DID_NOT_ACCEPT);
  }

  /** Hands the app the server's rejections for records in this dispatch (a response never names others). */
  #reportRejections(response: MXDBSyncEngineResponse, states: MXDBRecordStates): void {
    const rejections: MXDBSyncRejection[] = [];
    for (const { collectionName, rejectedRecords } of response) {
      if (rejectedRecords == null || rejectedRecords.length === 0) continue;
      const dispatchedIds = new Set(states.find(col => col.collectionName === collectionName)?.records.map(getStateId) ?? []);
      for (const { id, reason, kind } of rejectedRecords) {
        if (dispatchedIds.has(id)) rejections.push({ collectionName, recordId: id, reason, ...(kind != null ? { kind } : {}) });
      }
    }
    if (rejections.length === 0) return;
    this.#logger.warn('[CD] the server rejected local changes; they have been reverted', { rejections });
    this.#props.onRejected?.(rejections);
  }

  /** Hands the app the server's amendment notes for records in this dispatch (a response never names others). */
  #reportAmendments(response: MXDBSyncEngineResponse, states: MXDBRecordStates): void {
    const amendments: MXDBSyncAmendment[] = [];
    for (const { collectionName, amendedRecords } of response) {
      if (amendedRecords == null || amendedRecords.length === 0) continue;
      const dispatchedIds = new Set(states.find(col => col.collectionName === collectionName)?.records.map(getStateId) ?? []);
      for (const { id, note } of amendedRecords) {
        if (dispatchedIds.has(id)) amendments.push({ collectionName, recordId: id, note });
      }
    }
    if (amendments.length === 0) return;
    this.#logger.info('[CD] the server amended local changes; the amended records are being pushed back', { amendments });
    this.#props.onAmended?.(amendments);
  }

  #processSuccessResponse(response: MXDBSyncEngineResponse, states: MXDBRecordStates): void {
    const updateRequest: MXDBUpdateRequest = [];

    for (const col of states) {
      const colName = col.collectionName;
      const successIds = response.find(r => r.collectionName === colName)?.successfulRecordIds ?? [];
      const successSet = new Set(successIds);

      const records: { record: MXDBRecord; lastAuditEntryId: string }[] = [];
      const deletedRecordIds: string[] = [];

      for (const state of col.records) {
        const id = getStateId(state);
        if (!successSet.has(id)) continue;

        if (isActiveRecordState(state)) {
          // Use the last element's id (insertion order), not the max ULID.
          // The audit may contain a Branched entry whose id is a server-side ULID
          // newer than the client's own pending entries; getLastEntryId (max ULID)
          // would return that anchor id, leaving the pending entries after the
          // collapse point and keeping the audit non-branch-only permanently.
          const lastEntryId = state.audit.length > 0
            ? state.audit[state.audit.length - 1]!.id
            : undefined;
          if (lastEntryId != null) {
            records.push({ record: state.record, lastAuditEntryId: lastEntryId });
          }
        } else {
          deletedRecordIds.push(id);
        }
      }

      if (records.length > 0 || deletedRecordIds.length > 0) {
        const item: MXDBUpdateRequest[0] = { collectionName: colName };
        if (records.length > 0) item.records = records;
        if (deletedRecordIds.length > 0) item.deletedRecordIds = deletedRecordIds;
        updateRequest.push(item);
      }
    }

    this.#reportRejections(response, states);
    this.#reportAmendments(response, states);
    this.#settleRetries(response, states);

    if (updateRequest.length > 0) {
      this.#props.onUpdate(updateRequest);
      this.#logger.debug('[CD] onUpdate called with processed response');
    }

    // Remove successfully processed items from queue
    const successByCollection = new Map<string, Set<string>>();
    for (const item of response) {
      successByCollection.set(item.collectionName, new Set(item.successfulRecordIds));
    }
    this.#queue = this.#queue.filter(q => {
      const successIds = successByCollection.get(q.collectionName);
      return !(successIds?.has(q.recordId));
    });
    // Rebuild the shadow set to match the filtered queue.
    this.#queueSet = new Set(this.#queue.map(q => `${q.collectionName}:${q.recordId}`));

    // Re-enqueue records that received a new update while the previous dispatch was
    // in-flight. Without this, those updates would be orphaned: enqueue() was a no-op
    // (the record was already in queue), and the removal above cleared that entry.
    for (const item of response) {
      for (const id of item.successfulRecordIds) {
        const key = `${item.collectionName}:${id}`;
        if (this.#pendingReEnqueue.has(key)) {
          this.#pendingReEnqueue.delete(key);
          if (!this.#queueSet.has(key)) {
            this.#queue.push({ collectionName: item.collectionName, recordId: id });
            this.#queueSet.add(key);
            this.#logger.debug(`[CD] re-enqueued ${id} in ${item.collectionName} — update arrived during dispatch`);
          }
        }
      }
    }
  }
}

/** A byte count as megabytes, for people. */
function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** A thrown value's message, for reporting why a change keeps failing. */
function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  const message = (error as { message?: unknown } | undefined)?.message;
  return message != null ? String(message) : String(error);
}
