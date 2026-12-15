// Discard this process after each document. Input and output use pipes. Read
// only the requested pages, never hand the PDF itself to the scan reader.
import { PDFiumLibrary } from "@hyzyla/pdfium/inline"

type Page = { number: number; text?: string; pixels?: string; width?: number; height?: number }
const maxPages = 80,
  maxOutput = 800_000,
  maxScans = 4
async function extract() {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of process.stdin) {
    size += chunk.length
    if (size > 25 * 1024 * 1024) return { error: "large" }
    chunks.push(chunk)
  }
  const bytes = Buffer.concat(chunks)
  if (bytes.indexOf("%PDF-") < 0 || bytes.indexOf("%PDF-") > 1024) return { error: "format" }
  const pdf = await PDFiumLibrary.init({ disableBase64Warning: true })
  try {
    const document = await pdf.loadDocument(bytes)
    try {
      const count = document.getPageCount()
      if (!Number.isSafeInteger(count) || count < 1) return { error: "format" }
      const pages: Page[] = []
      const selected = process.argv[2]?.split(",").map((x) => (x === "last" ? count : Number(x)))
      if ((selected?.length ?? count) > maxPages) return { error: "large", count }
      const numbers = selected ?? Array.from({ length: count }, (_, i) => i + 1)
      if (numbers.some((n) => !Number.isSafeInteger(n) || n < 1 || n > count))
        return { error: "range", count }
      let scans = 0,
        chars = 0
      for (const number of new Set(numbers)) {
        const row: Page = { number }
        pages.push(row)
        try {
          const page = document.getPage(number - 1)
          try {
            const body = page.getText().replace(/\r\n?/g, "\n")
            if (body.trim()) {
              chars += Buffer.byteLength(body)
              if (chars > maxOutput) return { error: "large", count }
              row.text = body
              continue
            }
            if (scans >= maxScans) continue
            const { originalWidth: w, originalHeight: h } = page.getOriginalSize()
            if (!(w >= 1 && h >= 1 && w <= 50000 && h <= 50000)) continue
            const scale = Math.min(3, 2000 / Math.max(w, h), Math.sqrt(2_500_000 / (w * h)))
            if (Math.min(w, h) * scale < 24) continue
            const image = await page.render({
              scale,
              colorSpace: "Gray",
              render: "bitmap",
              renderFormFields: false,
            })
            if (image.width * image.height !== image.data.length || image.data.length > 2_500_000) continue
            const pixels = Buffer.from(image.data)
            if (pixels.every((x) => x === pixels[0])) continue
            scans++
            row.width = image.width
            row.height = image.height
            row.pixels = pixels.toString("base64")
          } finally {
            page.close()
          }
        } catch {
          /* An unreadable page leaves a numbered gap. */
        }
      }
      return { count, pages }
    } finally {
      document.destroy()
    }
  } catch (error) {
    return {
      error: error instanceof Error && /password|security scheme/i.test(error.message) ? "locked" : "format",
    }
  } finally {
    pdf.destroy()
  }
}
process.stdout.write(JSON.stringify(await extract().catch(() => ({ error: "reader" }))))
