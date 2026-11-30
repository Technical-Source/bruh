// The laws of the numbered queue, as properties of its plain functions alone: no storage, no transport, and no clock
// but the one a test moves. A world here is one decider and a few proposers whose requests and answers are delayed,
// duplicated, reordered, and lost, with either side losing its storage along the way

import { expect } from "vitest"
import { test, fc } from "@fast-check/vitest"
import type { Outcome } from "../replica/index.mts"
import { type Answer, type Decided, type Decision, type Queue, type Sent, decide, overlaid, propose, proposing, taken, toSend } from "./index.mts"

//#region A state to test with: counters anyone may add to, up to a bound. Adding isn't idempotent, so a command applied twice shows

type Counters = Record<string, number>
/** `id` is the oracle's: it names a command across both sides, and nothing under test reads it */
type Add = { id: number, counter: string, amount: number }

const BOUND = 10

const added = (state: Counters, { counter, amount }: Add): Counters =>
  ({ ...state, [counter]: (state[counter] ?? 0) + amount })

/** The one transition, which a proposer previews with as it is */
const adding = (state: Counters, add: Add): Decision<Counters> =>
  ({ state: added(state, add) })

/** The same, refusing what would pass the bound */
const bounded = (state: Counters, add: Add): Decision<Counters> => {
  const next = added(state, add)
  return next[add.counter] > BOUND ? { refused: "Past the bound" } : { state: next }
}

const LIMITS = { pending: 2, bytes: 256 }

const emptyQueue = (as?: string): Queue<Counters, Add> =>
  ({ state: {}, v: 0, ...as !== undefined && { as }, n: 0, pending: {}, refused: {} })

//#endregion

//#region The world

type Made = { key: string, by: number, as: string | undefined, fate?: "replaced" | "lost" | "dropped" | "accepted" | "refused" }

type Proposer = {
  /** Who the decider knows it as now */
  by:      string
  queue:   Queue<Counters, Add>
  /** What the replica's policy says became of each command still to hear its outcome, by its id */
  waiting: Map<number, (now: Queue<Counters, Add>) => Outcome | undefined>
}

type World = {
  now:       number
  decided:   Decided<Counters>
  /** The decider's record, an incarnation at a time: what its transition applied, as whom, and what it refused */
  logs:      { applied: { id: number, by: string }[], refused: number[] }[]
  proposers: Proposer[]
  /** Every command ever proposed, by its id */
  made:      Made[]
  requests:  { from: number, by: string, sent: Sent<Add> }[]
  answers:   { to: number, answer: Answer<Counters> }[]
  minted:    number
  /** Each outcome the policy gave, by its command's id */
  heard:     { id: number, outcome: Outcome }[]
}

const world = (count: number): World => ({
  now:       1_000,
  decided:   { state: {}, v: 1_000, proposers: {} },
  logs:      [{ applied: [], refused: [] }],
  proposers: Array.from({ length: count }, (_, i) => ({ by: `p${i}`, queue: emptyQueue(), waiting: new Map() })),
  made:      [],
  requests:  [],
  answers:   [],
  minted:    count,
  heard:     []
})

/** The decider's own function: its rule, then the shared transition, with the oracle looking on */
const deciding = (w: World) => (state: Counters, command: Add, by: string): Decision<Counters> => {
  const log = w.logs.at(-1)!
  if ((state[command.counter] ?? 0) + command.amount > BOUND) {
    log.refused.push(command.id)
    return { refused: "Past the bound" }
  }
  log.applied.push({ id: command.id, by })
  return { state: added(state, command) }
}

const policy = proposing(adding)

/** Hears the policy's word on each of a proposer's commands that has an outcome now */
const hear = (w: World, proposer: Proposer) => {
  for (const [id, outcomeOf] of proposer.waiting) {
    const outcome = outcomeOf(proposer.queue)
    if (!outcome)
      continue
    proposer.waiting.delete(id)
    w.heard.push({ id, outcome })
  }
}

const decideFor = (w: World, by: string, sent: Sent<Add>) => {
  const { decided, answer } = decide(w.decided, by, structuredClone(sent), deciding(w), LIMITS)
  w.decided = decided
  // What's stored for a proposer is bounded, whatever it sent
  for (const { refused } of Object.values(decided.proposers ?? {}))
    expect(Object.keys(refused).length).toBeLessThanOrEqual(LIMITS.pending)
  return structuredClone(answer)
}

