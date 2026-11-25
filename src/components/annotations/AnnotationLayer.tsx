import { useEffect, useImperativeHandle, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent, Ref } from 'react'
import type { Annotation, AnnotationHighlight, AnnotationStroke } from '../../types'
import { anchorFingerprint, blockText, fromAnchorPoint, highlightStyleName, locateAnchor, offsetsToRange, rangeToOffsets, resolveHighlight, strokeWidthRatio, toAnchorPoint } from './anchor'
import type { AnnotationDraft, AnnotationToolName } from './useAnnotations'
import './Annotations.css'

export type AnnotationLayerHandle = {
  scrollTo: (id: string) => void
}

type Draft = { block: HTMLElement; anchorLine: number; anchorText: string; points: [number, number][] }
type SelectionDraft = { anchorLine: number; anchorText: string; start: number; end: number; quote: string; top: number; left: number; writing: boolean; comment: string }
type StrokeView = { id: string; color: string; width: number; points: [number, number][] }
type HighlightView = { id: string; color: string; comment: string; bubble: { x: number; y: number } | null; rects: { x: number; y: number; width: number; height: number }[] }
type CachedBlock = { text: string; fingerprint: string }
type AnchorElement = { line: number; element: HTMLElement; getText: () => string; getFingerprint: () => string }
type PaintedHighlight = { range: Range; color: string; styleName: string }
type ResolvedEntry =
  | { id: string; kind: 'stroke'; color: string; element: HTMLElement; width: number; points: [number, number][] }
  | { id: string; kind: 'highlight'; color: string; comment: string; element: HTMLElement; range: Range }

const highlightSupported = typeof Highlight !== 'undefined' && typeof CSS !== 'undefined' && Boolean(CSS.highlights)

