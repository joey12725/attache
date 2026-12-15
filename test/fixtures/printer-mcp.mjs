import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { readFileSync, writeFileSync, existsSync } from "node:fs"
import { join } from "node:path"
import { createHash } from "node:crypto"
import assert from "node:assert/strict"

const [root, name, epoch] = process.argv.slice(2)
const list = {
  status: ["get_printer_status"],
  filament: ["get_filament_inventory"],
  cfs: ["preflight_cfs_print", "dispatch_cfs_print"],
}
const server = new Server({ name: "synthetic-printer", version: "1.0.0" }, { capabilities: { tools: {} } })
const prepared = join(root, "prepared"),
  active = join(root, "started")
const stamp = { printer: "k2", observed_at: Number(epoch) }
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: list[name].map((name) => ({ name, inputSchema: { type: "object", properties: {} } })),
}))
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  assert.ok(list[name].includes(params.name))
  const args = params.arguments
  let result
  if (params.name === "get_printer_status") {
    assert.deepEqual(args, {})
    result = existsSync(active)
      ? {
          ...stamp,
          state: "printing",
          job_id: "synthetic",
          plan_id: "synthetic-plan",
          percent: 3,
          file_sha256: readFileSync(active, "utf8"),
        }
      : { ...stamp, state: "idle" }
  } else if (params.name === "get_filament_inventory") {
    assert.deepEqual(args, { printer: "k2" })
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ...stamp,
            slots: [{ physical_slot: "A1", material: "PLA", color: "White", loaded: true }],
          }),
        },
      ],
    }
  } else if (params.name === "preflight_cfs_print") {
    assert.deepEqual(args.approval_context, { mode: "default" })
    assert.equal(args.physical_slot, "A1")
    const hash = createHash("sha256").update(readFileSync(args.artifact_path)).digest("hex")
    assert.equal(args.artifact_path, join(root, hash + ".gcode"))
    writeFileSync(prepared, hash)
    result = {
      ...stamp,
      ready: true,
      file_sha256: hash,
      plan_id: "synthetic-plan",
      physical_slot: "A1",
      material: "PLA",
      total_filament_grams: 21.2,
      duration_seconds: 4200,
      expires_at: Number(epoch) + 1200000,
    }
  } else {
    assert.deepEqual(args, { plan_id: "synthetic-plan" })
    const response = await server.elicitInput({
      mode: "form",
      message: "Please verify the printer before starting.",
      requestedSchema: {
        type: "object",
        properties: {
          bed_clear: { type: "boolean", title: "Bed clear" },
          hardware_confirmed: { type: "boolean", title: "Hardware ready" },
        },
        required: ["bed_clear", "hardware_confirmed"],
      },
    })
    if (response.action === "accept") {
      assert.deepEqual(response.content, { bed_clear: true, hardware_confirmed: true })
      writeFileSync(active, readFileSync(prepared), { flag: "wx" })
    }
    result = { submitted: response.action === "accept" }
  }
  return { content: [], structuredContent: result }
})
await server.connect(new StdioServerTransport())