/** Takes an answer in, and notes what the queue then says became of each command that left it */
const take = (w: World, to: number, answer: Answer<Counters>) => {
  const proposer = w.proposers[to]
  const before = proposer.queue
  const after = proposer.queue = taken(before, answer)
  const isDropped = before.as !== undefined && after.as !== before.as
  for (const [key, { command }] of Object.entries(before.pending)) {
    if (Object.hasOwn(after.pending, key))
      continue
    const made = w.made[command.id]
    // A command's fate is said once
    expect(made.fate).toBeUndefined()
    made.fate = isDropped ? "dropped" : after.refused[key]?.command.id === command.id ? "refused" : "accepted"
  }
  hear(w, proposer)
}

type Step =
  | { kind: "propose", who: number, key: string, counter: string, amount: number }
  | { kind: "send", who: number }
  | { kind: "request", which: number, keep: boolean }
  | { kind: "answer", which: number, keep: boolean }
  | { kind: "loseRequest" | "loseAnswer", which: number }
  | { kind: "tell" | "forget" | "mint", who: number }
  | { kind: "reset" }

const run = (w: World, step: Step) => {
  w.now += 5
  const proposer = "who" in step ? w.proposers[step.who % w.proposers.length] : undefined
  const who = "who" in step ? step.who % w.proposers.length : 0
  switch (step.kind) {
    case "propose": {
      const replaced = proposer!.queue.pending[step.key]
      if (replaced)
        w.made[replaced.command.id].fate = "replaced"
      const id = w.made.length
      w.made.push({ key: step.key, by: who, as: proposer!.queue.as })
      const before = proposer!.queue
      proposer!.queue = propose(before, step.key, { id, counter: step.counter, amount: step.amount })
      proposer!.waiting.set(id, policy.outcome(before, proposer!.queue))
      hear(w, proposer!)
      break
    }
    case "send":
      w.requests.push({ from: who, by: proposer!.by, sent: toSend(proposer!.queue) })
      break
    case "request": {
      if (!w.requests.length)
        break
      const index = step.which % w.requests.length
      const { from, by, sent } = w.requests[index]
      if (!step.keep)
        w.requests.splice(index, 1)
      w.answers.push({ to: from, answer: decideFor(w, by, sent) })
      break
    }
    case "answer": {
      if (!w.answers.length)
        break
      const index = step.which % w.answers.length
      const { to, answer } = w.answers[index]
      if (!step.keep)
        w.answers.splice(index, 1)
      take(w, to, answer)
      break
    }
    case "loseRequest":
      w.requests.splice(step.which % (w.requests.length || 1), 1)
      break
    case "loseAnswer":
      w.answers.splice(step.which % (w.answers.length || 1), 1)
      break
    // The state alone, as a decider tells everyone of a change
    case "tell":
      w.answers.push({ to: who, answer: structuredClone({ state: w.decided.state, v: w.decided.v }) })
      break
    // The proposer loses its storage and starts over, as the same principal
    case "forget":
      for (const { command } of Object.values(proposer!.queue.pending))
        w.made[command.id].fate = "lost"
      proposer!.queue = emptyQueue()
      // What was waiting to hear went with the page
      proposer!.waiting.clear()
      break
    // The decider knows the proposer as someone new from here on, as when it minted its identity and forgot it
    case "mint":
      proposer!.by = `p${w.minted++}`
      break
    // The decider loses its storage and starts over
    case "reset":
      w.decided = { state: {}, v: w.now, proposers: {} }
      w.logs.push({ applied: [], refused: [] })
      break
  }
}

/** Nothing more is lost or delayed: what's in flight is gone, and each proposer exchanges until it has nothing pending */
const quiesce = (w: World) => {
  w.requests = []
  w.answers = []
  for (let round = 0; round < 8; round++)
    for (const [i, { by, queue }] of w.proposers.entries())
      take(w, i, decideFor(w, by, toSend(queue)))
}