export function AnnotationLayer({ ref, items, tool, color, strokePixels, animations = true, onCreate, onUpdate, onDelete, onStaleChange }: {
  ref?: Ref<AnnotationLayerHandle>
  items: Annotation[]
  tool: AnnotationToolName | null
  color: string
  strokePixels: number
  animations?: boolean
  onCreate: (draft: AnnotationDraft) => Promise<Annotation>
  onUpdate: (id: string, comment: string) => Promise<void>
  onDelete: (id: string) => Promise<void>
  onStaleChange?: (ids: string[]) => void
}) {
  const layerRef = useRef<HTMLDivElement>(null)
  const hits = useRef<{ id: string; range: Range }[]>([])
  const painted = useRef(new Map<string, PaintedHighlight>())
  const blockCache = useRef(new WeakMap<HTMLElement, CachedBlock>())
  const resolvedRef = useRef<ResolvedEntry[]>([])
  const staleLinesRef = useRef(new Set<number>())
  const reported = useRef('')
  const flashRef = useRef<{ element: HTMLElement; timer: number } | null>(null)
  const animationsRef = useRef(animations)
  animationsRef.current = animations
  const [strokes, setStrokes] = useState<StrokeView[]>([])
  const [highlights, setHighlights] = useState<HighlightView[]>([])
  const strokesRef = useRef<StrokeView[]>([])
  const highlightsRef = useRef<HighlightView[]>([])
  const [draft, setDraft] = useState<Draft | null>(null)
  const [selection, setSelection] = useState<SelectionDraft | null>(null)
  const [editor, setEditor] = useState<{ id: string; value: string } | null>(null)
  const readOnly = tool == null

  useEffect(() => {
    const layer = layerRef.current
    const root = layer?.parentElement
    if (!layer || !root || items.length === 0) {
      resolvedRef.current = []
      staleLinesRef.current.clear()
      strokesRef.current = []
      highlightsRef.current = []
      setStrokes(prev => prev.length ? [] : prev)
      setHighlights(prev => prev.length ? [] : prev)
      hits.current = []
      clearPaintedHighlights(painted.current)
      return
    }
    const readBlock = (element: HTMLElement): CachedBlock => {
      const cached = blockCache.current.get(element)
      if (cached) return cached
      const text = blockText(element)
      const entry = { text, fingerprint: anchorFingerprint(text) }
      blockCache.current.set(element, entry)
      return entry
    }
    const measureLayout = () => {
      const entries = resolvedRef.current
      const rootRect = root.getBoundingClientRect()
      const layerRect = layer.getBoundingClientRect()
      const nextStrokes: StrokeView[] = []
      const nextHighlights: HighlightView[] = []
      const nextHits: { id: string; range: Range }[] = []
      for (const entry of entries) {
        if (entry.kind === 'stroke') {
          nextStrokes.push({
            id: entry.id,
            color: entry.color,
            width: entry.width * rootRect.width,
            points: toLayerPoints(rootRect, layerRect, entry.element, entry.points),
          })
          continue
        }
        const rects = highlightSupported ? [] : clientRects(entry.range, layerRect)
        const end = typeof entry.range.getBoundingClientRect === 'function' ? entry.range.getBoundingClientRect() : null
        nextHighlights.push({
          id: entry.id,
          color: entry.color,
          comment: entry.comment,
          rects,
          bubble: end && (end.width || end.height) ? { x: end.right - layerRect.left, y: end.top - layerRect.top } : null,
        })
        nextHits.push({ id: entry.id, range: entry.range })
      }
      hits.current = nextHits
      if (!strokesEqual(strokesRef.current, nextStrokes)) {
        strokesRef.current = nextStrokes
        setStrokes(nextStrokes)
      }
      if (!highlightsEqual(highlightsRef.current, nextHighlights)) {
        highlightsRef.current = nextHighlights
        setHighlights(nextHighlights)
      }
    }
    const resolveAndMeasure = () => {
      const { anchors, byLine } = collectAnchors(root, readBlock)
      const nextResolved: ResolvedEntry[] = []
      const stale: string[] = []
      const nextStaleLines = new Set<number>()
      const nextPainted = new Map<string, PaintedHighlight>()
      for (const item of items) {
        const anchor = locateAnchor(anchors, item.anchorLine, item.anchorText, byLine)
        if (!anchor) {
          stale.push(item.id)
          nextStaleLines.add(item.anchorLine)
          continue
        }
        if (item.kind === 'stroke') {
          const data = item.data as AnnotationStroke
          if (!data.points?.length) {
            stale.push(item.id)
            nextStaleLines.add(item.anchorLine)
            continue
          }
          nextResolved.push({ id: item.id, kind: 'stroke', color: item.color, element: anchor.element, width: data.width, points: data.points })
          continue
        }
        const data = item.data as AnnotationHighlight
        const resolved = resolveHighlight(anchor.getText(), data.start, data.end, data.quote)
        const candidateRange = resolved ? offsetsToRange(anchor.element, resolved.start, resolved.end) : null
        if (!candidateRange) {
          stale.push(item.id)
          nextStaleLines.add(item.anchorLine)
          continue
        }
        const activeRange = syncHighlightEntry(item.id, candidateRange, item.color, painted.current, nextPainted)
        nextResolved.push({ id: item.id, kind: 'highlight', color: item.color, comment: item.comment, element: anchor.element, range: activeRange })
      }
      prunePaintedHighlights(painted.current, nextPainted)
      painted.current = nextPainted
      resolvedRef.current = nextResolved
      staleLinesRef.current = nextStaleLines
      measureLayout()
      const key = stale.join('\n')
      if (reported.current !== key) {
        reported.current = key
        onStaleChange?.(stale)
      }
    }
    let frame = 0
    let observerTimer = 0
    let pendingResolve = false
    const flushFrame = () => {
      frame = 0
      const shouldResolve = pendingResolve
      pendingResolve = false
      if (shouldResolve) resolveAndMeasure()
      else measureLayout()
    }
    const scheduleImmediateResolve = () => {
      pendingResolve = true
      if (observerTimer) {
        window.clearTimeout(observerTimer)
        observerTimer = 0
      }
      if (frame) return
      frame = requestAnimationFrame(flushFrame)
    }
    const scheduleObserver = (needsResolve: boolean) => {
      if (needsResolve) pendingResolve = true
      if (observerTimer) return
      observerTimer = window.setTimeout(() => {
        observerTimer = 0
        if (frame) return
        frame = requestAnimationFrame(flushFrame)
      }, 100)
    }
    scheduleImmediateResolve()
    const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => scheduleObserver(false)) : null
    resize?.observe(root)
    const mutations = new MutationObserver(records => {
      if (records.every(record => layer.contains(record.target))) return
      let needsResolve = false
      for (const record of records) {
        if (layer.contains(record.target)) continue
        const targetEl = record.target instanceof Element ? record.target : record.target.parentElement
        const block = targetEl?.closest<HTMLElement>('[data-source-line]') ?? null
        if (block) blockCache.current.delete(block)
        if (isIgnoredCodeOrMermaidMutation(record, targetEl)) {
          const blockLine = block ? Number(block.dataset.sourceLine) : NaN
          const touchesAnnotated = (block !== null && resolvedRef.current.some(entry => entry.element === block))
            || (Number.isInteger(blockLine) && (resolvedRef.current.some(entry => Number(entry.element.dataset.sourceLine) === blockLine) || staleLinesRef.current.has(blockLine)))
          if (!touchesAnnotated) continue
        }
        needsResolve = true
      }
      if (needsResolve) scheduleObserver(true)
    })
    mutations.observe(root, { childList: true, subtree: true, characterData: true })
    return () => {
      if (observerTimer) window.clearTimeout(observerTimer)
      if (frame) cancelAnimationFrame(frame)
      resize?.disconnect()
      mutations.disconnect()
    }
  }, [items, onStaleChange])

  useEffect(() => () => {
    clearPaintedHighlights(painted.current)
    if (flashRef.current) {
      window.clearTimeout(flashRef.current.timer)
      flashRef.current.element.classList.remove('annotation-locate-flash')
      flashRef.current = null
    }
  }, [])

  useImperativeHandle(ref, () => ({
    scrollTo(id: string) {
      const entry = resolvedRef.current.find(item => item.id === id)
      if (!entry) return
      const layer = layerRef.current
      const root = layer?.parentElement
      const container = layer?.closest<HTMLElement>('.preview-area')
      const prefersReduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
      const animate = animationsRef.current && !prefersReduced
      const behavior: ScrollBehavior = animate ? 'smooth' : 'auto'

      let targetClientY: number | null = null
      if (entry.kind === 'highlight') {
        const firstRect = typeof entry.range.getClientRects === 'function' ? entry.range.getClientRects()[0] : undefined
        const rect = firstRect ?? (typeof entry.range.getBoundingClientRect === 'function' ? entry.range.getBoundingClientRect() : null)
        if (rect && (rect.width > 0 || rect.height > 0)) targetClientY = rect.top
      } else {
        const rootRect = root?.getBoundingClientRect()
        const blockRect = entry.element.getBoundingClientRect()
        const first = entry.points[0]
        if (first && rootRect && (rootRect.width > 0 || rootRect.height > 0) && (blockRect.width > 0 || blockRect.height > 0)) {
          targetClientY = fromAnchorPoint(rootRect, blockRect.top, first).y
        }
      }

      const containerRect = container?.getBoundingClientRect()
      if (targetClientY !== null && container && containerRect && (containerRect.width > 0 || containerRect.height > 0) && typeof container.scrollTo === 'function') {
        const toolbarRect = container.querySelector<HTMLElement>('.annotation-toolbar')?.getBoundingClientRect()
        const toolbarOffset = toolbarRect && (toolbarRect.height > 0 || toolbarRect.width > 0) ? toolbarRect.height + 24 : 24
        const top = Math.max(0, container.scrollTop + (targetClientY - containerRect.top) - toolbarOffset)
        container.scrollTo({ top, behavior })
      } else {
        entry.element.scrollIntoView?.({ block: 'center', behavior })
      }

      if (flashRef.current) {
        window.clearTimeout(flashRef.current.timer)
        flashRef.current.element.classList.remove('annotation-locate-flash')
        flashRef.current = null
      }
      if (animate) {
        void entry.element.offsetWidth
        entry.element.classList.add('annotation-locate-flash')
        const timer = window.setTimeout(() => {
          entry.element.classList.remove('annotation-locate-flash')
          if (flashRef.current?.timer === timer) flashRef.current = null
        }, 1400)
        flashRef.current = { element: entry.element, timer }
      }
    },
  }), [])

  useEffect(() => { if (tool !== 'highlight') setSelection(null) }, [tool])
  useEffect(() => {
    if (tool !== 'highlight') return
    const onUp = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest('.annotation-toolbar-anchor')) return
      const layer = layerRef.current
      const root = layer?.parentElement
      if (!layer || !root) return
      const selected = document.getSelection()
      if (!selected || selected.isCollapsed || selected.rangeCount === 0) return
      const range = selected.getRangeAt(0)
      const start = sourceBlock(range.startContainer, root)
      const end = sourceBlock(range.endContainer, root)
      if (!start || start !== end) { setSelection(null); return }
      const offsets = rangeToOffsets(start, range)
      const line = Number(start.dataset.sourceLine)
      if (!offsets || !Number.isInteger(line)) { setSelection(null); return }
      const rect = range.getBoundingClientRect()
      const layerRect = layer.getBoundingClientRect()
      setSelection({ anchorLine: line, anchorText: anchorFingerprint(blockText(start)), ...offsets, top: rect.bottom - layerRect.top + 6, left: Math.max(0, rect.left - layerRect.left), writing: false, comment: '' })
    }
    document.addEventListener('pointerup', onUp)
    return () => document.removeEventListener('pointerup', onUp)
  }, [tool])

  useEffect(() => {
    if (tool !== 'eraser') return
    const root = layerRef.current?.parentElement
    if (!root) return
    const onClick = (event: MouseEvent) => {
      const target = event.target
      if (target instanceof Element && target.closest('.annotation-stroke, .annotation-bubble, .annotation-popover')) return
      const hit = hits.current.find(item => rectsContain(item.range.getClientRects(), event.clientX, event.clientY))
      if (hit) { event.preventDefault(); event.stopPropagation(); void onDelete(hit.id) }
    }
    root.addEventListener('click', onClick, true)
    return () => root.removeEventListener('click', onClick, true)
  }, [tool, onDelete, highlights])

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (tool !== 'pen' || event.button !== 0) return
    const target = event.target
    if (target instanceof Element && target.closest('.annotation-popover, .annotation-bubble')) return
    const root = event.currentTarget.parentElement
    if (!root) return
    const block = blockAtPoint(root, event.clientX, event.clientY)
    const line = Number(block?.dataset.sourceLine)
    if (!block || !Number.isInteger(line)) return
    event.currentTarget.setPointerCapture(event.pointerId)
    const point = toAnchorPoint(root.getBoundingClientRect(), block.getBoundingClientRect().top, event.clientX, event.clientY)
    setDraft({ block, anchorLine: line, anchorText: anchorFingerprint(blockText(block)), points: [point] })
  }
  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (!draft || !event.currentTarget.hasPointerCapture(event.pointerId)) return
    const root = event.currentTarget.parentElement
    if (!root) return
    const point = toAnchorPoint(root.getBoundingClientRect(), draft.block.getBoundingClientRect().top, event.clientX, event.clientY)
    setDraft(current => {
      if (!current) return current
      const last = current.points[current.points.length - 1]
      if (last && Math.hypot(point[0] - last[0], point[1] - last[1]) < 0.002) return current
      return { ...current, points: [...current.points, point] }
    })
  }
  function onPointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    if (!draft) return
    const root = event.currentTarget.parentElement
    const finished = draft
    setDraft(null)
    if (!root) return
    const ratio = strokeWidthRatio(strokePixels, root.getBoundingClientRect().width)
    void onCreate({ kind: 'stroke', anchorLine: finished.anchorLine, anchorText: finished.anchorText, color, data: { points: finished.points, width: ratio }, comment: '' }).catch(() => {})
  }

  async function createHighlight() {
    if (!selection) return
    const next = selection
    setSelection(null)
    document.getSelection()?.removeAllRanges()
    await onCreate({ kind: 'highlight', anchorLine: next.anchorLine, anchorText: next.anchorText, color, data: { start: next.start, end: next.end, quote: next.quote }, comment: next.comment }).catch(() => {})
  }

  const draftPoints = draft && layerRef.current?.parentElement ? toLayerPoints(layerRef.current.parentElement.getBoundingClientRect(), layerRef.current.getBoundingClientRect(), draft.block, draft.points) : []
  const activeEditor = editor ? highlights.find(item => item.id === editor.id) : undefined

  return <div ref={layerRef} className={`annotation-layer${tool === 'pen' ? ' is-pen' : tool === 'eraser' ? ' is-eraser' : ' is-idle'}`} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp}>
    <svg className="annotation-strokes" aria-hidden="true">
      {strokes.map(stroke => <StrokeShape key={stroke.id} stroke={stroke} eraser={tool === 'eraser'} onDelete={() => void onDelete(stroke.id)} />)}
      {draftPoints.length > 0 && <StrokeShape stroke={{ id: 'draft', color, width: strokePixels, points: draftPoints }} />}
    </svg>
    {highlights.map(item => <span key={item.id}>
      {item.rects.map((rect, index) => <span key={index} className="annotation-highlight-rect" style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height, background: item.color }} />)}
      {item.bubble && (!readOnly || item.comment) && <button type="button" className="annotation-bubble" style={{ left: item.bubble.x, top: item.bubble.y, color: item.color }} aria-label={item.comment ? '查看批注' : '添加批注'} onPointerDown={event => event.stopPropagation()} onClick={() => setEditor({ id: item.id, value: item.comment })}>{item.comment ? '注' : '+'}</button>}
    </span>)}
    {activeEditor && activeEditor.bubble && editor && <form className="annotation-popover" style={{ left: activeEditor.bubble.x, top: activeEditor.bubble.y + 18 }} onPointerDown={event => event.stopPropagation()} onSubmit={event => { event.preventDefault(); if (readOnly) return; void onUpdate(editor.id, editor.value).then(() => setEditor(null)).catch(() => {}) }}>
      {readOnly ? <p>{activeEditor.comment}</p> : <>
        <label className="field-label" htmlFor={`annotation-${activeEditor.id}`}>批注</label>
        <textarea id={`annotation-${activeEditor.id}`} value={editor.value} maxLength={2000} onChange={event => setEditor({ id: activeEditor.id, value: event.target.value })} />
        <div className="annotation-popover-actions">
          <button type="button" className="button danger" onClick={() => { const id = activeEditor.id; setEditor(null); void onDelete(id) }}>删除</button>
          <button type="submit" className="button primary">保存</button>
        </div>
      </>}
      {readOnly && <button type="button" className="button" onClick={() => setEditor(null)}>关闭</button>}
    </form>}
    {selection && <div className="annotation-popover" style={{ left: selection.left, top: selection.top }} onPointerDown={event => event.stopPropagation()}>
      {selection.writing ? <>
        <label className="field-label" htmlFor="annotation-new-comment">批注</label>
        <textarea id="annotation-new-comment" autoFocus value={selection.comment} maxLength={2000} onChange={event => setSelection({ ...selection, comment: event.target.value })} />
        <div className="annotation-popover-actions">
          <button type="button" className="button" onClick={() => setSelection({ ...selection, writing: false, comment: '' })}>取消</button>
          <button type="button" className="button primary" onClick={() => void createHighlight()}>保存高亮</button>
        </div>
      </> : <div className="annotation-popover-actions">
        <button type="button" className="button primary" onClick={() => void createHighlight()}>高亮</button>
        <button type="button" className="button" onClick={() => setSelection({ ...selection, writing: true })}>添加批注</button>
      </div>}
    </div>}
  </div>
}

