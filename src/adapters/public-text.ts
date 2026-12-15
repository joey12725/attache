import { parentPort, workerData } from "node:worker_threads"
import { parse, type DefaultTreeAdapterTypes as Tree } from "parse5"

// Isolate parsing from the interactive loop. No browser, execution, resources
// or navigation. The resulting text is still untrusted evidence.
const skip = new Set([
  "script",
  "style",
  "template",
  "noscript",
  "iframe",
  "svg",
  "canvas",
  "form",
  "object",
  "nav",
  "footer",
  "video",
  "audio",
  "dialog",
])
function read(html: string) {
  const stack: Tree.Node[] = [parse(html)]
  let total = 0
  const text: string[] = []
  while (stack.length && total < 40_000) {
    const item = stack.pop()!
    if (
      "tagName" in item &&
      (skip.has(item.tagName) ||
        item.attrs.some((a) => a.name === "hidden" || (a.name === "aria-hidden" && a.value === "true")))
    )
      continue
    if ("value" in item && item.nodeName === "#text") {
      const value = item.value.replace(/\s+/g, " ").trim()
      if (value) {
        text.push(value)
        total += value.length
      }
    }
    if ("childNodes" in item)
      for (let i = item.childNodes.length - 1; i >= 0; i--) stack.push(item.childNodes[i])
  }
  return text.join(" ")
}
if (parentPort && typeof workerData === "string") parentPort.postMessage(read(workerData))