const key = fc.constantFrom("a", "b", "c")
const who = fc.nat({ max: 2 })
const which = fc.nat({ max: 5 })
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ kind: fc.constant("propose" as const), who, key, counter: fc.constantFrom("x", "y"), amount: fc.integer({ min: 1, max: 6 }) }) },
  { weight: 5, arbitrary: fc.record({ kind: fc.constant("send" as const), who }) },
  { weight: 5, arbitrary: fc.record({ kind: fc.constant("request" as const), which, keep: fc.boolean() }) },
  { weight: 5, arbitrary: fc.record({ kind: fc.constant("answer" as const), which, keep: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constantFrom("loseRequest" as const, "loseAnswer" as const), which }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constantFrom("tell" as const, "forget" as const, "mint" as const), who }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("reset" as const) }) }
)
const steps = fc.array(step, { maxLength: 60 })

//#endregion

//#region The laws of a whole run

test.prop([steps], { numRuns: 400 })("each command is decided once: nothing is applied or refused twice, nothing said accepted was skipped, and nothing is left undecided", steps => {
  const w = world(3)
  steps.forEach(step => run(w, step))
  quiesce(w)

  // Within a decider's life, no command meets its transition twice
  for (const { applied, refused } of w.logs) {
    const met = [...applied.map(({ id }) => id), ...refused]
    expect(new Set(met).size).toBe(met.length)
  }
  const applied = new Set(w.logs.flatMap(({ applied }) => applied.map(({ id }) => id)))
  const refused = new Set(w.logs.flatMap(({ refused }) => refused))
  for (const [id, { fate }] of w.made.entries()) {
    // What a queue says became of a command is what the decider did with it
    if (fate === "accepted")
      expect(applied.has(id)).toBe(true)
    if (fate === "refused")
      expect(refused.has(id)).toBe(true)
    // And every command is said to be something: none is pending for good
    expect(fate).toBeDefined()
  }
  for (const { queue } of w.proposers)
    expect(queue.pending).toEqual({})
})

test.prop([steps], { numRuns: 400 })("an edit's outcome is what became of its command: accepted, refused with the decider's reason, replaced by a newer one, or unknown where the queue became someone else", steps => {
  const w = world(3)
  steps.forEach(step => run(w, step))
  quiesce(w)
  const fates = { accepted: "accepted", refused: "refused", replaced: "replaced", unknown: "dropped" } as const
  for (const { id, outcome } of w.heard) {
    expect(fates[outcome.kind]).toBe(w.made[id].fate)
    if (outcome.kind === "refused")
      expect(outcome.reason).toBe("Past the bound")
  }
  // Every command whose page kept it hears its outcome, once
  for (const { waiting } of w.proposers)
    expect(waiting.size).toBe(0)
  expect(new Set(w.heard.map(({ id }) => id)).size).toBe(w.heard.length)
  for (const [id, { fate }] of w.made.entries())
    if (fate !== "lost")
      expect(w.heard.some(heard => heard.id === id)).toBe(true)
})

test.prop([steps], { numRuns: 400 })("once quiet, every proposer holds the decider's state at its version, shows exactly it, and knows who it is", steps => {
  const w = world(3)
  steps.forEach(step => run(w, step))
  quiesce(w)
  for (const { by, queue } of w.proposers) {
    expect(queue.state).toEqual(w.decided.state)
    expect(queue.v).toBe(w.decided.v)
    expect(queue.as).toBe(by)
    expect(overlaid(queue, adding)).toBe(queue.state)
  }
  // The decider's state is its transition folded over what it accepted, in the order it did
  expect(w.decided.state).toEqual(w.logs.at(-1)!.applied.reduce((state, { id }) => {
    const { counter, amount } = commandOf(w, steps, id)
    return added(state, { id, counter, amount })
  }, {} as Counters))
})

/** The command a run's nth proposal made */
const commandOf = (_: World, steps: Step[], id: number) =>
  steps.filter(step => step.kind === "propose")[id] as Extract<Step, { kind: "propose" }>