function StrokeShape({ stroke, eraser = false, onDelete }: { stroke: StrokeView; eraser?: boolean; onDelete?: () => void }) {
  const [first, ...rest] = stroke.points
  if (!first) return null
  const handlers = eraser ? { onPointerDown: (event: ReactPointerEvent) => { event.preventDefault(); event.stopPropagation(); onDelete?.() } } : {}
  if (!rest.length) return <circle className="annotation-stroke" cx={first[0]} cy={first[1]} r={Math.max(stroke.width / 2, 1)} fill={stroke.color} {...handlers} />
  return <polyline className="annotation-stroke" points={stroke.points.map(point => point.join(',')).join(' ')} fill="none" stroke={stroke.color} strokeWidth={stroke.width} strokeLinecap="round" strokeLinejoin="round" {...handlers} />
}

function collectAnchors(root: HTMLElement, readBlock: (element: HTMLElement) => CachedBlock): { anchors: AnchorElement[]; byLine: Map<number, AnchorElement[]> } {
  const anchors: AnchorElement[] = []
  const byLine = new Map<number, AnchorElement[]>()
  for (const element of root.querySelectorAll<HTMLElement>('[data-source-line]')) {
    if (element.closest('.annotation-layer')) continue
    const line = Number(element.dataset.sourceLine)
    if (!Number.isInteger(line) || line < 1) continue
    const entry: AnchorElement = {
      line,
      element,
      getText: () => readBlock(element).text,
      getFingerprint: () => readBlock(element).fingerprint,
    }
    anchors.push(entry)
    const list = byLine.get(line)
    if (list) list.push(entry)
    else byLine.set(line, [entry])
  }
  return { anchors, byLine }
}

