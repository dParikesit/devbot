import type { GuestSessionEventRequest } from '@openchamber/sdk';
import type { Cleanup } from '../common.ts';
import type { WorkerSnapshot } from '../control.ts';
import { maxTurnInventory } from '../turn-protocol.ts';
import type { WorkerApprovals } from './approvals.ts';
import type { Work } from './git.ts';
import { issueKey, newTurn } from './journal.ts';
import type { State, TurnJournals } from './journal.ts';
import { clean, observeTurn, Runner, TurnPaused } from './runner.ts';
import type { RemoteGateway, Sessions } from './runner.ts';

export class ConcurrentWorker {
  private readonly running = new Map<string, Runner>();
  private readonly problems = new Map<string, unknown>();
  private cleaning?: string;
  private cleanupProblem?: unknown;

  constructor(private readonly host: Sessions, private readonly now = Date.now) {}

  get busy() { return this.running.size > 0 || this.cleaning !== undefined; }

  get attention() {
    const errors = [...this.problems.values()];
    for (const reason of ['route', 'local-input', 'uncertain', 'reservation', 'protocol'] as const) {
      const error = errors.find((value) => value instanceof TurnPaused && value.reason === reason);
      if (error) return error;
    }
    return errors[0] ?? this.cleanupProblem;
  }

  observe(journals: TurnJournals, event: GuestSessionEventRequest, approvals?: WorkerApprovals) {
    const { turns, legacy } = journals.read();
    if (legacy && !turns.size) { observeTurn(journals.legacy, event); return; }
    // A callback may arrive just after reboot in the copy/fence window.
    if (legacy && turns.size) journals.migrate();
    for (const id of turns.keys()) {
      const runner = this.running.get(id);
      if (runner) runner.observe(event);
      else observeTurn(journals.turn(id), event, approvals);
    }
  }

  async tick(journals: TurnJournals, gateway: RemoteGateway, work: Work, snapshot: WorkerSnapshot, approvals?: WorkerApprovals) {
    if (!gateway.concurrent) throw new TurnPaused('protocol');
    const owned = journals.migrate();
    journals.beginPoll();
    const offers = await gateway.poll([...owned.keys()]);
    const current = journals.read().turns;
    for (const id of this.problems.keys()) if (!current.has(id)) this.problems.delete(id);

    for (const turn of offers.turns) {
      if (turn.status !== 'complete' || this.running.has(turn.id)) continue;
      const state = current.get(turn.id);
      if (state?.mode === 'result' && state.terminalAttempted) {
        journals.turn(turn.id).write(null);
        current.delete(turn.id);
        this.problems.delete(turn.id);
      }
    }

    const { job, cleanup } = offers;
    let admitted: State | undefined;
    let offerError: unknown;
    try {
      if (job) {
        gateway.acceptOffer(job);
        if (current.size >= maxTurnInventory || [...current.values()].some((s) => issueKey(s.job) === issueKey(job))) {
          throw new TurnPaused('reservation');
        }
        const state = newTurn(job, this.now());
        journals.turn(job.id).write(state);
        current.set(job.id, state);
        admitted = state;
      }
      journals.finishPoll();
      if (!current.size) journals.releaseEmptyFence();
    } catch (error) { offerError = error; } // Keep the marker until the undisclosed offer is recovered.

    for (const turn of offers.turns) {
      const state = current.get(turn.id);
      if (!state || this.running.has(turn.id)) continue;
      if (turn.status === 'running') this.advance(state, turn.dispatchRecorded, journals, gateway, work, snapshot, approvals);
      else {
        const routed = snapshot.repositories.some((repo) => repo.name === state.job.repo && repo.route === state.job.route);
        this.problems.set(turn.id, new TurnPaused(routed ? 'reservation' : 'route'));
      }
    }
    if (admitted) this.advance(admitted, !!admitted.job.dispatchRecorded, journals, gateway, work, snapshot, approvals);

    if (cleanup && !this.cleaning && (!job || issueKey(job) !== issueKey(cleanup))
      && ![...current.values()].some((state) => issueKey(state.job) === issueKey(cleanup))) {
      this.startCleanup(cleanup, gateway, work);
    }
    if (!cleanup && !this.cleaning) this.cleanupProblem = undefined;
    if (offerError) throw offerError;
  }

  private advance(state: State, recorded: boolean, journals: TurnJournals, gateway: RemoteGateway, work: Work, snapshot: WorkerSnapshot,
    approvals?: WorkerApprovals) {
    if (this.cleaning === issueKey(state.job)) return;
    const id = state.job.id;
    try {
      const runner = new Runner(journals.turn(id), gateway.forTurn(state.job, recorded), this.host, work, snapshot, this.now, approvals);
      this.running.set(id, runner);
      void runner.advance(recorded)
        .then(() => { this.problems.delete(id); }, (error: unknown) => { this.problems.set(id, error); })
        .finally(() => { this.running.delete(id); });
    } catch (error) {
      this.problems.set(id, error);
    }
  }

  private startCleanup(job: Cleanup, gateway: RemoteGateway, work: Work) {
    try {
      const channel = gateway.forCleanup(job);
      this.cleaning = issueKey(job);
      void clean(job, channel, this.host, work)
        .then(() => { this.cleanupProblem = undefined; }, (error: unknown) => { this.cleanupProblem = error; })
        .finally(() => { this.cleaning = undefined; });
    } catch (error) {
      this.cleanupProblem = error;
    }
  }
}
