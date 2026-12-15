import { localStartup } from "../src/fixture/startup.ts"

process.umask(0o077)
const lab = localStartup(process.env.ATTACHE_HOME, { init: true })
lab.close()
process.stderr.write("Local fixture device and display files ready.\n")
