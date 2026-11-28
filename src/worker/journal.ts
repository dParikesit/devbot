import { constants, lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { directory, jobSchema, reportSchema, sessionId } from '../common.ts';
import type { Job } from '../common.ts';
import { digest } from '../control.ts';
import { maxTurnInventory } from '../turn-protocol.ts';
import { approvalJournalSchema } from './approvals.ts';
import { sameScope, scopeOf, scopeSchema } from './config.ts';
import type { Scope } from './config.ts';
import { readPrivate, syncPrivateDirectory, writePrivate } from './private-files.ts';

const stateSchema = z.strictObject({
  job: jobSchema, mode: z.enum(['new', 'claiming', 'dispatching', 'active', 'result']),
  session: sessionId.nullable(), worktree: directory.nullable(),
  dispatched: z.number().int(), lastEvent: z.string().max(256).optional(),
  signal: z.enum(['failed', 'permission', 'deleted']).optional(),
  bound: z.boolean(), result: reportSchema.optional(),
  terminalAttempted: z.boolean().optional(), terminalRejected: z.boolean().optional(), noDispatch: z.boolean().optional(),
  dispatchConflict: z.boolean().optional(), resultInterrupted: z.boolean().optional(),
  dispatchConfirmed: z.boolean().optional(), legacyOrphan: z.boolean().optional(),
  approval: approvalJournalSchema.optional(),
}).refine((s) => {
  const offer = s.approval?.outstanding?.offer;
  return (s.mode === 'result') === !!s.result && (!s.result || s.result.id === s.job.id)
    && (!offer || (s.job.kind === 'start' && s.mode === 'active' && s.bound && s.dispatchConfirmed && offer.id === s.job.id
      && offer.repo === s.job.repo && offer.issue === s.job.issue && offer.route === s.job.route
      && offer.session === s.session && offer.policyRevision === s.approval?.enrollment.policyRevision
      && offer.policyGeneration === s.approval?.enrollment.policyGeneration && offer.expiresAt <= s.approval.enrollment.turnEnd));
});
export type State = z.infer<typeof stateSchema>;
const envelope = z.strictObject({ version: z.literal(1), scope: scopeSchema, state: stateSchema });
const fence = z.strictObject({ version: z.literal(2), scope: scopeSchema, fence: z.literal('concurrent-turns') });
const entrySchema = z.discriminatedUnion('version', [envelope, fence]);
export interface Journal {
  read(): State | null;
  write(state: State | null): void;
}

function readEntry(file: string, expected: Scope) {
  try {
    const saved = readPrivate(file, 3_000_000);
    if (saved === null) return null;
    const entry = entrySchema.parse(JSON.parse(saved));
    if (!sameScope(expected, entry.scope)) throw new Error();
    const offer = entry.version === 1 && entry.state.approval?.outstanding?.offer;
    if (offer && offer.instance !== expected.instance) throw new Error();
    return entry;
  } catch {
    throw new Error('worker journal is unreadable');
  }
}

export class FileJournal implements Journal {
  private readonly file: string;
  constructor(root: string, private readonly scope: Scope, private readonly id?: string) {
    this.file = path.join(root, id === undefined ? 'active-turn.json' : `${z.uuid().parse(id)}.json`);
  }
  read(): State | null {
    const entry = readEntry(this.file, this.scope);
    if (entry === null) return null;
    if (entry.version !== 1 || (this.id !== undefined && this.id !== entry.state.job.id)) {
      throw new Error('worker journal is unreadable');
    }
    return entry.state;
  }
  write(state: State | null): void {
    if (state && this.id !== undefined && this.id !== state.job.id) throw new Error('worker journal ID mismatch');
    writePrivate(this.file, state ? JSON.stringify({ version: 1, scope: scopeOf(this.scope), state }) : null);
  }
}

export const issueKey = ({ repo, issue }: Pick<Job, 'repo' | 'issue'>) => `${repo}:${issue}`;
export const newTurn = (job: Job, now: number): State => ({
  job, mode: job.dispatchRecorded ? 'dispatching' : 'new',
  session: job.knownSession ?? job.session, worktree: job.knownWorktree ?? job.worktree,
  dispatched: job.dispatchRecorded ? now : 0, bound: false,
});

export class TurnJournals {
  readonly legacy: FileJournal;
  private readonly legacyFile: string;
  private readonly dir: string;
  private readonly poll: string;
  constructor(private readonly root: string, private readonly scope: Scope) {
    this.dir = path.join(root, 'turns-v1');
    this.poll = path.join(this.dir, 'pending-poll');
    this.legacy = new FileJournal(root, scope);
    this.legacyFile = path.join(root, 'active-turn.json');
  }

  private ensureDirectory() {
    try { mkdirSync(this.dir, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    this.checkDirectory();
    // Also sync when recovering a freshly created directory after a crash.
    syncPrivateDirectory(this.root, constants.O_NOFOLLOW);
  }

  private checkDirectory() {
    const stat = lstatSync(this.dir, { throwIfNoEntry: false });
    if (!stat) return false;
    if (!stat.isDirectory() || (stat.mode & 0o077) || stat.uid !== process.getuid?.() || realpathSync(this.dir) !== this.dir) {
      throw new Error('unsafe turn journal directory');
    }
    return true;
  }

  turn(id: string) { return new FileJournal(this.dir, this.scope, id); }

  read() {
    const slot = readEntry(this.legacyFile, this.scope);
    const legacy = slot?.version === 1 ? slot.state : null;
    const fenced = slot?.version === 2;
    const turns = new Map<string, State>();
    const issues = new Set<string>();
    let pending = false;
    if (this.checkDirectory()) {
      const marker = readPrivate(this.poll, 4096);
      if (marker !== null) {
        if (!sameScope(this.scope, scopeSchema.parse(JSON.parse(marker)))) throw new Error('turn poll scope mismatch');
        pending = true;
      }
      for (const file of readdirSync(this.dir)) {
        if (file === 'pending-poll' || /^(?:pending-poll|[a-f0-9-]{36}\.json)\.[a-f0-9-]{36}\.tmp$/.test(file)) continue;
        const id = file.endsWith('.json') && file.slice(0, -5);
        if (!id) throw new Error('unrecognized turn journal');
        const state = this.turn(id).read();
        if (!state || issues.has(issueKey(state.job)) || turns.size >= maxTurnInventory) throw new Error('conflicting turn journals');
        issues.add(issueKey(state.job));
        turns.set(id, state);
      }
    }
    const duplicate = legacy && turns.get(legacy.job.id);
    if (legacy && (turns.size || pending) && (turns.size !== 1 || pending || !duplicate || digest(duplicate) !== digest(legacy))) {
      throw new Error('conflicting legacy turn journal');
    }
    if (!legacy && !fenced && (turns.size || pending)) throw new Error('missing concurrent turn fence');
    return { legacy, turns, pending, fenced };
  }

  migrate() {
    const { legacy, turns, fenced } = this.read();
    this.ensureDirectory();
    if (legacy) {
      // Crash between the copy and fence: read() requires identical state.
      if (!turns.has(legacy.job.id)) this.turn(legacy.job.id).write(legacy);
      turns.set(legacy.job.id, legacy);
    }
    // Old worker binaries fail closed, including during an undisclosed offer.
    if (!fenced) writePrivate(this.legacyFile, JSON.stringify({ version: 2, scope: scopeOf(this.scope), fence: 'concurrent-turns' }));
    return turns;
  }

  beginPoll() {
    // A negotiated poll can reserve a turn even if no response gets back.
    writePrivate(this.poll, JSON.stringify(scopeOf(this.scope)));
  }
  finishPoll() { writePrivate(this.poll, null); }

  releaseEmptyFence() {
    const { fenced, turns, pending } = this.read();
    if (fenced && !turns.size && !pending) writePrivate(this.legacyFile, null);
  }
}
