// Commands for state one party decides, each taking effect once. A proposer numbers what it proposes 1, 2, 3, and
// the decider keeps, for each proposer, the highest number it has decided, and ignores anything at or below it. So
// sending twice, late, or from two tabs at once is harmless. Plain functions over plain JSON: `proposing` is the
// policy for a bruh/replica of the proposer's side, and `decide` is the decider's, for the app to run inside its own
// storage. What a command does is one function of the app's, which the proposer shows pending commands with and the
// decider decides with

import type { Outcome, Policy } from "../replica/index.mts"

/** What a command makes of a state: the next state, or why not */
export type Decision<S> = { state: S } | { refused: string }

/** What a command does to `state`, as proposed by `by` */
export type Transition<S, C> = (state: S, command: C, by: string) => Decision<S>

/** A command with the number its queue gave it */
export type Proposal<C> = { n: number, command: C }

/**
 * A proposer, as stored. One queue is one proposer: the contexts sharing it (tabs, a service worker) number their
 * proposals inside its storage's lock
 */
export type Queue<S, C> = {
  /** The decider's state as last taken, and its version */
  state:   S
  v:       number
  /** Who the decider knows this queue as: said by the app, or by the decider's first answer */
  as?:     string
  /** The last number given */
  n:       number
  /** What's proposed and not yet decided: one command a key, a newer one replacing an older */
  pending: Record<string, Proposal<C>>
  /** What the decider refused and why, by key, until the key is proposed again or the app drops it */
  refused: Record<string, { command: C, reason: string }>
}

/** What a proposer sends: who it is, the highest number it needs no answer about, and all it has pending */
export type Sent<C> = { as?: string, acked: number, proposals: Proposal<C>[] }

/**
 * What a decider says: its state and version, and to one proposer, who it is, the number its proposals are decided
 * through, and why it refused what it refused. Without `as`, it's the state alone, as told to everyone
 */
export type Answer<S> = { state: S, v: number, as?: string, through?: number, refused?: Record<number, string> }

/**
 * A decider, as stored: its state, a version that grows with every change, and for each proposer one number and
 * the refusals it hasn't heard. A new one starts at `v: Date.now()`, so one that starts over is still later than
 * every state its proposers took from the last
 */
export type Decided<S> = {
  state:      S
  v:          number
  proposers?: Record<string, { through: number, refused: Record<number, string> }>
}

const inOrder = <C,>(pending: Record<string, Proposal<C>>) =>
  Object.entries(pending).sort(([, a], [, b]) => a.n - b.n)

const without = <T,>(record: Record<string, T>, key: string | number) => {
  if (!Object.hasOwn(record, key))
    return record
  const { [key]: _, ...rest } = record
  return rest
}

const isSame = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b)

/**
 * Queues a command under a key, with the next number, in place of anything pending or refused under it. A new
 * queue is its state alone, and who it is where that's known: `propose({ state, as }, key, command)`
 */
export const propose = <S, C>(queue: Pick<Queue<S, C>, "state" | "as"> & Partial<Queue<S, C>>, key: string, command: C): Queue<S, C> => {
  const n = (queue.n ?? 0) + 1
  return {
    ...queue,
    v:       queue.v ?? 0,
    n,
    pending: { ...without(queue.pending ?? {}, key), [key]: { n, command } },
    refused: without(queue.refused ?? {}, key)
  }
}

/** The decider's state with what's pending applied over it, in order. A command it would refuse shows nothing */
export const overlaid = <S, C>(queue: Queue<S, C>, transition: Transition<S, C>): S =>
  inOrder(queue.pending).reduce((state, [, { command }]) => {
    const decision = transition(state, command, queue.as ?? "")
    return "state" in decision ? decision.state : state
  }, queue.state)

/** What to send the decider: everything pending, in order */
export const toSend = <S, C>(queue: Queue<S, C>): Sent<C> => {
  const proposals = inOrder(queue.pending).map(([, proposal]) => proposal)
  return { ...queue.as !== undefined && { as: queue.as }, acked: proposals.length ? proposals[0].n - 1 : queue.n, proposals }
}

/**
 * Takes in a decider's answer, in whatever order answers come. A newer state replaces the one held. What's pending
 * at or below `through` leaves, the refused with their reasons kept under their keys; a refusal of a command since
 * replaced under its key touches nothing. An answer naming someone else than the queue is taken whole: a queue that
 * didn't know who it is keeps what's pending, numbered after what that one has had decided, and one that was
 * someone else drops it, as those commands weren't this one's to make
 */
export const taken = <S, C>(queue: Queue<S, C>, answer: Answer<S>): Queue<S, C> => {
  if (answer.as !== undefined && answer.as !== queue.as) {
    const base = Math.max(queue.n, answer.through ?? 0)
    const kept = queue.as === undefined ? inOrder(queue.pending) : []
    return {
      state:   answer.state,
      v:       answer.v,
      as:      answer.as,
      n:       base + kept.length,
      pending: Object.fromEntries(kept.map(([key, { command }], i) => [key, { n: base + 1 + i, command }])),
      refused: queue.refused
    }
  }

  const through = answer.as === undefined ? 0 : answer.through ?? 0
  const settled = inOrder(queue.pending).filter(([, { n }]) => n <= through)
  const isNewer = answer.v > queue.v
  if (!isNewer && !settled.length)
    return queue
  const pending = { ...queue.pending }
  const refused = { ...queue.refused }
  for (const [key, { n, command }] of settled) {
    delete pending[key]
    if (answer.refused && Object.hasOwn(answer.refused, n))
      refused[key] = { command, reason: answer.refused[n] }
  }
  return { ...queue, ...isNewer && { state: answer.state, v: answer.v }, pending, refused }
}

