import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import assert from "node:assert/strict"
import { ManualClock, minute } from "../src/core/util.ts"
import { fixture } from "../src/fixture/app.ts"
import { companyExample } from "../src/fixture/shared-time.ts"

process.umask(0o077)
for (const sample of ["A new arrival", "Plans changed", "A shorter window"]) {
  const root = mkdtempSync(join(tmpdir(), "attache-together-"))
  const f = fixture(root, { clock: new ManualClock(), persist: false })
  try {
    const { launch, window, post, ask, now } = companyExample(f)
    await launch(true)
    await f.install.poll()
    if (sample === "Plans changed")
      await post("company", [{ ...window, rev: 2, state: "unavailable" }], "second", "first")
    if (sample === "A shorter window") f.cal[0].start = now + 18 * minute
    const result = await ask()
    assert.equal(result.state, "done")
    const reply = f.world.transport.messages(result.id).find((x) => x.kind === "answer")!.text
    assert.equal(f.world.db.rows("private-text").length, 0)
    assert.equal(f.world.db.rows("private-calendar").length, 0)
    console.log(sample + "\n" + reply + "\n")
    if (sample === "A new arrival") {
      assert.match(reply, /Robin.+Moon Station.+\$2 each.+28 minutes/)
      const questions = [
        ["How much for both of us?", /\$4 for both/],
        ["What if we leave in five minutes?", /23 minutes/],
        ["Can we wait another fifteen minutes?", /only have 13 minutes/],
      ] as const
      for (const [question, expected] of questions) {
        const follow = await ask(question)
        const response = f.world.transport.messages(follow.id).find((m) => m.kind === "answer")
        assert.ok(response)
        assert.match(response.text, expected)
        console.log(question + "\n" + response.text + "\n")
      }
      assert.equal(f.world.db.rows("private-text").length + f.world.db.rows("private-calendar").length, 0)
    }
    if (sample === "Plans changed") assert.match(reply, /Erin.+Night Maps.+\$5 each.+21 minutes/)
    if (sample === "A shorter window") assert.doesNotMatch(reply, /Robin|Erin|Cedar|Courtyard/)
    const followup = await ask()
    assert.doesNotMatch(followup.outcome!.text, /Robin|Erin|Cedar|Courtyard/)
  } finally {
    await f.app.drain()
    f.close()
    rmSync(root, { force: true, recursive: true })
  }
}