function isIgnoredCodeOrMermaidMutation(record: MutationRecord, targetEl: Element | null) {
  if (!targetEl) return false
  if (targetEl.closest('.code-highlight, .code-copy, .mermaid-block, .mermaid-fallback')) return true
  if (targetEl.classList.contains('code-block')) return true
  if (targetEl.hasAttribute('data-source-line')) {
    const nodes = [...record.addedNodes, ...record.removedNodes]
    if (nodes.length > 0 && nodes.every(node => node instanceof Element && (node.classList.contains('mermaid-block') || node.classList.contains('mermaid-fallback')))) {
      return true
    }
  }
  return false
}

function sourceBlock(node: Node, root: HTMLElement) {
  const element = node instanceof Element ? node : node.parentElement
  const block = element?.closest<HTMLElement>('[data-source-line]')
  if (!block || !root.contains(block) || block.closest('.annotation-layer')) return null
  return block
}

function blockAtPoint(root: HTMLElement, x: number, y: number) {
  let best: HTMLElement | null = null
  let bestArea = Infinity
  let nearest: HTMLElement | null = null
  let nearestDistance = Infinity
  for (const element of root.querySelectorAll<HTMLElement>('[data-source-line]')) {
    if (element.closest('.annotation-layer')) continue
    const line = Number(element.dataset.sourceLine)
    if (!Number.isInteger(line) || line < 1) continue
    const rect = element.getBoundingClientRect()
    if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
      const area = Math.max(rect.width * rect.height, 1)
      if (area <= bestArea) { best = element; bestArea = area }
    }
    if (!best) {
      const distance = y < rect.top ? rect.top - y : Math.max(0, y - rect.bottom)
      if (distance < nearestDistance) { nearest = element; nearestDistance = distance }
    }
  }
  return best ?? nearest
}

