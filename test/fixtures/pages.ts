import { deflateSync } from "node:zlib"
import { randomBytes } from "node:crypto"

// A tiny, self-contained test document. No external data or stored files.
export function pdf(pages: (string | null | "scan")[], locked = false) {
  const objects: Buffer[] = []
  const add = (body: string | Buffer) => objects.push(Buffer.from(body))
  const stream = (body: Buffer, dict = "") =>
    Buffer.concat([
      Buffer.from("<< " + dict + " /Length " + body.length + " >>\nstream\n"),
      body,
      Buffer.from("\nendstream"),
    ])
  add("<< /Type /Catalog /Pages 2 0 R >>")
  add(
    "<< /Type /Pages /Count " +
      pages.length +
      " /Kids [" +
      pages.map((_, n) => 5 + n * 2 + " 0 R").join(" ") +
      "] >>",
  )
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
  const image = scanned()
  add(
    stream(
      deflateSync(image.bytes),
      "/Type /XObject /Subtype /Image /Width " +
        image.width +
        " /Height " +
        image.height +
        " /BitsPerComponent 8 /ColorSpace /DeviceGray /Filter /FlateDecode",
    ),
  )
  for (const page of pages) {
    const contents = objects.length + 2
    add(
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 500 300] /Resources << /Font << /F1 3 0 R >> /XObject << /Scan 4 0 R >> >> /Contents " +
        contents +
        " 0 R >>",
    )
    const body =
      page === "scan"
        ? "q 400 0 0 120 50 100 cm /Scan Do Q"
        : !page
          ? ""
          : "BT /F1 13 Tf 20 250 Td (" + page.replace(/([()\\])/g, "\\$1") + ") Tj ET"
    add(stream(Buffer.from(body)))
  }
  // Synthetic, unsatisfiable key records exercise the locked-file response.
  const random = (n: number) => "<" + randomBytes(n).toString("hex") + ">"
  if (locked) add("<< /Filter /Standard /V 1 /R 2 /O " + random(32) + " /U " + random(32) + " /P -4 >>")
  const id = random(16)
  const chunks = [Buffer.from("%PDF-1.4\n")]
  const offsets: string[] = ["0000000000 65535 f "]
  let offset = chunks[0].length
  objects.forEach((body, i) => {
    offsets.push(String(offset).padStart(10, "0") + " 00000 n ")
    const block = Buffer.concat([Buffer.from(i + 1 + " 0 obj\n"), body, Buffer.from("\nendobj\n")])
    chunks.push(block)
    offset += block.length
  })
  const info = locked ? " /Encrypt " + objects.length + " 0 R /ID [" + id + " " + id + "]" : ""
  chunks.push(
    Buffer.from(
      "xref\n0 " +
        offsets.length +
        "\n" +
        offsets.join("\n") +
        "\ntrailer\n<< /Size " +
        offsets.length +
        " /Root 1 0 R" +
        info +
        " >>\nstartxref\n" +
        offset +
        "\n%%EOF\n",
    ),
  )
  return Buffer.concat(chunks)
}
function scanned() {
  const width = 800,
    height = 240,
    bytes = Buffer.alloc(width * height, 255)
  // TELL in a bitmap font, with no text layer.
  const letters = [
    [31, 4, 4, 4, 4, 4, 4],
    [31, 16, 16, 30, 16, 16, 31],
    [16, 16, 16, 16, 16, 16, 31],
    [16, 16, 16, 16, 16, 16, 31],
  ]
  letters.forEach((rows, i) =>
    rows.forEach((mask, y) => {
      for (let x = 0; x < 5; x++)
        if (mask & (1 << (4 - x)))
          for (let j = 0; j < 24; j++) {
            const start = (36 + y * 24 + j) * width + 112 + i * 152 + x * 24
            bytes.fill(0, start, start + 24)
          }
    }),
  )
  return { width, height, bytes }
}