/**
 * How the commands an edit proposed turned out: pending while any is, then refused if any was, unknown if the
 * queue became someone else first, replaced if newer commands took all their places, and otherwise accepted
 */
const outcome = <S, C>(before: Queue<S, C>, after: Queue<S, C>) => {
  const proposed = Object.entries(after.pending).filter(([key, { n }]) => before.pending[key]?.n !== n)
  const pending = new Map(proposed)
  let as = after.as
  let refused: Extract<Outcome, { kind: "refused" }> | undefined
  let unknown = false
  let replaced = 0
  return (now: Queue<S, C>): Outcome | undefined => {
    for (const [key, proposal] of pending) {
      const still = Object.hasOwn(now.pending, key) ? now.pending[key] : undefined
      if (as !== undefined && now.as !== as)
        unknown = true
      else if (still) {
        // Repeating an identical intent shares its answer, including when a queue first learns its identity.
        if (isSame(still.command, proposal.command))
          continue
        replaced++
      }
      else if (Object.hasOwn(now.refused, key) && isSame(now.refused[key].command, proposal.command))
        refused ??= { kind: "refused", reason: now.refused[key].reason }
      pending.delete(key)
    }
    as = now.as
    if (pending.size)
      return undefined
    return refused ?? (unknown ? { kind: "unknown" }
      : replaced && replaced === proposed.length ? { kind: "replaced" } : { kind: "accepted" })
  }
}

/** The policy for a bruh/replica of a proposer, which shows its pending commands with `transition` */
export const proposing = <S, C>(transition: Transition<S, C>): Policy<Queue<S, C>, S, Sent<C>, Answer<S>> => ({
  view:      queue => overlaid(queue, transition),
  isPending: queue => Object.keys(queue.pending).length > 0,
  toSend,
  taken:     (queue, answer) => taken(queue, answer),
  outcome
})

const isCount = (x: unknown): x is number =>
  Number.isSafeInteger(x) && (x as number) >= 0

const encoder = new TextEncoder()

/**
 * The decider's side, for the app to run inside its own storage transaction, as who the app says sent this.
 * Proposals above the proposer's number are put to `transition` in order, each once. One it refuses, one over
 * `bytes` of JSON, or one it throws on (as for a command that isn't one) is refused, changing nothing. A request
 * made as anyone but `by` decides nothing, and its answer says who `by` is.
 *
 * The limits are required: at most `pending` proposals are decided a request, and none while that many refusals
 * wait to be heard, so what's stored for a proposer is one number and at most `pending` reasons
 * @returns what to store; the answer for this proposer; and the commands accepted, for the app's effects
 * @throws a TypeError for something that isn't a request
 */
export const decide = <S, C>(
  decided: Decided<S>,
  by: string,
  sent: Sent<C>,
  transition: Transition<S, C>,
  limits: { pending: number, bytes: number }
): { decided: Decided<S>, answer: Answer<S>, accepted: C[] } => {
  if (typeof sent !== "object" || sent === null || !isCount(sent.acked) || !Array.isArray(sent.proposals) || !sent.proposals.every(proposal => isCount(proposal?.n)))
    throw new TypeError("Not what a proposer sends")

  const proposers = decided.proposers ?? {}
  const known = Object.hasOwn(proposers, by) ? proposers[by] : { through: 0, refused: {} }
  const answerOf = ({ state, v, proposers }: Decided<S>): Answer<S> => ({ state, v, as: by, ...proposers?.[by] ?? known })
  if (sent.as !== by)
    return { decided, answer: answerOf(decided), accepted: [] }

  let { state } = decided
  let { through } = known
  const refused = Object.fromEntries(Object.entries(known.refused).filter(([n]) => Number(n) > sent.acked))
  const accepted: C[] = []
  let count = 0
  for (const { n, command } of [...sent.proposals].sort((a, b) => a.n - b.n)) {
    if (n <= through)
      continue
    if (count++ >= limits.pending || Object.keys(refused).length >= limits.pending)
      break
    through = n
    let decision: Decision<S>
    try {
      decision = encoder.encode(JSON.stringify(command) ?? "").length > limits.bytes
        ? { refused: "Too large" }
        : transition(state, command, by)
    }
    catch (error) {
      decision = { refused: error instanceof Error ? error.message : String(error) }
    }
    if ("state" in decision) {
      state = decision.state
      accepted.push(command)
    }
    else
      refused[n] = decision.refused
  }

  const isSameAsKnown = through === known.through && Object.keys(refused).length === Object.keys(known.refused).length
  const next = isSameAsKnown && state === decided.state ? decided : {
    state,
    v:         state === decided.state ? decided.v : decided.v + 1,
    proposers: { ...proposers, [by]: { through, refused } }
  }
  return { decided: next, answer: answerOf(next), accepted }
}
