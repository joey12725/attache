import type { Capability } from "../core/types.ts"
import type { Operation, Proof } from "../work/authority.ts"

// Keep local scope out of JSON sent to providers and stored by the tool logger.
// Only the operation already verified by Authority can supply this information.
const scope = Symbol("receipt scope")
type Scope = { target: string; direction?: "on" | "off"; completedTask?: string }
export type VerifiedAction = {
  capability: Capability
  action: string
  state: Proof["state"]
  [scope]?: Scope
}
export function verifiedAction(op: Operation, state: Proof["state"]): VerifiedAction {
  const value = op.args.power ?? op.args.enabled ?? op.args.state ?? op.args.on
  const direction =
    value === true || value === "on" || op.action === "enable" || op.action === "turn-on"
      ? "on"
      : value === false || value === "off" || op.action === "disable" || op.action === "turn-off"
        ? "off"
        : undefined
  const completedTask =
    op.capability === "internal-write" &&
    op.action === "plane" &&
    op.args.state === "done" &&
    typeof op.args.key === "string"
      ? normalize(op.args.key)
      : undefined
  return {
    capability: op.capability,
    action: op.action,
    state,
    [scope]: { target: normalize(op.target).replace(/[_./-]/g, " "), direction, completedTask },
  }
}
type Rule = {
  verbs: string
  actions: string[]
  capabilities: Capability[]
  terminal?: boolean
  submission?: boolean
}
const rules: Rule[] = [
  {
    verbs: "sent|resent|forwarded|texted|emailed|messaged|invited|reached out|contacted|notified",
    actions: ["send", "message", "invite", "forward", "contact", "email", "text", "notify"],
    capabilities: ["communicate"],
  },
  {
    verbs: "posted|published|made public",
    actions: ["post", "publish"],
    capabilities: ["publish", "communicate"],
  },
  {
    verbs: "paid|purchased|bought|ordered|placed the order|charged|transferred",
    actions: ["purchase", "order", "pay", "charge", "transfer", "checkout"],
    capabilities: ["spend"],
  },
  {
    verbs: "booked|reserved",
    actions: ["book", "reserve", "reservation"],
    capabilities: ["spend", "communicate", "internal-write"],
  },
  {
    verbs: "scheduled|set a reminder|set an alarm",
    actions: ["schedule", "calendar", "calendar-inferred", "alarm", "timer", "reminder"],
    capabilities: ["internal-write", "device"],
  },
  {
    verbs: "moved|rescheduled|postponed|rebooked",
    actions: ["calendar-move"],
    capabilities: ["internal-write"],
  },
  { verbs: "archived", actions: ["archive"], capabilities: ["internal-write"] },
  { verbs: "starred|flagged", actions: ["star", "flag"], capabilities: ["internal-write"] },
  { verbs: "unsubscribed", actions: ["unsubscribe"], capabilities: ["internal-write"] },
  { verbs: "muted", actions: ["mute"], capabilities: ["internal-write", "device"] },
  {
    verbs: "deleted|removed|canceled|cancelled",
    actions: ["delete", "cancel", "remove", "retire"],
    capabilities: ["delete", "internal-write", "device"],
  },
  {
    verbs: "delivered",
    actions: ["send", "deliver", "recover", "redeliver", "message"],
    capabilities: ["communicate", "internal-write"],
    terminal: true,
  },
  { verbs: "printed", actions: ["print"], capabilities: ["device"], terminal: true },
  { verbs: "restarted", actions: ["restart"], capabilities: ["internal-write", "device"] },
  {
    verbs: "submitted|dispatched|queued",
    actions: ["print", "submit", "queue", "dispatch", "media-add", "request", "send", "order"],
    capabilities: ["communicate", "spend", "internal-write", "device"],
    submission: true,
  },
  {
    verbs: "printed out|finished|completed",
    actions: ["finish", "print", "complete", "prepare", "recover", "transcribe"],
    capabilities: ["internal-write", "device"],
    terminal: true,
  },
  {
    verbs: "connected|authenticated|linked|logged in",
    actions: ["connect", "bind", "login", "authenticate"],
    capabilities: ["internal-write", "device"],
  },
  {
    verbs: "saved|created|filed|logged|added|prepared|transcribed",
    actions: [
      "remember",
      "save",
      "prepare",
      "file",
      "create",
      "calendar",
      "calendar-inferred",
      "plane",
      "media-add",
      "log",
      "transcribe",
      "add",
    ],
    capabilities: ["internal-write"],
  },
  {
    verbs: "pushed|attached|uploaded|shared",
    actions: ["attach", "upload", "share", "push"],
    capabilities: ["internal-write", "disclose", "publish", "communicate"],
  },
  {
    verbs: "updated|changed|set|applied|adjusted",
    actions: [
      "apply",
      "update",
      "light",
      "scene",
      "volume",
      "set",
      "alarm",
      "timer",
      "display",
      "adjust",
      "change",
    ],
    capabilities: ["internal-write", "device"],
  },
  {
    verbs: "activated|disabled|enabled|turned|switched",
    actions: [
      "apply",
      "light",
      "scene",
      "display",
      "turn",
      "turn-on",
      "turn-off",
      "activate",
      "enable",
      "disable",
      "switch",
    ],
    capabilities: ["internal-write", "device"],
  },
  {
    verbs: "restored|recovered|retried",
    actions: ["recover", "restore", "retry"],
    capabilities: ["internal-write", "device"],
  },
  {
    verbs: "started",
    actions: ["play", "print", "resume", "start", "tv", "vc", "timer"],
    capabilities: ["device"],
  },
  { verbs: "resumed|played", actions: ["play", "resume", "start", "tv", "vc"], capabilities: ["device"] },
  { verbs: "paused", actions: ["pause"], capabilities: ["device"] },
  { verbs: "stopped", actions: ["stop", "cancel"], capabilities: ["device"] },
]
const verbs = rules
  .flatMap((r) => r.verbs.split("|"))
  .sort((a, b) => b.length - a.length)
  .join("|")