function toLayerPoints(root: DOMRect, layer: DOMRect, block: HTMLElement, points: [number, number][]) {
  const blockTop = block.getBoundingClientRect().top
  return points.map(point => {
    const client = fromAnchorPoint(root, blockTop, point)
    return [client.x - layer.left, client.y - layer.top] as [number, number]
  })
}

function clientRects(range: Range, layer: DOMRect) {
  if (typeof range.getClientRects !== 'function') return []
  return [...range.getClientRects()].map(rect => ({ x: rect.left - layer.left, y: rect.top - layer.top, width: rect.width, height: rect.height }))
}

function rectsContain(rects: DOMRectList, x: number, y: number) {
  return [...rects].some(rect => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom)
}

function sameRange(left: Range, right: Range) {
  return left.startContainer === right.startContainer &&
    left.startOffset === right.startOffset &&
    left.endContainer === right.endContainer &&
    left.endOffset === right.endOffset
}

function syncHighlightEntry(
  id: string,
  range: Range,
  color: string,
  prevMap: Map<string, PaintedHighlight>,
  nextMap: Map<string, PaintedHighlight>
): Range {
  const prev = prevMap.get(id)
  const styleName = highlightStyleName(color)
  if (prev && prev.color === color && sameRange(prev.range, range)) {
    nextMap.set(id, prev)
    return prev.range
  }
  if (highlightSupported) {
    if (prev) CSS.highlights.get(prev.styleName)?.delete(prev.range)
    let highlight = CSS.highlights.get(styleName)
    if (!highlight) {
      highlight = new Highlight()
      CSS.highlights.set(styleName, highlight)
    }
    highlight.add(range)
  }
  nextMap.set(id, { range, color, styleName })
  return range
}

