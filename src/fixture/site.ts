import { loadSettings } from "../core/settings.ts"
const zone = "America/Menominee"
// Synthetic endpoints, identifiers and file references only.
export const exampleSite = () => {
  const settings = loadSettings()
  settings.mode = "live"
  settings.installation = "synthetic"
  settings.profile.principalRef = "principal"
  settings.profile.soulRef = "local-profile"
  settings.privateVenue = "111"
  settings.bindings = Object.fromEntries(
    ["provider", "home", "memory", "ingest", "plane", "discord", "realtime", "composio"].map((k) => [
      k,
      "https://" + k + ".invalid",
    ]),
  )
  const clients = ["owner", "device", "peer", "observer", "source"].map((role) => ({
    id: role,
    role,
    environment: "server",
    project: role === "source" ? "wave" : "project",
  }))
  const handles = [
    "provider",
    "memory.read",
    "memory.ingest",
    "plane",
    "discord",
    "home",
    "realtime",
    "composio",
    ...clients.map((c) => "client." + c.id),
  ]
  return {
    version: 1,
    settings,
    clients,
    discord: { owner: "123", bot: "112", dm: "111", free: ["122"], mention: [], guild: "222" },
    plane: {
      workspace: "lab",
      project: "p",
      identifier: "LAB",
      assistant: "agent",
      principal: "person",
      web: "https://plane.invalid",
      states: {
        backlog: "a",
        running: "b",
        waiting: "c",
        delivering: "b",
        "needs-owner": "d",
        done: "e",
        failed: "f",
        cancelled: "g",
      },
    },
    accounts: {
      identity: "user",
      version: "test",
      mail: { one: "inbox" },
      calendars: ["a", "b", "c"].map((account, i) => ({
        name: account,
        account,
        calendar: i === 2 ? "assistant" : "primary",
        role: i === 2 ? "assistant" : "owner",
        zone,
      })),
    },
    rooms: [{ name: "Bedroom", lights: ["light.one"] }],
    secrets: { files: Object.fromEntries(handles.map((name) => [name, "/unbound/" + name])) },
    provider: {
      mode: "codex-proxy",
      effort: false,
      priority: false,
      usage: true,
      completionTokens: false,
    },
    t3: {
      executable: "/unbound/t3-bridge",
      machine: { ...settings.worker, branch: "main", provider: "codex", models: [settings.models.sol] },
      artifactOrigins: ["https://lab.invalid"],
      reviews: "/unbound",
    },
    reports: {
      origin: "https://lab.invalid",
      allowedLinks: [],
      room: "bedroom",
      player: "media_player.clock",
      narrator: { via: "cli-proxy", voice: "glimmer" },
    },
  }
}
