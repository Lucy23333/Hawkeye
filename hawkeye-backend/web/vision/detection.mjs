// YOLOv8 COCO output is [1, 4 + 80, 8400]. Person is class zero.
function overlap(a, b) {
  const width = Math.max(0, Math.min(a.x+a.w,b.x+b.w) - Math.max(a.x,b.x))
  const height = Math.max(0, Math.min(a.y+a.h,b.y+b.h) - Math.max(a.y,b.y))
  const intersection = width * height
  return intersection / (a.w*a.h + b.w*b.h - intersection)
}

export function people({data, dims}) {
  const [batch, channels, n] = dims
  if (batch !== 1 || channels !== 84 || !n || data.length !== channels*n) {
    throw Error('Unsupported YOLO output')
  }
  const boxes = []
  for (let i=0; i<n; i++) {
    const score = data[i+4*n]
    if (!(score >= 0.5)) continue
    let best = true
    for (let c=5; c<channels; c++) {
      if (data[i+c*n] > score) { best = false; break }
    }
    const w = data[i+2*n], h = data[i+3*n]
    if (best && w>0 && h>0) boxes.push({x:data[i]-w/2, y:data[i+n]-h/2, w, h, score})
  }
  const kept = []
  for (const box of boxes.sort((a,b) => b.score-a.score)) {
    if (!kept.some(other => overlap(box, other) > 0.45)) kept.push(box)
  }
  return kept
}

// One worker request at a time. Slow devices rest between samples instead
// of queuing more work. Leave room for jitter before the 3 s continuity limit.
export function restMs(elapsed, eco) {
  const interval = eco ? Math.min(2400, Math.max(1000, elapsed * 3)) : 500
  return Math.max(50, interval - elapsed)
}

// A run of people is one event. A stalled or background camera never counts
// as evidence that somebody left.
export class Presence {
  occupied = false
  interrupt() {
    this.hits = 0
    this.emptySince = undefined
    this.previous = undefined
  }
  constructor(strict = false) {
    this.required = strict ? 3 : 2
    this.interrupt()
  }
  observe(count, time) {
    if (time - this.previous > 3000) this.interrupt()
    this.previous = time
    if (!count) {
      this.hits = 0
      this.emptySince ??= time
      if (time - this.emptySince >= 5000) this.occupied = false
      return false
    }
    this.emptySince = undefined
    if (this.occupied) return false
    if (++this.hits < this.required) return false
    this.occupied = true
    return true
  }
}