test.prop([steps], { numRuns: 400 })("a command is decided only as the principal it was proposed as, and a proposer's commands in the order it made them", steps => {
  const w = world(3)
  steps.forEach(step => run(w, step))
  quiesce(w)
  for (const { applied } of w.logs) {
    const last = new Map<string, number>()
    for (const { id, by } of applied) {
      const made = w.made[id]
      // One proposed before its queue knew who it was is that queue's first principal's
      if (made.as !== undefined)
        expect(by).toBe(made.as)
      expect(id).toBeGreaterThan(last.get(by) ?? -1)
      last.set(by, id)
    }
  }
})

test.prop([steps], { numRuns: 400 })("a refusal is recorded under its key exactly while the key's last command is the one refused", steps => {
  const w = world(3)
  steps.forEach(step => run(w, step))
  quiesce(w)
  for (const [i, { queue }] of w.proposers.entries()) {
    const latest = new Map<string, number>()
    for (const [id, made] of w.made.entries())
      if (made.by === i)
        latest.set(made.key, id)
    for (const [key, { command, reason }] of Object.entries(queue.refused)) {
      expect(command.id).toBe(latest.get(key))
      expect(reason).toBe("Past the bound")
    }
    for (const [key, id] of latest)
      if (w.made[id].fate === "refused")
        expect(queue.refused[key]?.command.id).toBe(id)
  }
})

//#endregion

//#region The laws of each function

const queueOf = (commands: { key: string, counter: string, amount: number }[], as = "me") =>
  commands.reduce((queue, { key, counter, amount }, id) => propose(queue, key, { id, counter, amount }), emptyQueue(as))

const commands = fc.array(fc.record({ key, counter: fc.constantFrom("x", "y"), amount: fc.integer({ min: 1, max: 6 }) }), { maxLength: 12 })

test.prop([commands])("a queue holds one command a key, however many are proposed, and gives each a number above every one before", commands => {
  const queue = queueOf(commands)
  expect(Object.keys(queue.pending).length).toBe(new Set(commands.map(({ key }) => key)).size)
  expect(queue.n).toBe(commands.length)
  for (const [key, { n, command }] of Object.entries(queue.pending))
    expect([command.id, n - 1]).toEqual(Array(2).fill(commands.findLastIndex(command => command.key === key)))
})

test.prop([commands])("what's shown is the state with what's pending applied in order, and a command the transition refuses shows nothing", commands => {
  const queue = queueOf(commands)
  const cautious = (state: Counters, command: Add): Decision<Counters> =>
    command.amount > 4 ? { refused: "Too much at once" } : adding(state, command)
  const expected = commands
    .map((command, id) => ({ ...command, id }))
    .filter(({ key, id, amount }) => commands.findLastIndex(command => command.key === key) === id && amount <= 4)
    .reduce(added, {} as Counters)
  expect(overlaid(queue, cautious)).toEqual(expected)
  const empty = emptyQueue()
  expect(overlaid(empty, cautious)).toBe(empty.state)
})

test.prop([commands, commands])("an answer taken twice, or after a later one, changes nothing", (first, second) => {
  let decided: Decided<Counters> = { state: {}, v: 1, proposers: {} }
  let queue = queueOf(first)
  const early = decide(decided, "me", toSend(queue), adding, { pending: 99, bytes: 256 })
  decided = early.decided
  queue = second.reduce((queue, { key, counter, amount }, id) => propose(queue, key, { id: 100 + id, counter, amount }), queue)
  const late = decide(decided, "me", toSend(queue), adding, { pending: 99, bytes: 256 })

  const once = taken(queue, early.answer)
  expect(taken(once, early.answer)).toBe(once)
  const both = taken(taken(queue, early.answer), late.answer)
  expect(taken(both, early.answer)).toBe(both)
  // And the same whichever came first
  expect(taken(taken(queue, late.answer), early.answer)).toEqual(both)
})

test.prop([commands])("a request decided twice is decided once: the second changes nothing stored and gives the same answer", commands => {
  const stored: Decided<Counters> = { state: {}, v: 1, proposers: {} }
  const sent = toSend(queueOf(commands))
  const transition = (state: Counters, command: Add): Decision<Counters> =>
    command.amount > 4 ? { refused: "Too much at once" } : adding(state, command)
  const limits = { pending: 99, bytes: 256 }
  const first = decide(stored, "me", sent, transition, limits)
  const second = decide(first.decided, "me", sent, transition, limits)
  expect(second.decided).toBe(first.decided)
  expect(second.accepted).toEqual([])
  expect(second.answer).toEqual(first.answer)
  expect(first.accepted.length + Object.keys(first.answer.refused!).length).toBe(sent.proposals.length)
})

