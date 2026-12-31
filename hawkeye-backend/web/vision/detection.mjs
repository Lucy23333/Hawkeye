// YOLOv8 COCO output is [1, 4 + 80, 8400]. Person is class zero.
function overlap(a, b) {
  const width = Math.max(0, Math.min(a.x+a.w,b.x+b.w) - Math.max(a.x,b.x))
  const height = Math.max(0, Math.min(a.y+a.h,b.y+b.h) - Math.max(a.y,b.y))
  const intersection = width * height
  return intersection / (a.w*a.h + b.w*b.h - intersection)
}

export function people({data, dims},minimum=.5) {
  const [batch, channels, n] = dims
  if (batch !== 1 || channels !== 84 || !n || data.length !== channels*n) {
    throw Error('Unsupported YOLO output')
  }
  const boxes = []
  for (let i=0; i<n; i++) {
    const score = data[i+4*n]
    if (!(score >= minimum && score <= 1)) continue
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
export function restMs(elapsed, eco, fps=2) {
  const interval = eco ? Math.min(2400, Math.max(1000, elapsed * 3)) : 1000/fps
  return Math.max(fps>2&&!eco?5:50, interval - elapsed)
}

// The worker sees a square letterboxed image. Compare the bottom centre of
// each person with the selected rectangle in original video coordinates.
export function inZone(box, zone, dx, dy) {
  if (!zone) return true
  if (box.y >= 640-dy || box.y+box.h < dy) return false
  const x = (box.x + box.w/2 - dx)/(640 - 2*dx)
  const y = Math.min(1,(box.y + box.h - dy)/(640 - 2*dy))
  return x >= zone.left && x <= zone.right && y >= zone.top && y <= zone.bottom
}

// A run of people is one event. A stalled or background camera never counts
// as evidence that somebody left.
export class Presence {
  occupied = false
  interrupt() {
    this.hits = 0
    this.since = undefined
    this.emptySince = undefined
    this.previous = undefined
  }
  constructor(strict = false, dwellMs = 0) {
    this.dwellMs = dwellMs
    this.required = strict ? 3 : 2
    this.interrupt()
  }
  // Reconfirm from fresh observations only after a definite local write failure.
  retryAfterMiss(retryAt) {
    this.occupied = false
    this.hits = 0
    this.since = undefined
    this.retryAt = retryAt
  }
  observe(count, time) {
    if (time - this.previous > 3000) this.interrupt()
    this.previous = time
    if (!count) {
      this.hits = 0
      this.since = undefined
      this.emptySince ??= time
      if (time - this.emptySince >= 5000) {
        this.occupied = false
        this.retryAt = undefined
      }
      return false
    }
    this.emptySince = undefined
    if (this.occupied) return false
    this.since ??= time
    if (++this.hits < this.required || time - this.since < this.dwellMs || time < (this.retryAt ?? 0)) return false
    this.retryAt = undefined
    this.occupied = true
    return true
  }
}