function prunePaintedHighlights(prevMap: Map<string, PaintedHighlight>, nextMap: Map<string, PaintedHighlight>) {
  if (!highlightSupported) return
  for (const [id, prev] of prevMap) {
    if (!nextMap.has(id)) CSS.highlights.get(prev.styleName)?.delete(prev.range)
  }
}

function clearPaintedHighlights(map: Map<string, PaintedHighlight>) {
  if (highlightSupported) {
    for (const entry of map.values()) CSS.highlights.get(entry.styleName)?.delete(entry.range)
  }
  map.clear()
}

function strokesEqual(prev: StrokeView[], next: StrokeView[]) {
  if (prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i], b = next[i]
    if (a.id !== b.id || a.color !== b.color || a.width !== b.width || a.points.length !== b.points.length) return false
    for (let j = 0; j < a.points.length; j++) {
      if (a.points[j][0] !== b.points[j][0] || a.points[j][1] !== b.points[j][1]) return false
    }
  }
  return true
}

function highlightsEqual(prev: HighlightView[], next: HighlightView[]) {
  if (prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i], b = next[i]
    if (a.id !== b.id || a.color !== b.color || a.comment !== b.comment) return false
    if ((a.bubble === null) !== (b.bubble === null)) return false
    if (a.bubble && b.bubble && (a.bubble.x !== b.bubble.x || a.bubble.y !== b.bubble.y)) return false
    if (a.rects.length !== b.rects.length) return false
    for (let j = 0; j < a.rects.length; j++) {
      const ra = a.rects[j], rb = b.rects[j]
      if (ra.x !== rb.x || ra.y !== rb.y || ra.width !== rb.width || ra.height !== rb.height) return false
    }
  }
  return true
}