const byVerb = new Map(rules.flatMap((r) => r.verbs.split("|").map((v) => [v, r] as const)))
const passiveSubject =
  "(?:(?:the|your|our) (?:[\\w'-]+ ){0,3}(?:message|email|reminder|request|print|job|file|order|report|payment|appointment|reservation|alarm|event|time slot|calendar entry|booking|session|meeting|music|playlist|song|video|lights?|printer|speaker|tv|ticket|service|page|calendar|invitation|transfer|thread|task|issue|conversation)|it|they)"
const statement = new RegExp(
  "(?:\\b(?:i|we)(?:'ve| have)? (?:went ahead and |took care of |just |already |successfully |also |now )*|(?:^|[.!?\\n]\\s*)(?:successfully |just )?|\\b(" +
    passiveSubject +
    ")(?:'s|'re| is| was| are| were| has been| have been) (?:now |already |successfully )*)(" +
    verbs +
    ")\\b",
  "gi",
)
const continuation = new RegExp(
  "(?:,\\s*(?:and |then )?|\\s+(?:and |then |and then |also ))(?:also |successfully )?(" + verbs + ")\\b",
  "gi",
)
const promise =
  /\b(?:i(?:'ll| will)|i(?:'m| am) (?:going to|already)|we(?:'ll| will)) (?:keep (?:an eye|watch|checking|monitoring|you posted)|monitor|watch for|check (?:back|again|in on)|follow up|alert you|ping you|circle back|notify you|let you know|set a reminder|remind you|try again|retry|schedule|reschedule|postpone|move|archive|star|mark (?:it|that|the|your)|send|book|order|post|change|restart|start|resume|turn (?:on|off)|play|push|submit|dispatch|apply|set up|save|update|queue|print|publish|connect|deliver|forward|flag|reach out|pay|extend|cancel)\b/i
function normalize(text: string) {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u200b-\u200f\u2060\ufeff]/g, "")
    .replaceAll("’", "'")
    .replace(/\*\*|__|~~/g, "")
    .replace(/[ \t]+/g, " ")
    .trim()
}
const rooms =
  /\b(?:(?:living|dining|guest|family|game|laundry|media) room|kitchen|bedroom|studio|office|nursery|garage|hallway|bathroom|patio|basement|porch|upstairs|downstairs)\b/g
