import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Eraser, Highlighter, List, MousePointer2, Pencil, Undo2 } from 'lucide-react'
import type { Annotation, AnnotationHighlight } from '../../types'
import { annotationColors, annotationStrokePixels } from './anchor'
import type { AnnotationToolName } from './useAnnotations'
import './Annotations.css'

const toolButtons: { id: AnnotationToolName; label: string; icon: typeof Pencil }[] = [
  { id: 'browse', label: '浏览', icon: MousePointer2 },
  { id: 'pen', label: '画笔', icon: Pencil },
  { id: 'highlight', label: '高亮批注', icon: Highlighter },
  { id: 'eraser', label: '橡皮擦', icon: Eraser },
]

function annotationSortOffset(item: Annotation) {
  return item.kind === 'highlight' ? (item.data as AnnotationHighlight).start : Number.MAX_SAFE_INTEGER
}

function truncateAnchorText(text: string, max = 40) {
  const clean = text.replace(/\s+/g, ' ').trim()
  const chars = [...clean]
  if (chars.length <= max) return clean
  return `${chars.slice(0, max).join('')}…`
}

export function AnnotationToolbar({ tool, setTool, color, setColor, strokePixels, setStrokePixels, canUndo, onUndo, onDone, staleCount, onClearStale, items = [], staleIds = [], onJump }: {
  tool: AnnotationToolName
  setTool: (tool: AnnotationToolName) => void
  color: string
  setColor: (color: string) => void
  strokePixels: number
  setStrokePixels: (pixels: number) => void
  canUndo: boolean
  onUndo: () => void
  onDone: () => void
  staleCount: number
  onClearStale: () => void
  items?: Annotation[]
  staleIds?: string[]
  onJump?: (id: string) => void
}) {
  const [overviewOpen, setOverviewOpen] = useState(false)
  const [activeId, setActiveId] = useState<string | null>(null)
  const [overviewMaxHeight, setOverviewMaxHeight] = useState<number | null>(null)
  const overviewId = useId()
  const anchorRef = useRef<HTMLDivElement>(null)
  const toolbarRef = useRef<HTMLDivElement>(null)
  const overviewButtonRef = useRef<HTMLButtonElement>(null)
  const showColors = tool === 'pen' || tool === 'highlight'
  const staleSet = useMemo(() => new Set(staleIds), [staleIds])
  const sortedItems = useMemo(() => [...items].sort((a, b) => {
    if (a.anchorLine !== b.anchorLine) return a.anchorLine - b.anchorLine
    const offsetDiff = annotationSortOffset(a) - annotationSortOffset(b)
    if (offsetDiff !== 0) return offsetDiff
    return a.createdAt.localeCompare(b.createdAt)
  }), [items])

  useEffect(() => {
    if (!overviewOpen) { setOverviewMaxHeight(null); return }
    const updateMaxHeight = () => {
      const toolbar = toolbarRef.current
      const container = anchorRef.current?.closest<HTMLElement>('.preview-area')
      if (!toolbar || !container) return
      const containerRect = container.getBoundingClientRect()
      const toolbarRect = toolbar.getBoundingClientRect()
      if (!containerRect.height || !toolbarRect.height) return
      const available = Math.floor(containerRect.bottom - toolbarRect.bottom - 16)
      setOverviewMaxHeight(Math.min(360, Math.max(110, available)))
    }
    updateMaxHeight()
    const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateMaxHeight) : null
    if (anchorRef.current?.closest('.preview-area')) resize?.observe(anchorRef.current.closest('.preview-area')!)
    if (toolbarRef.current) resize?.observe(toolbarRef.current)
    window.addEventListener('resize', updateMaxHeight)
    return () => {
      resize?.disconnect()
      window.removeEventListener('resize', updateMaxHeight)
    }
  }, [overviewOpen, tool, staleCount])

  useEffect(() => {
    if (!overviewOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setOverviewOpen(false)
      overviewButtonRef.current?.focus()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [overviewOpen])

  useEffect(() => {
    if (activeId && !items.some(item => item.id === activeId)) setActiveId(null)
  }, [activeId, items])

  return <div ref={anchorRef} className="annotation-toolbar-anchor">
    <div ref={toolbarRef} className="annotation-toolbar" role="toolbar" aria-label="标注工具">
      <button
        ref={overviewButtonRef}
        type="button"
        aria-label="总览"
        aria-expanded={overviewOpen}
        aria-controls={overviewOpen ? overviewId : undefined}
        onClick={() => setOverviewOpen(open => !open)}
      >
        <List size={15} />总览
      </button>
      {toolButtons.map(item => {
        const Icon = item.icon
        return <button key={item.id} type="button" aria-label={item.label} aria-pressed={tool === item.id} onClick={() => setTool(item.id)}><Icon size={15} />{item.label}</button>
      })}
      {showColors && <span className="annotation-swatches" aria-label="标注颜色">{annotationColors.map(value => <button key={value} type="button" className="annotation-swatch" style={{ background: value }} aria-label={`颜色 ${value}`} aria-pressed={color === value} onClick={() => setColor(value)} />)}</span>}
      {tool === 'pen' && <span className="annotation-widths" aria-label="画笔粗细">{annotationStrokePixels.map(value => <button key={value} type="button" aria-label={value === 2 ? '细线' : value === 4 ? '中等' : '粗线'} aria-pressed={strokePixels === value} onClick={() => setStrokePixels(value)}><i style={{ height: value }} /></button>)}</span>}
      {staleCount > 0 && <button type="button" onClick={onClearStale}>清除 {staleCount} 条失效标注</button>}
      <button type="button" aria-label="撤销" disabled={!canUndo} onClick={onUndo}><Undo2 size={15} />撤销</button>
      <button type="button" onClick={onDone}>完成</button>
    </div>
    {overviewOpen && <div id={overviewId} className="annotation-overview" role="region" aria-label="标注总览" style={overviewMaxHeight !== null ? { maxHeight: overviewMaxHeight } : undefined}>
      {sortedItems.length === 0 ? <div className="annotation-overview-empty">暂无标注</div> : <ul className="annotation-overview-list">
        {sortedItems.map(item => {
          const isStale = staleSet.has(item.id)
          const highlight = item.kind === 'highlight' ? (item.data as AnnotationHighlight) : null
          const comment = item.comment.trim()
          const text = highlight ? (highlight.quote.trim() || item.anchorText || '高亮标注') : (truncateAnchorText(item.anchorText) || '画笔标注')
          const isCurrent = !isStale && activeId === item.id
          return <li key={item.id}>
            <button
              type="button"
              className="annotation-overview-item"
              disabled={isStale}
              aria-current={isCurrent ? 'location' : undefined}
              onClick={() => {
                setActiveId(item.id)
                onJump?.(item.id)
              }}
            >
              <span className="annotation-overview-color" style={{ background: item.color }} aria-hidden="true" />
              <span className="annotation-overview-body">
                <span className="annotation-overview-text">{text}</span>
                {highlight && comment && <span className="annotation-overview-comment">{comment}</span>}
              </span>
              {isStale && <span className="annotation-overview-stale">已失效</span>}
            </button>
          </li>
        })}
      </ul>}
    </div>}
  </div>
}
