// No implicit deployment, provision, command registration or traffic transfer.
import { resolve, join } from "node:path"
import { existsSync } from "node:fs"
import { connect } from "./connected.ts"
import { Store } from "./core/store.ts"
import { failure, requireThat } from "./core/util.ts"
import { configureSecrets, parseSite, probes, readPrivate } from "./ops/site.ts"
import { ServiceReadiness } from "./ops/readiness.ts"
import { Gate } from "./ops/gate.ts"
import { activeApproval } from "./ops/handover.ts"
import { lifecycle } from "./core/lifecycle.ts"

process.umask(0o077)
async function main() {
  const path = process.env.ATTACHE_SITE_FILE
  requireThat(path, "missing-capability")
  const site = parseSite(readPrivate(resolve(path)))
  const mode = process.argv[2] ?? "--validate"
  requireThat(["--validate", "--probe", "--serve"].includes(mode))
  if (mode === "--validate") {
    console.log("Validated connected service settings offline. No routes active.")
    return
  }
  if (mode === "--probe") {
    const result = await probes(site, configureSecrets(site).resolve)
    console.log(JSON.stringify(result))
    if (!result.ok) process.exitCode = 2
    return
  }
  const home = process.env.ATTACHE_HOME,
    approval = process.env.ATTACHE_RELEASE_FILE
  requireThat(home && approval, "auth")
  const root = resolve(home),
    pathToStore = join(root, "attache.sqlite")
  requireThat(existsSync(pathToStore), "conflict")
  const store = new Store(pathToStore)
  const gate = new Gate(store, site)
  let released = false
  const release = () => {
    if (released) return
    released = true
    gate.release()
    store.close()
  }
  try {
    gate.acquire(activeApproval(store, site, approval))
    const { resolve: secret, resolver } = configureSecrets(site, gate.fetch("credentials"))
    const result = await probes(site, secret, gate.fetch("ingress"), store)
    console.log(JSON.stringify(result))
    gate.renew()
    const readiness = new ServiceReadiness(gate, result)
    const app = await connect({ root, site, store, gate, readiness, resolve: secret, vault: resolver })
    await lifecycle({
      server: app.server,
      port: site.port,
      runtime: app.app.runtime,
      renew: () => gate.renew(),
      start: app.start,
      reload: app.reload,
      poll: app.poll,
      stop: app.stop,
      close: release,
    })
    process.stderr.write(
      result.ok
        ? "Attaché service listening on loopback.\n"
        : "Attaché listening on loopback with incomplete services held. Check /ready.\n",
    )
  } catch (error) {
    release()
    throw error
  }
}
main().catch((e) => {
  process.stderr.write(
    "Connected startup held (" +
      failure(e, "bad-input") +
      "). Check private settings and release evidence.\n",
  )
  process.exitCode = 1
})