const objects: [RegExp, string[]][] = [
  [/\b(?:printer|print(?:ing)?|3d print|filament)\b/, ["print", "cancel", "pause", "stop"]],
  [
    /\b(?:music|audio|playback|song|soundtrack|album|playlist|video|podcast)\b/,
    ["play", "resume", "start", "pause", "stop", "tv", "vc", "volume"],
  ],
  [/\b(?:lights?|lamps?|bulbs?)\b/, ["light", "turn", "turn-on", "turn-off", "scene", "switch"]],
  [/\breminder\b/, ["reminder", "schedule"]],
  [/\balarm\b/, ["alarm"]],
  [/\btimer\b/, ["timer"]],
  [
    /\b(?:calendar|appointment|meeting|event)\b/,
    ["calendar", "calendar-move", "calendar-inferred", "schedule"],
  ],
]
function matchesScope(verb: string, claim: string, v: VerifiedAction) {
  const local = v[scope]
  if (
    /^(?:started|played|resumed|paused|stopped|turned|switched|scheduled|moved|rescheduled|postponed|rebooked|added|created|set|set an alarm|set a reminder|adjusted|changed|queued|submitted)$/.test(
      verb,
    )
  ) {
    for (const [pattern, actions] of objects)
      if (pattern.test(claim) && !actions.includes(v.action)) return false
  }
  if (
    v.action === "calendar-move" &&
    /\b(?:files?|folders?|archive|trash|spam|messages?|email|mail|books?|tickets?|alarms?|reminders?|tasks?|issues?)\b/.test(
      claim,
    )
  )
    return false
  if (!local) return true
  if (v.capability === "device") {
    for (const room of claim.matchAll(rooms)) if (!local.target.includes(room[0])) return false
    if (/\b(?:tv|television)\b/.test(claim) && !/\b(?:tv|television)\b/.test(local.target)) return false
    if (/\bspeakers?\b/.test(claim) && !/\bspeakers?\b/.test(local.target)) return false
  }
  if (/^(?:turned|switched|enabled|disabled)$/.test(verb)) {
    const direction =
      verb === "enabled" ? "on" : verb === "disabled" ? "off" : claim.match(/\b(on|off)\b/)?.[1]
    if (direction && direction !== local.direction) return false
  }
  if (v.capability === "communicate") {
    const recipient =
      claim.match(/\bto @?([\p{L}\d.'_+-]+(?:@[\w.-]+)?)/u)?.[1] ??
      claim.match(
        /\b(?:sent|texted|emailed|messaged|invited|contacted|notified) @?([\p{L}\d.'_+-]+(?:@[\w.-]+)?)/u,
      )?.[1]
    const name = recipient?.replace(/\.$/, "")
    if (
      name &&
      !/^(?:the|a|an|that|you|him|her|them|it|your|us|my|our|by|via|successfully|now|today|yesterday)$/.test(
        name,
      ) &&
      !(" " + local.target + " ").includes(" " + name.replace(/[._-]/g, " ") + " ")
    )
      return false
  }
  return true
}
function backed(verb: string, claim: string, receipts: VerifiedAction[]) {
  const r = byVerb.get(verb)
  return (
    r &&
    receipts.some(
      (v) =>
        r.actions.includes(v.action) &&
        r.capabilities.includes(v.capability) &&
        (v.state === "complete" ||
          v.state === "delivered" ||
          (!r.terminal && (v.state === "applied" || (r.submission && v.state === "accepted")))) &&
        matchesScope(verb, claim, v),
    )
  )
}
function hasTaskProof(claim: string, receipts: VerifiedAction[]) {
  if (/\b(?:read|unread|paid|email|message|thread|mail|bill|invoice)\b/.test(claim)) return false
  const codes = Array.from(claim.matchAll(/\b[a-z][a-z0-9_]{0,31}-[1-9]\d{0,9}\b/g), (m) => m[0])
  const verified = receipts.flatMap((r) =>
    r[scope]?.completedTask && ["applied", "complete"].includes(r.state) ? [r[scope]!.completedTask!] : [],
  )
  return codes.length
    ? codes.every((value) => verified.includes(value))
    : verified.length === 1 && /\b(?:task|issue|it|that)\b/.test(claim)
}
const marked =
  /(?:\b(?:i|we)(?:'ve| have)? (?:just |also |already )?|\b(?:and|then) |(?:^|[.!?\n]\s*))marked [^.!?\n]{0,140}?\b(?:read|unread|done|complete|completed|paid|resolved)\b|\b(?:it|(?:the|your) (?:task|issue|email|message)|[a-z][\w]{0,31}-[1-9]\d{0,9})(?:'s| is| was| has been) (?:now )?marked (?:as )?(?:read|unread|done|completed?)\b|\b(?:i|we)(?:'ve| have)? (?:just |also |already )?closed (?:the |your )?(?:(?:task|issue) (?:[a-z][\w]{0,31}-[1-9]\d{0,9})|task|issue|[a-z][\w]{0,31}-[1-9]\d{0,9})\b/g

export function unsupportedAction(text: string, receipts: VerifiedAction[], drafting: boolean) {
  const v = normalize(text)
  if (!drafting && promise.test(v)) return true
  // These phrasings describe changes to an outside system. A nearby read,
  // draft, submission or unrelated write cannot substantiate them.
  if (
    /\b(?:i|we)(?:'ve| have)? (?:just |also |already )?(?:put|penciled|pencilled|blocked) [^.!?\n]{0,150}?\b(?:on|in|into|off) (?:the |my |your |our |\w+'s )?calendars?\b|\b(?:it|that|the (?:appointment|event|meeting))(?:'s| is) (?:now )?on (?:the |my |your |our |\w+'s )?calendar\b/.test(
      v,
    ) &&
    !backed("scheduled", "calendar", receipts)
  )
    return true
  for (const hit of v.matchAll(marked)) if (!hasTaskProof(hit[0], receipts)) return true
  if (
    /(?:^|[.!?\n]\s*)(?:done|all set|confirmed|taken care of|reminder set|alarm set)(?=\s*(?:[.!,—–-]|$))|\b(?:it's|it is) (?:done|confirmed)\b/.test(
      v,
    ) &&
    !receipts.some((r) => ["applied", "complete", "delivered"].includes(r.state))
  )
    return true
  if (
    /\b(?:your (?:print|job)|the (?:printer|print|job)|it)(?:'s| is) (?:now |already )?printing\b/.test(v) &&
    !backed("started", "print", receipts)
  )
    return true
  for (const hit of v.matchAll(statement)) {
    const verb = hit[2]
    // Avoid interpreting an instruction in a guide as an assertion.
    if (verb === "set" && !hit[1] && !/\b(?:i|we)(?:\b|\x27)/.test(hit[0])) continue
    const rest = v
      .slice(hit.index + hit[0].length)
      .split(/[!?\n;]|\.(?=\s|$)|\s+(?:(?:but|and) )?(?:i|we)\b/, 1)[0]
    const more = [...rest.matchAll(continuation)]
    if (!backed(verb, [hit[1], verb, rest.slice(0, more[0]?.index).trimStart()].join(" "), receipts))
      return true
    for (const [index, next] of more.entries()) {
      if (!backed(next[1], rest.slice(next.index, more[index + 1]?.index), receipts)) return true
    }
  }
  return false
}
