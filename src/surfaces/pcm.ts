import { requireThat } from "../core/util.ts"

// PCM16, mono, little endian. Keep 30 ms of the untouched signal before the
// first sample above the quiet floor (32 of 32768). Never reshape speech or
// shorten an internal pause. Start fresh for each response, including barge-in.
export class SpeechOnset {
  private lead: Buffer
  private kept = 0
  private playing = false
  constructor(rate: number) {
    requireThat(Number.isSafeInteger(rate) && rate >= 8000 && rate <= 96000, "bad-input")
    this.lead = Buffer.alloc(Math.ceil(rate * 0.03) * 2)
  }
  accept(input: Buffer): Buffer | undefined {
    requireThat(input.length > 0 && input.length % 2 === 0, "partial")
    if (this.playing) return input
    let start = 0
    while (start < input.length && Math.abs(input.readInt16LE(start)) <= 32) start += 2
    if (start === input.length) {
      const keep = Math.min(input.length, this.lead.length)
      const prior = Math.min(this.kept, this.lead.length - keep)
      if (prior) this.lead.copyWithin(0, this.kept - prior, this.kept)
      input.copy(this.lead, prior, input.length - keep)
      this.kept = prior + keep
      return
    }
    this.playing = true
    const prior = Math.min(this.kept, Math.max(0, this.lead.length - start))
    if (prior) return Buffer.concat([this.lead.subarray(this.kept - prior, this.kept), input])
    return input.subarray(Math.max(0, start - this.lead.length))
  }
}

// PCM16 mono 24 kHz to 16 kHz for transports that take 16 kHz input. Each
// output sample sits at 1.5 input samples. Leftover input carries over so
// chunk boundaries never drop or duplicate a sample.
export class Downsample {
  private carry = Buffer.alloc(0)
  accept(input: Buffer): Buffer {
    requireThat(input.length % 2 === 0, "bad-input")
    const data = this.carry.length ? Buffer.concat([this.carry, input]) : input
    const groups = Math.floor(data.length / 6)
    const out = Buffer.allocUnsafe(groups * 4)
    for (let g = 0; g < groups; g++) {
      const p = g * 6
      out.writeInt16LE(data.readInt16LE(p), g * 4)
      out.writeInt16LE(Math.round((data.readInt16LE(p + 2) + data.readInt16LE(p + 4)) / 2), g * 4 + 2)
    }
    this.carry = Buffer.from(data.subarray(groups * 6))
    return out
  }
}
