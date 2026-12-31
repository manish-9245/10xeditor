import { useEffect, useRef, useState } from 'react'
import type { Rgb, RgbaImage } from '../../../../packages/photo/src/image.ts'
import {
  brushMask, combineMasks, featherMask, floodSelect, invertMask,
  maskCoverage, overlayMask, rectMask, replaceBackground, selectSubject,
  type BackgroundSpec, type Mask,
} from '../../../../packages/photo/src/subject.ts'
import { removeObject } from '../../../../packages/photo/src/inpaint.ts'

/**
 * Photo tools: select subject / brush / rectangle / magic wand, object
 * remove (classical inpainting), and background replace. Self-contained:
 * owns its canvas + image state, works on a built-in demo scene or a
 * user-loaded photo (downscaled to <=960px for interactive masking).
 * Parent integrates by mounting it; `onExport` receives the PNG blob.
 * Selection/removal run the pure-JS packages/photo algorithms locally —
 * no model download, no upload. Low-confidence selections say so.
 */

type Tool = 'brush' | 'rect' | 'wand'
type BgKind = 'colour' | 'gradient' | 'blur' | 'transparent'

const hexToRgb = (hex: string): Rgb => {
  const n = parseInt(hex.replace('#', ''), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

function canvasToImage(canvas: HTMLCanvasElement): RgbaImage {
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('2d canvas unavailable')
  const data = ctx.getImageData(0, 0, canvas.width, canvas.height)
  return { width: canvas.width, height: canvas.height, data: new Uint8ClampedArray(data.data) }
}

/** Synthetic demo: centred subject + an unwanted sign to remove. */
function makeDemoImage(): RgbaImage {
  const canvas = document.createElement('canvas')
  canvas.width = 640; canvas.height = 420
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D
  const sky = ctx.createLinearGradient(0, 0, 0, 420)
  sky.addColorStop(0, '#2b4a7a'); sky.addColorStop(0.65, '#7fb2d9'); sky.addColorStop(1, '#d9e8c9')
  ctx.fillStyle = sky; ctx.fillRect(0, 0, 640, 420)
  ctx.fillStyle = '#f5d76e'; ctx.beginPath(); ctx.arc(540, 70, 34, 0, Math.PI * 2); ctx.fill()
  ctx.fillStyle = '#3d6b4f'
  ctx.beginPath(); ctx.moveTo(0, 420); ctx.lineTo(0, 320); ctx.lineTo(220, 260);
  ctx.lineTo(440, 330); ctx.lineTo(640, 290); ctx.lineTo(640, 420); ctx.closePath(); ctx.fill()
  // Subject: simple centred figure (head + body) in a saturated jacket.
  ctx.fillStyle = '#e8b08a'; ctx.beginPath(); ctx.arc(320, 168, 42, 0, Math.PI * 2); ctx.fill()
  ctx.fillStyle = '#3a2a20'; ctx.beginPath(); ctx.arc(320, 148, 43, Math.PI, Math.PI * 2); ctx.fill()
  ctx.fillStyle = '#d63c2f'
  ctx.beginPath(); ctx.roundRect(258, 212, 124, 150, 28); ctx.fill()
  ctx.fillStyle = '#f2f2f2'; ctx.beginPath(); ctx.roundRect(300, 212, 40, 150, 12); ctx.fill()
  // Unwanted object: bright sign on a pole, right of subject.
  ctx.fillStyle = '#5a4632'; ctx.fillRect(492, 210, 10, 150)
  ctx.fillStyle = '#ffd23a'; ctx.beginPath(); ctx.roundRect(448, 150, 98, 64, 8); ctx.fill()
  ctx.fillStyle = '#222'; ctx.font = '700 22px system-ui'; ctx.fillText('SALE!', 468, 190)
  return canvasToImage(canvas)
}

export interface PhotoToolsPanelProps {
  onExport?: (blob: Blob, filename: string) => void
}

export default function PhotoToolsPanel({ onExport }: PhotoToolsPanelProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const imageRef = useRef<RgbaImage | null>(null)
  const originalRef = useRef<RgbaImage | null>(null)
  const maskRef = useRef<Mask | null>(null)
  const undoRef = useRef<RgbaImage[]>([])
  const dragRef = useRef<{ points: { x: number; y: number }[]; start: { x: number; y: number } } | null>(null)

  const [tool, setTool] = useState<Tool>('brush')
  const [bgKind, setBgKind] = useState<BgKind>('blur')
  const [bgColour, setBgColour] = useState('#d4ff3a')
  const [bgColour2, setBgColour2] = useState('#7c3aed')
  const [brushSize, setBrushSize] = useState(26)
  const [feather, setFeather] = useState(2)
  const [sensitivity, setSensitivity] = useState(50)
  const [showMask, setShowMask] = useState(true)
  const [hasMask, setHasMask] = useState(false)
  const [maskPct, setMaskPct] = useState(0)
  const [undoCount, setUndoCount] = useState(0)
  const [imageName, setImageName] = useState('demo scene')
  const [status, setStatus] = useState('Select the subject, paint over something to remove, or load a photo.')
  const [, setVersion] = useState(0)

  const render = () => {
    const canvas = canvasRef.current
    const img = imageRef.current
    if (!canvas || !img) return
    if (canvas.width !== img.width) canvas.width = img.width
    if (canvas.height !== img.height) canvas.height = img.height
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const shown = showMask && maskRef.current ? overlayMask(img, maskRef.current) : img
    ctx.putImageData(new ImageData(new Uint8ClampedArray(shown.data), shown.width, shown.height), 0, 0)
  }

  const setMask = (mask: Mask | null) => {
    maskRef.current = mask
    setHasMask(Boolean(mask))
    setMaskPct(mask ? Math.round(maskCoverage(mask) * 100) : 0)
    render()
  }

  const setImage = (img: RgbaImage, name: string, keepOriginal = false) => {
    imageRef.current = img
    if (!keepOriginal) originalRef.current = img
    setImageName(name)
    setVersion((v) => v + 1)
    render()
  }

  useEffect(() => {
    if (!imageRef.current) setImage(makeDemoImage(), 'demo scene')
    render()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showMask])

  const pushUndo = () => {
    if (imageRef.current) {
      undoRef.current = [...undoRef.current.slice(-9), imageRef.current]
      setUndoCount(undoRef.current.length)
    }
  }

  const effectiveMask = (): Mask | null =>
    maskRef.current ? featherMask(maskRef.current, feather) : null

  const runSelectSubject = () => {
    const img = imageRef.current
    if (!img) return
    const result = selectSubject(img, { sensitivity: sensitivity / 100, feather: 1 })
    setMask(result.mask)
    setStatus(result.confidence < 0.35
      ? `Subject selected (${Math.round(result.coverage * 100)}%) but confidence is low — ` +
        'the background is busy. Refine with brush/wand before replacing.'
      : `Subject selected: ${Math.round(result.coverage * 100)}% of frame, ` +
        `confidence ${Math.round(result.confidence * 100)}%. Now replace the background.`)
  }

  const runRemove = () => {
    const img = imageRef.current
    const mask = effectiveMask()
    if (!img || !mask) return
    try {
      const result = removeObject(img, mask)
      pushUndo()
      setImage(result.image, imageName, true)
      setMask(null)
      setStatus(`Removed ${result.filledPixels.toLocaleString()}px via ${result.methodUsed} inpainting.`)
    } catch (e) {
      setStatus(e instanceof Error ? e.message : 'Remove failed')
    }
  }

  const runReplaceBackground = () => {
    const img = imageRef.current
    const mask = effectiveMask()
    if (!img || !mask) return
    const spec: BackgroundSpec = bgKind === 'colour'
      ? { kind: 'colour', color: hexToRgb(bgColour) }
      : bgKind === 'gradient'
        ? { kind: 'gradient', from: hexToRgb(bgColour), to: hexToRgb(bgColour2), angleDeg: 90 }
        : bgKind === 'blur'
          ? { kind: 'blur', radius: 14, brightness: 0.85 }
          : { kind: 'transparent' }
    pushUndo()
    setImage(replaceBackground(img, mask, spec), imageName, true)
    setMask(null)
    setStatus(bgKind === 'transparent'
      ? 'Background removed — export PNG to keep the transparency.'
      : `Background replaced (${bgKind}).`)
  }

  const loadFile = (file: File) => {
    const url = URL.createObjectURL(file)
    const el = new Image()
    el.onload = () => {
      URL.revokeObjectURL(url)
      const scale = Math.min(1, 960 / el.naturalWidth, 720 / el.naturalHeight)
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(el.naturalWidth * scale))
      canvas.height = Math.max(1, Math.round(el.naturalHeight * scale))
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      ctx.drawImage(el, 0, 0, canvas.width, canvas.height)
      undoRef.current = []; setUndoCount(0)
      setMask(null)
      setImage(canvasToImage(canvas), file.name)
      setStatus(scale < 1
        ? `Loaded ${file.name} (working copy ${canvas.width}x${canvas.height} for fast masking).`
        : `Loaded ${file.name}.`)
    }
    el.onerror = () => { URL.revokeObjectURL(url); setStatus(`Could not load ${file.name}`) }
    el.src = url
  }

  const exportPng = () => {
    const img = imageRef.current
    if (!img) return
    const canvas = document.createElement('canvas')
    canvas.width = img.width; canvas.height = img.height
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.putImageData(new ImageData(new Uint8ClampedArray(img.data), img.width, img.height), 0, 0)
    canvas.toBlob((blob) => {
      if (!blob) return
      const filename = `${imageName.replace(/\.[^.]+$/, '')}-10x.png`
      if (onExport) { onExport(blob, filename); setStatus(`Exported ${filename}`); return }
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = filename
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 4000)
      setStatus(`Exported ${filename} — saved locally.`)
    }, 'image/png')
  }

  const toImageCoords = (e: React.PointerEvent) => {
    const canvas = canvasRef.current as HTMLCanvasElement
    const rect = canvas.getBoundingClientRect()
    return {
      x: ((e.clientX - rect.left) / rect.width) * canvas.width,
      y: ((e.clientY - rect.top) / rect.height) * canvas.height,
    }
  }

  const onPointerDown = (e: React.PointerEvent) => {
    const img = imageRef.current
    if (!img) return
    ;(e.target as HTMLElement).setPointerCapture(e.pointerId)
    const point = toImageCoords(e)
    if (tool === 'wand') {
      const mask = floodSelect(img, point, { tolerance: 12 + sensitivity * 0.9 })
      setMask(mask)
      setStatus(`Wand selected ${Math.round(maskCoverage(mask) * 100)}% (similar colour).`)
      return
    }
    dragRef.current = { points: [point], start: point }
    if (tool === 'brush') paintBrush([point])
  }

  const paintBrush = (points: { x: number; y: number }[]) => {
    const img = imageRef.current
    if (!img) return
    const stroke = brushMask(img.width, img.height,
      [{ points, radius: brushSize / 2, hardness: 0.55 }])
    setMask(maskRef.current ? combineMasks(maskRef.current, stroke, 'union') : stroke)
  }

  const onPointerMove = (e: React.PointerEvent) => {
    const drag = dragRef.current
    const img = imageRef.current
    if (!drag || !img) return
    const point = toImageCoords(e)
    if (tool === 'brush') {
      paintBrush([drag.points[drag.points.length - 1], point])
      drag.points.push(point)
    } else if (tool === 'rect') {
      const x = Math.min(drag.start.x, point.x), y = Math.min(drag.start.y, point.y)
      setMask(rectMask(img.width, img.height, {
        x, y, width: Math.abs(point.x - drag.start.x), height: Math.abs(point.y - drag.start.y),
      }))
    }
  }

  const toolButton = (id: Tool, label: string) => (
    <button key={id} className="mini-btn" aria-pressed={tool === id}
      style={tool === id ? { outline: '2px solid #d4ff3a', fontWeight: 800 } : undefined}
      onClick={() => setTool(id)}>{label}</button>
  )

  return (
    <section className="side-card studio-panel" aria-label="Photo tools">
      <div className="panel-head">
        <strong>Photo tools</strong>
        <span className="badge ghost">{imageName}</span>
        {hasMask && <span className="badge">{maskPct}% selected</span>}
        <span className="spacer" />
        <label className="mini-btn" style={{ cursor: 'pointer' }}>
          Load photo
          <input type="file" accept="image/*" hidden aria-label="Load photo"
            onChange={(e) => { const f = e.target.files?.[0]; if (f) loadFile(f); e.target.value = '' }} />
        </label>
        <button className="approve" onClick={exportPng}>Export PNG ⤒</button>
      </div>

      <div style={{
        borderRadius: 14, overflow: 'hidden', lineHeight: 0,
        background: 'repeating-conic-gradient(#2a2a3a 0% 25%, #1c1c28 0% 50%) 0 0/18px 18px',
      }}>
        <canvas ref={canvasRef} width={640} height={420}
          style={{ width: '100%', height: 'auto', touchAction: 'none', cursor: tool === 'wand' ? 'crosshair' : 'cell' }}
          aria-label="Photo canvas — paint or drag to select"
          onPointerDown={onPointerDown} onPointerMove={onPointerMove}
          onPointerUp={() => { dragRef.current = null }} />
      </div>

      <div className="sub-head"><strong>Select</strong>
        <button className="mini-btn" onClick={runSelectSubject}>✦ Select subject</button>
        {toolButton('brush', 'Brush')}
        {toolButton('rect', 'Rectangle')}
        {toolButton('wand', 'Magic wand')}
        <button className="mini-btn" disabled={!hasMask}
          onClick={() => maskRef.current && setMask(invertMask(maskRef.current))}>Invert</button>
        <button className="mini-btn" disabled={!hasMask} onClick={() => setMask(null)}>Clear</button>
        <label className="muted">
          <input type="checkbox" checked={showMask} onChange={(e) => setShowMask(e.target.checked)} />
          {' '}show mask
        </label>
      </div>

      <div className="slider-grid">
        <label className="slider-row"><span>Brush size</span>
          <input type="range" min={6} max={90} value={brushSize} aria-label="Brush size"
            onChange={(e) => setBrushSize(Number(e.target.value))} />
          <output>{brushSize}</output></label>
        <label className="slider-row"><span>Feather</span>
          <input type="range" min={0} max={8} value={feather} aria-label="Mask feather"
            onChange={(e) => setFeather(Number(e.target.value))} />
          <output>{feather}px</output></label>
        <label className="slider-row"><span>Sensitivity</span>
          <input type="range" min={0} max={100} value={sensitivity} aria-label="Selection sensitivity"
            onChange={(e) => setSensitivity(Number(e.target.value))} />
          <output>{sensitivity}</output></label>
      </div>

      <div className="sub-head"><strong>Remove / background</strong>
        <button className="mini-btn" disabled={!hasMask} onClick={runRemove}>
          Remove selected (inpaint)
        </button>
        <select value={bgKind} aria-label="Background kind"
          onChange={(e) => setBgKind(e.target.value as BgKind)}>
          <option value="blur">Blurred original</option>
          <option value="colour">Solid colour</option>
          <option value="gradient">Gradient</option>
          <option value="transparent">Transparent (cutout)</option>
        </select>
        {(bgKind === 'colour' || bgKind === 'gradient') && (
          <input type="color" value={bgColour} aria-label="Background colour"
            onChange={(e) => setBgColour(e.target.value)} />
        )}
        {bgKind === 'gradient' && (
          <input type="color" value={bgColour2} aria-label="Gradient end colour"
            onChange={(e) => setBgColour2(e.target.value)} />
        )}
        <button className="mini-btn" disabled={!hasMask} onClick={runReplaceBackground}>
          Replace background
        </button>
      </div>

      <div className="sub-head">
        <button className="mini-btn" disabled={!undoCount} onClick={() => {
          const prev = undoRef.current[undoRef.current.length - 1]
          undoRef.current = undoRef.current.slice(0, -1)
          setUndoCount(undoRef.current.length)
          if (prev) { setImage(prev, imageName, true); setStatus('Undone.') }
        }}>Undo</button>
        <button className="mini-btn" onClick={() => {
          if (originalRef.current) {
            pushUndo(); setImage(originalRef.current, imageName, true); setMask(null)
            setStatus('Reset to original.')
          }
        }}>Reset</button>
        <button className="mini-btn" onClick={() => {
          undoRef.current = []; setUndoCount(0); setMask(null)
          setImage(makeDemoImage(), 'demo scene')
          setStatus('Demo scene restored — try Select subject, then brush the SALE sign and Remove.')
        }}>Demo scene</button>
      </div>
      <small className="muted" role="status">{status}</small>
      <br />
      <small className="muted">
        Classical local algorithms (no model download): subject select is best on a
        clear subject vs background; remove reconstructs texture/gradient, it does
        not invent occluded detail.
      </small>
    </section>
  )
}
