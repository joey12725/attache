import { exampleSite } from "./site.ts"
import type { importBindings } from "../ops/bindings.ts"
import { parseSite, type Site } from "../ops/site.ts"
import { assistantName } from "../core/names.ts"

export function exampleBindings(capture?: ReturnType<typeof importBindings>) {
  const base = exampleSite()
  const extra = [
    { id: "clock", role: "voice", environment: "private", project: "clock" },
    { id: "morning", role: "job", environment: "private", project: "reports" },
    { id: "calendar-delta", role: "source", environment: "private", project: "radar.calendar" },
    { id: "room-preferences", role: "source", environment: "private", project: "adjust.speaker" },
  ]
  const handles = {
    "memory.read": { path: "/runtime/attache", name: "MEMORY_AGENT_TOKEN" },
    provider: { path: "/runtime", name: "MODEL_PROXY_API_KEY" },
    plane: { path: "/runtime", name: "PLANE_API_KEY" },
    home: { path: "/runtime/attache", name: "HOMEASSISTANT_TOKEN" },
  }
  const files = {
    ...Object.fromEntries(Object.entries(base.secrets.files).filter(([id]) => !Object.hasOwn(handles, id))),
    ...Object.fromEntries(extra.map((d) => ["client." + d.id, "/unbound/" + d.id])),
  }
  return parseSite({
    ...base,
    settings: {
      ...base.settings,
      bindings: {
        ...base.settings.bindings,
        keystore: "https://vault.invalid",
        provider: "https://provider.invalid/v1",
        discord: "https://discord.invalid/api/v10",
        realtime: "https://realtime.invalid/v1",
      },
    },
    plane: { ...base.plane, ...capture?.plane },
    discord: { ...base.discord, ...capture?.discord },
    clients: [...base.clients, ...extra],
    roles: { morning: { target: "dm", role: "morning.deliver" } },
    voices: { clock: { surface: "clock", room: "Bedroom", shared: true, consent: false } },
    discordVoice: { channels: ["322"], consent: false, address: assistantName() },
    secrets: {
      files,
      infisical: { tokenFile: "/unbound/resolver", projectId: "unbound", environment: "production", handles },
    },
  })
}

// No installed identities, credentials or evidence. This composition illustrates
// how the optional bindings fit together and is always validated offline.
export function extendedSite(base: Site) {
  const pinned = base.settings.worker
  const extra: Site["clients"] = [
    { id: "builder", role: "worker", environment: pinned.device, project: pinned.project },
    ...[
      "wave.backup",
      "resolution",
      "resolution.check",
      "attention.calendar",
      "speaker.clock",
      "radar.studio",
      "radar.notes",
      "radar.interests",
      "radar.company",
      "radar.venues",
      "fresh.calendar",
      "fresh.list",
      "fresh.events",
      "itinerary." + base.accounts.calendars[0].name,
    ].map((project) => ({
      id: "source." + project,
      role: "source" as const,
      environment: "private",
      project,
    })),
    { id: "frames", role: "voice", environment: "private", project: "frames" },
    ...["desktop", "phone", "lens"].map((id) => ({
      id,
      role: "display" as const,
      environment: "private",
      project: id,
    })),
  ]
  const clients = [...base.clients.filter((c) => c.id !== "source" && c.id !== "morning"), ...extra]
  const files = { ...base.secrets.files }
  delete files["client.morning"]
  delete files["client.source"]
  for (const key of [
    "directions",
    "books",
    "seerr",
    "beeper",
    "herenow",
    "brave",
    "glasses",
    "hook.laundry",
    ...extra.map((c) => "client." + c.id),
  ]) {
    files[key] = "/unbound/" + key
  }
  const bindings = {
    ...base.settings.bindings,
    directions: "https://router.invalid",
    beeper: "https://chats.invalid",
    books: "https://books.invalid/agent",
    seerr: "https://films.invalid/api/v1",
    herenow: "https://here.now",
    brave: "https://api.search.brave.com",
    glasses: "https://glasses.invalid",
  }
  const contact = {
    label: "Casey Linden",
    person: "casey",
    chat: "casey-chat",
    account: "messages",
    peer: "their-id",
    self: "your-id",
    register: "neutral",
    held: true,
  }
  return parseSite({
    ...base,
    clients,
    settings: { ...base.settings, bindings },
    secrets: { ...base.secrets, files },
    t3: { ...base.t3, inputClient: "builder" },
    rooms: [
      {
        name: "Bedroom",
        lights: ["light.one", "light.two"],
        tv: "media_player.tv",
        player: "media_player.bedroom",
        playlist: "media-source://library/playlist",
        mixes: [{ name: "Evening walk", id: "media-source://library/evening" }],
        step: 0.05,
        dinner: "scene.dinner",
        listening: { music: "speaker:bedroom", dinner: "speaker:dinner", ceiling: 0.45 },
      },
    ],
    voices: { ...base.voices, frames: { surface: "glasses", shared: false, consent: false } },
    displays: {
      desktop: { kind: "desktop" },
      phone: { kind: "phone" },
      lens: { kind: "glasses", voice: "frames" },
    },
    voiceCalls: {
      frames: { firmware: "verify-on-device", identity: "personal-button" },
      clock: { firmware: "verify-on-device", identity: "attributed" },
    },
    peerContacts: [{ id: "peer", name: "Casey", activities: ["pickleball", "coffee"], held: true }],
    beeper: { casey: [contact.chat] },
    recipients: [contact],
    guests: { lens: "party_roster", contacts: [contact] },
    research: {
      pages: { owned: "example-owner-site", domains: ["https://example.org"] },
      web: { search: true, origins: ["https://example.org"] },
    },
    travel: {
      privateRouter: true,
      places: [{ label: "Riverside Studio", aliases: ["Studio"], lat: 14.31, lon: -25.071 }],
    },
    personal: {
      sources: [
        "balances",
        "transactions",
        "readiness",
        "sleep",
        "weight",
        "visits",
        "places",
        "listening",
        "weather",
      ],
      tracker: "person.example",
    },
    libraries: { books: { owner: "private-library" }, seerr: { user: 100 } },
    wave: { ownerHandle: "owner-voice", commitments: "confirmed_promises" },
    confirmations: {
      ownerHandle: "owner-voice",
      people: [
        {
          person: contact.person,
          handle: "casey-linden",
          threads: [
            { plugin: "beeper", channel: "chat.sms", thread: "beeper:casey-chat" },
            { plugin: "imap", channel: "email.imap", thread: "example-correspondence" },
          ],
        },
      ],
    },
    events: [
      {
        source: "laundry",
        kind: "state",
        subject: "sensor.washer",
        phrases: ["the washer finishes"],
        filter: { state: "finished" },
        notice: "The washer is done.",
      },
    ],
    hoursLens: "business_hours",
    printer: {
      target: "K2",
      camera: "camera.example",
      staging: "/unbound/print",
      status: "/unbound/status",
      filament: "/unbound/filament",
      cfs: "/unbound/cfs",
    },
    roles: {},
    daily: { morning: true, goodnight: "22:00" },
    reports: { ...base.reports, phoneSignIn: true, contactLens: "contact_candidates", health: true },
  })
}
