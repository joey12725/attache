import type { FixtureBoard, World } from "./world.ts"
import type { TaskSnapshot, PersonalBoard } from "../work/tasks.ts"
import type { LibraryPort, LibraryResult, MediaSearch } from "../work/library.ts"
import type { MailReader } from "../adapters/mail.ts"
import { key, minute, requireThat } from "../core/util.ts"
export function fixtureTasks(board: FixtureBoard): PersonalBoard {
  const rows = (): TaskSnapshot[] =>
    board.items().map(({ issue, projection: p }) => ({
      key: issue.key,
      id: issue.id,
      title: p.excerpt,
      dueDate: null,
      state: p.state === "done" ? "done" : p.state === "cancelled" ? "cancelled" : "open",
      assignee: p.assignee,
      managed: issue.request,
      projection: { revision: issue.revision, version: issue.version },
      url: issue.url,
      version: issue.version,
    }))
  return {
    openTasks: async () => rows(),
    task: async (code) => {
      const found = rows().find((x) => x.key === code)
      requireThat(found, "missing-capability")
      return found
    },
    commit: async () => requireThat(false, "auth"),
    reconcile: async () => "absent",
  }
}
export function fixtureLibraries(world: World) {
  const port = (kind: string): LibraryPort => {
    const target = (q: MediaSearch) => kind + "." + key(q)
    return {
      inspect: async (q) =>
        world.db.get<LibraryResult>("library", target(q)) ?? {
          ref: key(q),
          target: target(q),
          state: "missing",
        },
      commit: async (id, op) => {
        world.db.add("library", op.target, { ref: id, target: op.target, state: "queued" })
      },
      reconcile: async (id, op) =>
        world.db.get<LibraryResult>("library", op.target)?.ref === id
          ? { key: id, target: op.target, state: "accepted", at: world.db.clock.now(), ref: id }
          : "absent",
    }
  }
  return new Map([
    ["books", port("books")],
    ["seerr", port("seerr")],
  ])
}

export function fixtureMail(world: World): MailReader {
  world.db.add("fixture", "sample-inbox", world.db.clock.now())
  const now = world.db.get<number>("fixture", "sample-inbox")!
  const mail = { personal: "one", work: "two" }
  const examples = [
    {
      account: "personal",
      id: "event",
      at: now - 19 * minute,
      sender: "Cedar Hall",
      subject: "Book festival doors",
      unread: true,
      text: "Doors open at six. Your two seats are in the west gallery. Come to the garden entrance.",
    },
    {
      account: "work",
      id: "booth",
      at: now - 175 * minute,
      sender: "Courtyard Press",
      subject: "Book festival table",
      unread: false,
      text: "Our print table is in the courtyard, near the café. We’ll have the last few copies of the winter anthology.",
    },
    {
      account: "personal",
      id: "print",
      at: now - 24 * 60 * minute,
      sender: "Courtyard Press",
      subject: "Your print order",
      unread: false,
      text: "Your poster is ready at the front desk. Bring the order slip when you come in.",
    },
  ].map((m) => ({ ...m, thread: m.id, binding: key("sample", m.account) }))
  return {
    accounts: { mail, messageBody: true },
    mail: async (account, query, signal) => {
      signal.throwIfAborted()
      const term = query
        .replace(/ -in:drafts.*$/, "")
        .replace(/^in:inbox /, "")
        .replace(/^(?:from|subject):/, "")
        .replace(/"/g, "")
        .toLowerCase()
      return examples
        .filter(
          (m) =>
            m.account === account &&
            (query.startsWith("in:inbox ") && !query.includes("-in:drafts")
              ? !query.includes("is:unread") || m.unread
              : (query.startsWith("from:")
                  ? m.sender
                  : query.startsWith("subject:")
                    ? m.subject
                    : m.sender + " " + m.subject + " " + m.text
                )
                  .toLowerCase()
                  .includes(term)),
        )
        .map(({ text: _body, ...row }) => row)
    },
    message: async (row, signal) => {
      signal.throwIfAborted()
      return examples.find(
        (m) =>
          m.account === row.account &&
          m.thread === row.thread &&
          m.binding === row.binding &&
          m.id === row.id &&
          m.at === row.at,
      )?.text
    },
  }
}

import { Lists, type CheckedList } from "../work/list-source.ts"
import type { Store } from "../core/store.ts"

export function fixtureLists(world: World, store: Store) {
  const target = key("fixture", "grocery"),
    db = world.db
  const rows = [
    { id: "a", label: "Limes", done: false },
    { id: "b", label: "Bread", done: true },
    { id: "c", label: "Oats", done: false },
  ]
  db.add(
    "fixture",
    "grocery",
    rows.map((r) => ({ ...r, version: key(target, r) })),
  )
  const current = () => db.get<CheckedList["rows"]>("fixture", "grocery")!
  const port = new Lists(store, {
    bound: (name) => name === "grocery",
    read: async (_name, signal) => {
      signal.throwIfAborted()
      return { target, rows: current() }
    },
    write: async (id, change, signal, guards) => {
      await guards.beforeDispatch(signal)
      requireThat(guards.eligible(), "expired")
      const items = current()
      if (change.change === "done") {
        const row = items.find((x) => x.id === change.item)
        requireThat(row?.version === change.version, "conflict")
        row.done = true
        row.version = key(target, row)
      } else
        items.push({
          id: key("item", id),
          label: change.label,
          done: false,
          createdBy: id,
          version: key(target, id),
        })
      db.put("fixture", "grocery", items)
    },
  })
  return {
    port,
    version: (name: string) => (port.bound(name) ? key("fixture-list", name, current()) : undefined),
  }
}