test.prop([fc.array(fc.record({ acked: fc.nat({ max: 50 }), ns: fc.array(fc.nat({ max: 50 }), { maxLength: 12 }), text: fc.string({ maxLength: 400 }) }), { maxLength: 30 })])(
  "whatever a proposer sends, the decider stores for it one number and at most `pending` reasons, and nothing of the proposer's choosing",
  requests => {
    let decided: Decided<string[]> = { state: [], v: 1, proposers: {} }
    const limits = { pending: 3, bytes: 64 }
    for (const { acked, ns, text } of requests) {
      ({ decided } = decide(decided, "me", { as: "me", acked, proposals: ns.map(n => ({ n, command: text })) }, () => ({ refused: "No" }), limits))
      expect(Object.keys(decided.proposers ?? {})).toEqual(Object.keys(decided.proposers ?? {}).filter(by => by === "me"))
      const { through, refused } = decided.proposers?.me ?? { through: 0, refused: {} }
      expect(Object.keys(refused).length).toBeLessThanOrEqual(limits.pending)
      expect(JSON.stringify(decided).length).toBeLessThan(200)
      expect(through).toBeLessThanOrEqual(50)
    }
  }
)

//#endregion

//#region Cases by name

const limits = { pending: 8, bytes: 256 }

test.prop([fc.array(fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("edit" as const), keys: fc.uniqueArray(key, { minLength: 1, maxLength: 3 }), amount: fc.integer({ min: 1, max: 6 }) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constantFrom("send" as const, "answer" as const, "lose" as const) }) }
), { maxLength: 30 })], { numRuns: 400 })(
  "an edit is replaced exactly when newer commands take the place of every command it proposed before they're decided, refused where the decider refused one, and otherwise accepted, whatever order that happens in",
  steps => {
    let decided: Decided<Counters> = { state: {}, v: 1, proposers: {} }
    let queue = emptyQueue("me")
    // Each edit, what became of each command it proposed by its key, and what its outcome says
    const edits: { ids: Map<string, number>, fates: Map<string, "waiting" | "replaced" | "accepted" | "refused">, outcomeOf: (now: Queue<Counters, Add>) => Outcome | undefined, heard?: Outcome }[] = []
    // Answers not yet heard, oldest first
    const flight: Answer<Counters>[] = []
    let id = 0
    const run = (step: (typeof steps)[number]) => {
      if (step.kind === "edit") {
        const before = queue
        const ids = new Map(step.keys.map(key => [key, id++]))
        for (const [key, id] of ids)
          queue = propose(queue, key, { id, counter: "x", amount: step.amount })
        for (const { fates } of edits)
          for (const key of step.keys)
            if (fates.get(key) === "waiting")
              fates.set(key, "replaced")
        edits.push({ ids, fates: new Map(step.keys.map(key => [key, "waiting"])), outcomeOf: policy.outcome(before, queue) })
      }
      else if (step.kind === "send") {
        const { decided: next, answer } = decide(decided, "me", toSend(queue), bounded, limits)
        decided = next
        flight.push(answer)
      }
      else if (flight.length) {
        const answer = flight.shift()!
        if (step.kind === "answer") {
          queue = taken(queue, answer)
          for (const { ids, fates } of edits)
            for (const [key, fate] of fates)
              if (fate === "waiting" && queue.pending[key]?.command.id !== ids.get(key))
                fates.set(key, queue.refused[key]?.command.id === ids.get(key) ? "refused" : "accepted")
        }
      }
      for (const edit of edits.filter(edit => !edit.heard)) {
        const fates = [...edit.fates.values()]
        const expected = fates.includes("waiting") ? undefined
          : fates.includes("refused") ? { kind: "refused", reason: "Past the bound" }
          : { kind: fates.every(fate => fate === "replaced") ? "replaced" : "accepted" }
        edit.heard = edit.outcomeOf(queue)
        expect(edit.heard).toEqual(expected)
      }
    }
    steps.forEach(run)
    flight.length = 0
    while (Object.keys(queue.pending).length) {
      run({ kind: "send" })
      run({ kind: "answer" })
    }
    expect(edits.every(edit => edit.heard)).toBe(true)
  }
)

