import type { Actor, Pose } from './actor'

// 应声雀 — original CueTori artwork. Every part is drawn locally in a 600 × 600 artboard.
const ink = '#312953', berry = '#6152be', lilac = '#9282f9', frost = '#fffaf2'
const shapes = new Map<string, Path2D>()
type Brush = string | CanvasGradient

function paint(ctx: CanvasRenderingContext2D, p: Pose) {
  ctx.lineJoin = ctx.lineCap = 'round'
  function finish(path: Path2D, fill: Brush | null, width: number, stroke: string) {
    if (fill) {
      ctx.fillStyle = fill
      ctx.fill(path)
    }
    if (width) {
      ctx.lineWidth = width
      ctx.strokeStyle = stroke
      ctx.stroke(path)
    }
  }
  function shape(d: string, fill: Brush | null, width = 7, stroke = ink) {
    let path = shapes.get(d)
    if (!path) {
      path = new Path2D(d)
      shapes.set(d, path)
    }
    finish(path, fill, width, stroke)
  }
  function oval(x: number, y: number, w: number, h: number, fill: Brush, sw = 0, stroke = ink) {
    const path = new Path2D()
    path.ellipse(x, y, w, h, 0, 0, Math.PI * 2)
    finish(path, fill, sw, stroke)
  }
  function shade(top: number, bottom: number, light: string, dark: string) {
    const gradient = ctx.createLinearGradient(0, top, 0, bottom)
    gradient.addColorStop(0, light)
    gradient.addColorStop(1, dark)
    return gradient
  }
  function mirrored(draw: (side: number) => void) {
    for (const side of [-1, 1]) {
      ctx.save()
      if (side === 1) {
        ctx.translate(600, 0)
        ctx.scale(-1, 1)
      }
      draw(side)
      ctx.restore()
    }
  }
  function spark(x: number, y: number, size: number, color: string) {
    ctx.save()
    ctx.translate(x, y)
    ctx.scale(size, size)
    shape('M0 -1 Q.13 -.13 .87 0 Q.13 .13 0 1 Q-.13 .13 -.87 0 Q-.13 -.13 0 -1Z', color, 0)
    ctx.restore()
  }

  const beat = p.bounce
  const happy = p.tag === 'happy', sad = p.tag === 'sad', angry = p.tag === 'angry'
  const pout = p.tag === 'pout', wow = p.tag === 'surprised'
  const sway = Math.sin(p.time * 2.6) * 0.013
  const lift = 13 * beat + (wow ? 14 : 0)
  ctx.save()
  ctx.translate(300 + p.lookX * 6, 520 - lift)
  ctx.rotate(sway + p.lookX * 0.035)
  ctx.translate(-300, -520)

  // Tail, feet, then the two sleeves.
  ctx.save()
  ctx.translate(391, 455)
  ctx.rotate(0.1 * Math.sin(p.time * 3) - beat * 0.14)
  ctx.translate(-391, -455)
  shape('M365 462 Q478 402 539 442 Q522 471 484 479 L514 492 Q460 522 398 502Z', berry)
  shape('M458 455 Q491 440 522 447 Q494 457 477 468Z', '#baaaff', 0)
  ctx.restore()
  mirrored(() => {
    shape('M198 493 Q172 511 169 536 Q168 552 187 547 Q190 560 207 548 Q224 555 245 523 L246 497Z', '#ffbb67')
    shape('M187 546 L192 535 M207 546 L211 537', null, 4)
  })
  ctx.save()
  ctx.translate(300, 528)
  ctx.scale(1 - p.breath * 0.01, 1 + p.breath * 0.018)
  ctx.translate(-300, -528)
  shape('M300 532 C156 532 113 460 158 337 C201 223 399 223 442 337 C487 460 444 532 300 532Z', shade(356, 530, '#9382f8', '#6f5ad5'), 8)
  shape('M300 518 C187 518 164 457 200 392 Q300 340 400 392 C436 457 413 518 300 518Z', shade(404, 521, '#eddfff', frost), 0)
  mirrored(side => {
    ctx.translate(156, 378)
    ctx.rotate(0.04 * Math.sin(p.time * 3 + side) + beat * 0.29 + (happy || wow ? 0.65 : 0))
    ctx.translate(-156, -378)
    shape('M170 338 C124 333 65 401 83 459 Q96 457 108 445 Q109 473 139 474 Q191 451 200 381Z', lilac)
    shape('M89 438 Q90 380 149 359 Q119 381 116 409Z', '#c6baff', 0)
    shape('M110 442 Q120 418 135 410', null, 5, berry)
  })
  // Broadcast collar and gold bell.
  shape('M167 367 Q284 412 431 360 L417 411 Q299 474 177 416Z', '#f48ba9')
  shape('M191 402 Q312 447 407 398', null, 8, '#ffc8d5')
  oval(300, 444, 33, 33, '#ffbf67', 6)
  oval(300, 439, 25, 22, '#ffe493')
  shape('M286 444 L286 438 M300 452 L300 429 M314 446 L314 436', null, 6, ink)
  ctx.restore()

  // Head pivots independently while the body follows more slowly.
  ctx.translate(300 + p.lookX * 12, 324 - p.breath * 5 - beat * 8 + (sad ? 9 : 0))
  ctx.rotate((p.thinking ? -0.105 : 0) + (pout ? 0.11 : 0) + (sad ? -0.06 : 0) + p.lookX * 0.11 + sway)
  ctx.translate(-300, -324)

  // Headband, crest, fluffy cheeks.
  shape('M98 273 C56 1 544 1 502 273', null, 35, ink)
  shape('M98 273 C56 1 544 1 502 273', null, 21, '#7765d7')
  shape('M103 190 Q130 84 237 76', null, 6, '#beafff')
  shape('M246 105 Q220 74 221 37 Q258 39 285 73 Q288 34 335 18 Q346 61 320 94', lilac)
  shape('M297 77 Q303 53 326 36 Q323 57 308 71Z', '#d5c6ff', 0)
  shape('M300 82 C149 82 127 172 112 252 L86 295 L107 297 Q90 330 75 335 L112 344 C142 434 454 434 488 344 L525 335 Q510 330 493 297 L514 295 L488 252 C473 172 451 82 300 82Z', shade(80, 350, '#ad9aff', '#7c67e1'), 8)
  shape('M154 198 Q185 102 285 100 Q195 128 178 195Z', '#d0bdff', 0)
  shape('M175 331 Q129 325 116 289 Q141 286 148 266 C161 172 245 165 300 221 C355 165 439 172 452 266 Q459 286 484 289 Q471 325 425 331 Q443 340 460 338 C414 424 186 424 140 338 Q157 340 175 331Z', shade(208, 401, '#fffef9', '#fff1e6'), 0)
  shape('M265 139 Q298 171 335 132 Q328 165 304 182 L301 171 L288 181Z', berry, 0)

  mirrored(side => {
    // Headphones with a small highlight and a sound-level stripe.
    ctx.save()
    ctx.translate(96, 262)
    ctx.rotate(0.14)
    oval(0, 0, 43, 80, ink, 6)
    oval(-6, -3, 36, 71, '#514186', 4)
    oval(-16, -4, 31, 63, '#897bf1', 6)
    oval(-18, -4, 23, 48, '#3d335f', 4)
    shape('M-21 -24 L-21 14', null, 8, side === -1 ? '#8de5ce' : '#ffadc6')
    shape('M-17 -56 Q-36 -47 -36 -28', null, 6, '#e2d7ff')
    ctx.restore()

    ctx.translate(-side * p.lookX * 13, -p.lookY * 13)
    oval(177, 313, pout ? 38 : 31, pout ? 20 : 14, happy || pout ? '#ff9eb2' : '#ffbdbe')
    shape('M163 316 L168 309 M177 316 L182 309 M191 316 L196 309', null, 4, '#ef889d')
    ctx.translate(215, 266)
    const gate = p.eyes
    if (gate < 0.12 || happy) {
      shape(happy ? 'M-29 5 Q-3 -35 28 5' : 'M-29 0 Q-2 13 28 0', null, 10)
    } else {
      ctx.save()
      ctx.scale(wow ? 1.14 : 1, gate * (pout ? 0.73 : 1))
      if (angry) ctx.rotate(0.18)
      oval(0, 0, 32, 40, ink)
      ctx.translate(-side * p.lookX * 7, -p.lookY * 7)
      oval(0, 3, 26, 33, shade(-8, 37, '#30274d', '#9277ed'))
      oval(0, -3, 18, 24, '#251f40')
      oval(side * 9, -16, 10, 11, '#fff')
      if (wow) spark(-side * 8, 8, 18, '#ffe592')
      else oval(-side * 10, 12, 5, 5, '#fff')
      shape('M-11 27 Q0 34 13 26', null, 4, '#d5c4ff')
      ctx.restore()
    }
    if (sad) {
      shape('M-25 -47 Q0 -45 20 -62', null, 7)
      shape('M-23 28 Q-50 56 -26 59 Q-8 56 -23 28Z', '#a0e5fa', 4)
    } else if (angry || pout) shape('M-30 -59 L24 -39', null, 9)
    else if (wow) shape('M-19 -57 Q-3 -71 17 -62', null, 7)
    else if (p.thinking && side === 1) shape('M-18 -53 Q-5 -67 14 -59', null, 6)
    else shape('M-17 -51 Q-5 -57 6 -54', null, 6, '#615388')
  })

  // Lower beak follows the continuous playback envelope.
  ctx.save()
  ctx.translate(300 + p.lookX * 22, 296 - p.lookY * 14)
  const gap = p.open * 30 + (wow ? 7 : 0)
  if (pout) ctx.scale(0.73, 1.1)
  if (gap > 1) {
    oval(0, 4 + gap / 2, 21, 9 + gap / 2, '#713453', 6)
    oval(0, 6 + gap * 0.8, 12, 4 + gap * 0.16, '#ff8e91')
  }
  ctx.save()
  ctx.translate(0, gap)
  shape('M-19 6 Q0 39 19 6Z', '#f49549', 5)
  ctx.restore()
  shape('M-27 0 Q-3 -28 27 0 Q6 19 -27 0Z', '#ffca67', 6)
  shape('M-9 -3 Q-4 -7 3 -6', null, 4, '#fff1ac')
  ctx.restore()
  // A headset microphone and a pair of pink signal feathers from the wordmark.
  shape('M511 314 Q515 370 386 365', null, 11)
  shape('M507 328 Q496 349 464 353', null, 3, '#b1a1ff')
  oval(383, 365, 29, 16, '#53466e', 6)
  shape('M371 361 L382 361', null, 5, '#b5a9dc')
  shape('M430 147 Q429 94 483 83 Q488 136 430 147Z', '#ffafcc', 6)
  shape('M440 157 Q480 119 517 150 Q483 184 440 157Z', '#ff8daa', 6)
  spark(425, 155, 26, '#fff2a9')
  if (wow || happy) {
    const t = Math.sin(p.time * 7)
    spark(65, 141, 28 + t * 4, '#f6b04b')
    spark(39, 179, 13 - t * 3, '#ff9eac')
    spark(550, 397, 24 - t * 4, '#f6b04b')
  } else if (angry) {
    shape('M123 93 Q143 102 147 81 M155 125 Q157 101 179 106 M120 109 Q141 111 140 129 M161 82 Q158 96 179 91', null, 8, '#f45e7c')
  }
  ctx.restore()
  ctx.restore()
}

export const bird: Actor = { width: 600, height: 600, draw: paint, dispose() {} }