test("a retried proposal isn't applied twice, and one whose answer was lost still hears its outcome", () => {
  let decided: Decided<Counters> = { state: {}, v: 1, proposers: {} }
  let queue = propose(propose(emptyQueue("me"), "a", { id: 0, counter: "x", amount: 6 }), "b", { id: 1, counter: "x", amount: 6 })
  // Decided, and the answer lost
  ;({ decided } = decide(decided, "me", toSend(queue), bounded, limits))
  expect(decided.state).toEqual({ x: 6 })
  // Sent again: nothing is applied, and the answer still says what became of each
  const again = decide(decided, "me", toSend(queue), bounded, limits)
  expect(again.accepted).toEqual([])
  expect(again.decided).toBe(decided)
  queue = taken(queue, again.answer)
  expect(queue.pending).toEqual({})
  expect(queue.state).toEqual({ x: 6 })
  expect(queue.refused).toEqual({ b: { command: { id: 1, counter: "x", amount: 6 }, reason: "Past the bound" } })
  // Once the proposer has taken it, the decider forgets the reason
  ;({ decided } = decide(decided, "me", toSend(queue), bounded, limits))
  expect(decided.proposers?.me).toEqual({ through: 2, refused: {} })
})

test("a refusal of a command since replaced under its key restores nothing: the newer one stays pending and shown", () => {
  let decided: Decided<Counters> = { state: {}, v: 1, proposers: {} }
  let queue = propose(emptyQueue("me"), "a", { id: 0, counter: "x", amount: 6 })
  const refusing = decide(decided, "me", toSend(queue), () => ({ refused: "Not now" }), limits)
  // Edited before the refusal arrives
  queue = propose(queue, "a", { id: 1, counter: "x", amount: 2 })
  queue = taken(queue, refusing.answer)
  expect(queue.refused).toEqual({})
  expect(overlaid(queue, adding)).toEqual({ x: 2 })
  ;({ decided } = decide(refusing.decided, "me", toSend(queue), adding, limits))
  expect(decided.state).toEqual({ x: 2 })
})

test("an edit both of whose commands were replaced is replaced, though the newer of one is decided before the other is replaced", () => {
  let decided: Decided<Counters> = { state: {}, v: 1, proposers: {} }
  const both = propose(propose(emptyQueue("me"), "a", { id: 0, counter: "x", amount: 1 }), "b", { id: 1, counter: "x", amount: 1 })
  const outcome = policy.outcome(emptyQueue("me"), both)
  let queue = both
  const first = decide(decided, "me", toSend(queue), adding, limits)
  queue = propose(queue, "a", { id: 2, counter: "x", amount: 1 })
  expect(outcome(queue)).toBeUndefined()
  const second = decide(first.decided, "me", toSend(queue), adding, limits)
  queue = propose(queue, "b", { id: 3, counter: "x", amount: 1 })
  queue = taken(taken(queue, first.answer), second.answer)
  // The newer command under "a" is decided, and the one under "b" pending
  expect(Object.keys(queue.pending)).toEqual(["b"])
  expect(outcome(queue)).toEqual({ kind: "replaced" })
  decided = second.decided
  expect(decided.state).toEqual({ x: 3 })
})

test("a proposal made as one principal is never decided as another", () => {
  let decided: Decided<Counters> = { state: {}, v: 1, proposers: {} }
  let queue = propose(emptyQueue("old"), "a", { id: 0, counter: "x", amount: 1 })
  // The connection is now someone else's: the request decides nothing, and its answer says who
  const { answer, accepted, decided: unchanged } = decide(decided, "new", toSend(queue), adding, limits)
  expect(accepted).toEqual([])
  expect(unchanged).toBe(decided)
  queue = taken(queue, answer)
  expect(queue.as).toBe("new")
  expect(queue.pending).toEqual({})
  // What's proposed from here on is the new principal's, numbered on
  queue = propose(queue, "a", { id: 1, counter: "x", amount: 2 })
  ;({ decided } = decide(decided, "new", toSend(queue), adding, limits))
  expect(decided.state).toEqual({ x: 2 })
})

test.prop([commands, commands])("a queue that starts over under a principal the decider knows is told so before anything is decided, and loses nothing", (before, after) => {
  let decided: Decided<Counters> = { state: {}, v: 1, proposers: {} }
  const wide = { pending: 99, bytes: 256 }
  ;({ decided } = decide(decided, "me", toSend(queueOf(before)), adding, wide))
  const old = decided.state
  // Its storage is lost, and it numbers from 1 again: were that taken at its word, what it proposes would be ignored as decided
  let queue = after.reduce((queue, { key, counter, amount }, id) => propose(queue, key, { id, counter, amount }), emptyQueue())
  const first = decide(decided, "me", toSend(queue), adding, wide)
  expect(first.accepted).toEqual([])
  expect(first.decided).toBe(decided)
  queue = taken(queue, first.answer)
  expect(queue.as).toBe("me")
  for (const { n } of Object.values(queue.pending))
    expect(n).toBeGreaterThan(decided.proposers?.me?.through ?? 0)
  const second = decide(decided, "me", toSend(queue), adding, wide)
  expect(second.accepted.length).toBe(Object.keys(queue.pending).length)
  expect(second.decided.state).toEqual(overlaid({ ...queue, state: old }, adding))
  expect(taken(queue, second.answer).pending).toEqual({})
})

test("a decider that starts over is sent everything still pending, and its state is taken though it's younger", () => {
  let decided: Decided<Counters> = { state: {}, v: 1_000, proposers: {} }
  let queue = propose(emptyQueue("me"), "a", { id: 0, counter: "x", amount: 1 })
  const before = decide(decided, "me", toSend(queue), adding, limits)
  queue = propose(taken(queue, before.answer), "b", { id: 1, counter: "y", amount: 1 })
  // Storage lost: the new one's version begins at its clock, past anything the old one said
  decided = { state: {}, v: 2_000, proposers: {} }
  const after = decide(decided, "me", toSend(queue), adding, limits)
  queue = taken(queue, after.answer)
  expect(queue.state).toEqual({ y: 1 })
  expect(queue.pending).toEqual({})
})

test("a command over the size limit is refused unseen, and more than the limit of proposals wait for a later request", () => {
  let decided: Decided<Counters> = { state: {}, v: 1, proposers: {} }
  let queue = emptyQueue("me")
  for (const [id, key] of ["a", "b", "c"].entries())
    queue = propose(queue, key, { id, counter: id === 1 ? "x".repeat(300) : "x", amount: 1 })
  const seen: number[] = []
  const noting = (state: Counters, command: Add) => (seen.push(command.id), adding(state, command))
  const tight = { pending: 2, bytes: 256 }
  const first = decide(decided, "me", toSend(queue), noting, tight)
  expect(seen).toEqual([0])
  expect(first.answer.through).toBe(2)
  queue = taken(queue, first.answer)
  expect(queue.refused.b.reason).toBe("Too large")
  const second = decide(first.decided, "me", toSend(queue), noting, tight)
  expect(seen).toEqual([0, 2])
  expect(taken(queue, second.answer).pending).toEqual({})
})

test("a command the transition throws on, as one that isn't a command, is refused with why, and changes nothing", () => {
  const queue = propose(emptyQueue("me"), "a", { id: 1, counter: "x", amount: 1 })
  const { decided, answer, accepted } = decide({ state: {}, v: 1 }, "me", toSend(queue), () => { throw new TypeError("Not a command") }, limits)
  expect(accepted).toEqual([])
  expect(decided.state).toEqual({})
  expect(answer.refused).toEqual({ 1: "Not a command" })
})

test("what isn't a request is a TypeError, and decides nothing", () => {
  const decided: Decided<Counters> = { state: {}, v: 1, proposers: {} }
  for (const sent of [null, {}, { acked: -1, proposals: [] }, { acked: 0, proposals: [{ n: "1" }] }, { acked: 0, proposals: [null] }, { acked: 0.5, proposals: [] }])
    expect(() => decide(decided, "me", sent as never, adding, limits)).toThrow(TypeError)
})

test("a refused key proposed again and taken holds no refusal: a new proposal of a key clears what was refused of it", () => {
  let decided: Decided<Counters> = { state: {}, v: 1, proposers: {} }
  let queue = emptyQueue("me")
  queue = propose(queue, "a", { id: 1, counter: "x", amount: BOUND + 1 })
  let decision = decide(decided, "me", toSend(queue), bounded, limits)
  decided = decision.decided
  queue = taken(queue, decision.answer)
  expect(Object.keys(queue.refused)).toEqual(["a"])
  queue = propose(queue, "a", { id: 2, counter: "x", amount: 1 })
  expect(queue.refused).toEqual({})
  decision = decide(decided, "me", toSend(queue), bounded, limits)
  queue = taken(queue, decision.answer)
  expect(queue.refused).toEqual({})
})

test.prop([fc.boolean()])("an answer older than the state a queue holds never takes it back, as a late answer after a newer broadcast", isLateFirst => {
  let decided: Decided<Counters> = { state: {}, v: 1, proposers: {} }
  let queue = emptyQueue("me")
  queue = propose(queue, "a", { id: 1, counter: "x", amount: 1 })
  const mine = decide(decided, "me", toSend(queue), adding, limits)
  decided = mine.decided
  // Someone else's change, told to everyone
  const theirs = decide(decided, "other", { as: "other", acked: 0, proposals: [{ n: 1, command: { id: 2, counter: "y", amount: 1 } }] }, adding, limits)
  decided = theirs.decided
  const told: Answer<Counters> = { state: decided.state, v: decided.v }
  queue = isLateFirst ? taken(taken(queue, mine.answer), told) : taken(taken(queue, told), mine.answer)
  expect(queue).toMatchObject({ state: decided.state, v: decided.v, pending: {} })
})

test("what's pending is shown as its proposer: the transition is told who that is", () => {
  const queue = propose(emptyQueue("me"), "a", { id: 1, counter: "x", amount: 1 })
  const asWho = (state: Counters, _: Add, by: string) => ({ state: { ...state, [by]: 1 } })
  expect(overlaid(queue, asWho)).toEqual({ me: 1 })
})

test("a new queue is its state alone, and a new decider its state and version: what's proposed of them is numbered from 1 and decided", () => {
  const queue = propose({ state: {} as Counters, as: "me" }, "a", { id: 1, counter: "x", amount: 1 })
  expect(toSend(queue)).toEqual({ as: "me", acked: 0, proposals: [{ n: 1, command: { id: 1, counter: "x", amount: 1 } }] })
  const { decided, answer } = decide({ state: {}, v: 1 }, "me", toSend(queue), adding, LIMITS)
  expect(decided).toMatchObject({ state: { x: 1 }, proposers: { me: { through: 1, refused: {} } } })
  expect(taken(queue, answer)).toMatchObject({ state: { x: 1 }, pending: {}, refused: {} })
})

//#endregion

test("a refusal stays with the edit while another part is pending, even after the refused key is edited again", () => {
  const before = emptyQueue("me")
  const command = { id: 0, counter: "x", amount: 1 }
  const both = propose(propose(before, "a", command), "b", command)
  const outcome = policy.outcome(before, both)
  const partial = taken(both, { as: "me", state: {}, v: 1, through: 1, refused: { 1: "Full" } })
  expect(outcome(partial)).toBeUndefined()
  const again = propose(partial, "a", command)
  expect(outcome(again)).toBeUndefined()
  expect(outcome(propose(again, "b", { ...command, amount: 2 }))).toEqual({ kind: "refused", reason: "Full" })
})

test("repeating an identical pending command shares its eventual refusal", () => {
  const before = emptyQueue("me")
  const command = { id: 0, counter: "x", amount: 1 }
  const after = propose(before, "a", command)
  const outcome = policy.outcome(before, after)
  const again = propose(after, "a", command)
  expect(outcome(again)).toBeUndefined()
  expect(outcome(taken(again, { as: "me", state: {}, v: 1, through: again.n, refused: { [again.n]: "Full" } }))).toEqual({ kind: "refused", reason: "Full" })
})
