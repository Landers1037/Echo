import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import CodeMirror from '@uiw/react-codemirror'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { languages } from '@codemirror/language-data'
import { Decoration, Direction, EditorView, keymap, layer, RectangleMarker } from '@codemirror/view'
import type { DecorationSet, ViewUpdate } from '@codemirror/view'
import { Annotation, Compartment, EditorState, Prec, StateEffect, StateField, Transaction, type Extension } from '@codemirror/state'
import { NoteAiSession } from '../agent/editorSession'
import { autocompletion } from '@codemirror/autocomplete'
import { searchKeymap } from '@codemirror/search'
import { Bold, Italic, Heading, Strikethrough, Underline, Quote, List, ListOrdered, ListTodo, Link, FileSymlink, ImagePlus, Shapes, Code, Code2, Table2, SquareStack, Undo2, Redo2, LoaderCircle, RefreshCw, X, Workflow, FileCode2, Terminal } from 'lucide-react'
import { undo, redo } from '@codemirror/commands'
import { bindingFor, formatShortcut, shortcutBindings } from '../shortcuts'
import { ECHO_CARD_TEMPLATES, type EchoCardKind } from '../remarkEchoCards'
import { ECHO_COMMAND_TEMPLATE } from '../remarkEchoCommands'
import { EditorContextMenu, type EditorContextMenuItem } from './EditorContextMenu'

const cardInsertItems: { id: EchoCardKind; label: string }[] = [
  { id: 'card', label: '普通卡片' },
  { id: 'htabs', label: '横向切换卡片' },
  { id: 'vtabs', label: '纵向切换卡片' },
  { id: 'accordion', label: '手风琴卡片' },
  { id: 'carousel', label: '轮播卡片' },
]

const aiAnnotation = Annotation.define<true>()
const setAiHighlight = StateEffect.define<DecorationSet>()
const aiEditMark = Decoration.mark({ class: 'cm-ai-edit' })
function selectionOrigin(view: EditorView) {
  const rect = view.scrollDOM.getBoundingClientRect()
  const left = view.textDirection === Direction.LTR ? rect.left : rect.right - view.scrollDOM.clientWidth * view.scaleX
  return { left: left - view.scrollDOM.scrollLeft * view.scaleX, top: rect.top - view.scrollDOM.scrollTop * view.scaleY }
}

function textSelectionMarkers(view: EditorView) {
  const markers: RectangleMarker[] = []
  const origin = selectionOrigin(view)
  for (const range of view.state.selection.ranges) {
    if (range.empty || range.to <= view.viewport.from || range.from >= view.viewport.to) continue
    let pos = Math.max(range.from, view.viewport.from)
    const end = Math.min(range.to, view.viewport.to)
    while (pos < end) {
      const line = view.state.doc.lineAt(pos)
      const from = Math.max(pos, range.from)
      const to = Math.min(line.to, end)
      if (from < to) appendTextSelection(view, origin, from, to, markers)
      pos = line.to + 1
    }
  }
  return markers
}

function appendTextSelection(view: EditorView, origin: { left: number; top: number }, from: number, to: number, markers: RectangleMarker[]) {
  const start = view.domAtPos(from)
  const end = view.domAtPos(to)
  const range = document.createRange()
  try {
    range.setStart(start.node, start.offset)
    range.setEnd(end.node, end.offset)
  } catch {
    const startCoords = view.coordsAtPos(from)
    const endCoords = view.coordsAtPos(to)
    if (!startCoords || !endCoords) return
    markers.push(new RectangleMarker('cm-selectionBackground', startCoords.left - origin.left, Math.min(startCoords.top, endCoords.top) - origin.top, Math.max(0, endCoords.right - startCoords.left), Math.max(startCoords.bottom, endCoords.bottom) - Math.min(startCoords.top, endCoords.top)))
    return
  }
  const boxes = range.getClientRects()
  for (let index = 0; index < boxes.length; index++) {
    const box = boxes[index]
    if (box.width < 0.5 || box.height < 0.5) continue
    markers.push(new RectangleMarker('cm-selectionBackground', box.left - origin.left, box.top - origin.top, box.width, box.height))
  }
}

// 按文字本身的矩形上色。默认选区层会把换行后的每一行铺到编辑区右边缘。
const textSelectionLayer = layer({
  above: false,
  class: 'cm-textSelection',
  markers: textSelectionMarkers,
  update(update) {
    const hasSelection = update.state.selection.ranges.some(range => !range.empty)
    return update.docChanged || update.selectionSet || ((update.viewportChanged || update.geometryChanged) && hasSelection)
  },
})

const hideNativeSelection = Prec.highest(EditorView.theme({
  '.cm-line': { '& ::selection, &::selection': { backgroundColor: 'transparent !important' } },
}))

const aiHighlightField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    value = value.map(transaction.changes)
    for (const effect of transaction.effects) if (effect.is(setAiHighlight)) value = effect.value
    return value
  },
  provide: field => EditorView.decorations.from(field),
})

export type EditorController = {
  getDoc: () => string
  replaceDoc: (next: string) => void
  beginAiSession: () => void
  applyAiStream: (toolId: string, name: string, partialArgs: string) => void
  finishAiSession: () => { failures: string[] }
  resolveAiSession: (action: 'accept' | 'reject') => void
}

type EditorSnapshot = { state: EditorState; value: string; dark: boolean; lineNumbers: boolean; shortcuts: string }

export type EditorProps = {
  value: string
  path?: string
  retainPaths?: string
  visible?: boolean
  onChange: (value: string) => void
  onDocChange?: (getDoc: () => string) => void
  fontSize: number
  lineNumbers: boolean
  dark: boolean
  onUpload: (file: File) => Promise<string>
  onDrawingInsert?: () => Promise<string>
  onNoteReference?: () => Promise<string | null>
  onDrawioReference?: () => Promise<string | null>
  onHtmlReference?: () => Promise<string | null>
  onSave: () => void
  onTaskInsert?: () => void
  shortcuts: Record<string, string>
  onReady?: (controller: EditorController) => void
}

type Upload = { id: number; file: File; status: 'uploading' | 'error'; error?: string }
type Anchor = { from: number; to: number }
type ContextMenuState = { left: number; top: number; hasSelection: boolean }

const headingLabels = ['一', '二', '三', '四', '五', '六']

async function writeClipboard(text: string) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    return
  }
  throw new Error('clipboard unavailable')
}

async function readClipboard() {
  if (navigator.clipboard?.readText) return navigator.clipboard.readText()
  throw new Error('clipboard unavailable')
}

function shortcutExtension(shortcuts: Record<string, string> | undefined, commands: { current: Record<string, () => void> }): Extension {
  return keymap.of(shortcutBindings(shortcuts).map(binding => ({
    key: binding.key,
    run: () => { commands.current[binding.id]?.(); return true },
  })))
}

export const Editor = memo(function Editor(props: EditorProps) {
  const view = useRef<EditorView | null>(null)
  const latest = useRef(props)
  latest.current = props
  const editorStates = useRef(new Map<string, EditorSnapshot>())
  const editorScrolls = useRef(new Map<string, number>())
  const activePath = useRef(props.path || '')
  const initialValue = useRef(props.value)
  const docCache = useRef<{ doc: EditorState['doc']; text: string } | null>(null)
  const lastSyncedValue = useRef(props.value)
  const appliedSign = useRef({ dark: props.dark, lineNumbers: props.lineNumbers, shortcuts: JSON.stringify(props.shortcuts) })
  const suppressChange = useRef(false)
  const getDocText = useCallback((target?: EditorView | null) => {
    const editor = target ?? view.current
    if (!editor) return ''
    const doc = editor.state.doc
    if (docCache.current && docCache.current.doc === doc) return docCache.current.text
    const text = doc.toString()
    docCache.current = { doc, text }
    return text
  }, [])
  const emitDocText = useCallback((target?: EditorView | null) => {
    const text = getDocText(target)
    lastSyncedValue.current = text
    return text
  }, [getDocText])
  const shortcutCompartment = useRef(new Compartment()).current
  const readOnlyCompartment = useRef(new Compartment()).current
  const aiActive = useRef(false)
  const [aiLocked, setAiLocked] = useState(false)
  const session = useRef<NoteAiSession | null>(null)
  if (!session.current) {
    session.current = new NoteAiSession({
      getDoc: () => getDocText(),
      replace(from, to, insert) {
        view.current?.dispatch({ changes: { from, to, insert }, annotations: aiAnnotation.of(true) })
      },
      setHighlights(ranges) {
        const editor = view.current
        if (!editor) return
        const marks = ranges.filter(range => range.from >= 0 && range.to > range.from && range.to <= editor.state.doc.length).map(range => aiEditMark.range(range.from, range.to))
        editor.dispatch({ annotations: aiAnnotation.of(true), effects: setAiHighlight.of(marks.length ? Decoration.set(marks, true) : Decoration.none) })
      },
      setLocked(locked) {
        aiActive.current = locked
        setAiLocked(locked)
        view.current?.dispatch({ annotations: aiAnnotation.of(true), effects: readOnlyCompartment.reconfigure(locked ? EditorState.readOnly.of(true) : []) })
      },
    })
  }
  const controller = useRef<EditorController | null>(null)
  if (!controller.current) {
    controller.current = {
      getDoc: () => getDocText(),
      replaceDoc(next) {
        const editor = view.current
        if (!editor || aiActive.current) return
        const current = getDocText(editor)
        if (current === next) return
        editor.dispatch({ changes: { from: 0, to: current.length, insert: next }, scrollIntoView: false })
      },
      beginAiSession: () => { session.current?.begin(); requestAnimationFrame(() => view.current?.requestMeasure()) },
      applyAiStream: (toolId, name, partialArgs) => session.current?.apply(toolId, name, partialArgs),
      finishAiSession: () => session.current?.finish() ?? { failures: [] },
      resolveAiSession: action => session.current?.resolve(action),
    }
  }
  const commands = useRef<Record<string, () => void>>({})
  const anchors = useRef(new Map<number, Anchor>())
  const uploadCounter = useRef(0)
  const fileInput = useRef<HTMLInputElement>(null)
  const openContextMenu = useRef<(event: MouseEvent, editor: EditorView) => boolean>(() => false)
  const [uploads, setUploads] = useState<Upload[]>([])
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null)
  const [cardMenu, setCardMenu] = useState<{ left: number; top: number } | null>(null)
  const mounted = useRef(true)
  useEffect(() => { view.current?.requestMeasure() }, [props.fontSize, props.visible])
  useLayoutEffect(() => {
    const nextSign = { dark: props.dark, lineNumbers: props.lineNumbers, shortcuts: JSON.stringify(props.shortcuts) }
    const editor = view.current
    const nextPath = props.path || ''
    if (!editor || !nextPath) {
      appliedSign.current = nextSign
      return
    }
    const prev = activePath.current
    if (prev === nextPath) {
      appliedSign.current = nextSign
      return
    }
    if (prev) {
      editorStates.current.set(prev, { state: editor.state, value: getDocText(editor), ...appliedSign.current })
      editorScrolls.current.set(prev, editor.scrollDOM.scrollTop)
    }
    activePath.current = nextPath
    const nextValue = latest.current.value
    const cached = editorStates.current.get(nextPath)
    const reusable = cached && cached.dark === nextSign.dark && cached.lineNumbers === nextSign.lineNumbers && cached.shortcuts === nextSign.shortcuts && cached.value === nextValue
    suppressChange.current = true
    try {
      if (reusable && cached) {
        editor.setState(cached.state)
        editor.scrollDOM.scrollTop = editorScrolls.current.get(nextPath) ?? 0
        docCache.current = { doc: editor.state.doc, text: cached.value }
      } else if (getDocText(editor) !== nextValue) {
        editor.dispatch({
          changes: { from: 0, to: editor.state.doc.length, insert: nextValue },
          annotations: Transaction.addToHistory.of(false),
        })
        docCache.current = { doc: editor.state.doc, text: nextValue }
      }
      lastSyncedValue.current = nextValue
    } finally {
      suppressChange.current = false
    }
    appliedSign.current = nextSign
    editor.requestMeasure()
  }, [props.dark, props.lineNumbers, props.path, props.shortcuts, getDocText])
  useLayoutEffect(() => {
    const editor = view.current
    if (!editor || props.value === lastSyncedValue.current) return
    lastSyncedValue.current = props.value
    if (getDocText(editor) === props.value) return
    suppressChange.current = true
    try {
      editor.dispatch({
        changes: { from: 0, to: editor.state.doc.length, insert: props.value },
        annotations: Transaction.addToHistory.of(false),
      })
      docCache.current = { doc: editor.state.doc, text: props.value }
    } finally {
      suppressChange.current = false
    }
  }, [props.value, getDocText])
  useEffect(() => {
    if (!props.retainPaths) return
    const keep = new Set(props.retainPaths.split('\n').filter(Boolean))
    for (const key of editorStates.current.keys()) {
      if (!keep.has(key) && key !== activePath.current) {
        editorStates.current.delete(key)
        editorScrolls.current.delete(key)
      }
    }
  }, [props.retainPaths])
  useEffect(() => {
    mounted.current = true
    const navigate = (event: Event) => {
      const editor = view.current
      if (!editor || event.target !== editor.dom) return
      const number = Number((event as CustomEvent).detail)
      if (!Number.isFinite(number)) return
      const line = editor.state.doc.line(Math.max(1, Math.min(editor.state.doc.lines, Math.trunc(number))))
      editor.dispatch({ selection: { anchor: line.from }, scrollIntoView: true })
      editor.focus()
    }
    document.addEventListener('echo:goto-line', navigate)
    return () => {
      mounted.current = false
      anchors.current.clear()
      document.removeEventListener('echo:goto-line', navigate)
    }
  }, [])

  function replaceSelection(before: string, after = '', placeholder = '文字') {
    const editor = view.current
    if (!editor || aiActive.current) return
    const { from, to } = editor.state.selection.main
    const hadSelection = from !== to
    const selected = editor.state.sliceDoc(from, to) || placeholder
    const insert = before + selected + after
    const placeholderFrom = from + before.length
    editor.dispatch({
      changes: { from, to, insert },
      selection: hadSelection ? { anchor: from + insert.length } : { anchor: placeholderFrom, head: placeholderFrom + selected.length },
      scrollIntoView: true,
    })
    editor.focus()
  }

  function prefixLines(prefix: string) {
    const editor = view.current
    if (!editor || aiActive.current) return
    const { from, to } = editor.state.selection.main
    const first = editor.state.doc.lineAt(from)
    const last = editor.state.doc.lineAt(to)
    const selected = editor.state.sliceDoc(first.from, last.to)
    const insert = selected.split('\n').map((line, index) => prefix === '1. ' ? `${index + 1}. ${line}` : prefix + line).join('\n')
    editor.dispatch({ changes: { from: first.from, to: last.to, insert }, selection: { anchor: first.from + insert.length }, scrollIntoView: true })
    editor.focus()
  }

  function setHeading(level: number) {
    const editor = view.current
    if (!editor || aiActive.current) return
    const { from, to } = editor.state.selection.main
    const first = editor.state.doc.lineAt(from)
    const last = editor.state.doc.lineAt(to)
    const lines: string[] = []
    for (let number = first.number; number <= last.number; number++) lines.push(editor.state.doc.line(number).text)
    const marker = `${'#'.repeat(level)} `
    const toggleOff = lines.every(line => line.startsWith(marker))
    const insert = lines.map(line => toggleOff ? line.replace(/^#{1,6} /, '') : marker + line.replace(/^#{1,6} /, '')).join('\n')
    editor.dispatch({ changes: { from: first.from, to: last.to, insert }, selection: { anchor: first.from + insert.length }, scrollIntoView: true })
    editor.focus()
  }

  function imageMarkdown(target: string) {
    const href = target.replace(/^<|>$/g, '')
    return /[\s()]/.test(href) ? `![绘图](<${href}>)` : `![绘图](${href})`
  }

  async function insertDrawing() {
    const markdownPath = await latest.current.onDrawingInsert?.()
    if (markdownPath) insertText(`\n${imageMarkdown(markdownPath)}\n`)
  }

  async function insertNoteReference() {
    const markdown = await latest.current.onNoteReference?.()
    if (markdown) insertText(`\n${markdown}\n`)
  }

  async function insertDrawioReference() {
    const markdown = await latest.current.onDrawioReference?.()
    if (markdown) insertText(`\n${markdown}\n`)
  }

  async function insertHtmlReference() {
    const markdown = await latest.current.onHtmlReference?.()
    if (markdown) insertText(`\n${markdown}\n`)
  }

  function insertText(text: string) {
    const editor = view.current
    if (!editor || aiActive.current) return
    const { from, to } = editor.state.selection.main
    editor.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length }, scrollIntoView: true })
    editor.focus()
  }

  async function copySelection() {
    const editor = view.current
    if (!editor) return
    const { from, to } = editor.state.selection.main
    if (from === to) return
    try { await writeClipboard(editor.state.sliceDoc(from, to)) } catch { /* ignore */ }
    editor.focus()
  }

  async function cutSelection() {
    const editor = view.current
    if (!editor || aiActive.current) return
    const { from, to } = editor.state.selection.main
    if (from === to) return
    try {
      await writeClipboard(editor.state.sliceDoc(from, to))
      editor.dispatch({ changes: { from, to, insert: '' }, selection: { anchor: from }, scrollIntoView: true })
    } catch { /* ignore */ }
    editor.focus()
  }

  async function pasteClipboard() {
    if (aiActive.current) return
    try {
      const text = await readClipboard()
      if (text) insertText(text)
    } catch { /* ignore */ }
  }

  openContextMenu.current = (event, editor) => {
    if (aiActive.current) return false
    event.preventDefault()
    const selection = editor.state.selection.main
    const hasSelection = selection.from !== selection.to
    if (!hasSelection) {
      const position = editor.posAtCoords({ x: event.clientX, y: event.clientY })
      if (position != null) editor.dispatch({ selection: { anchor: position } })
    }
    setContextMenu({ left: event.clientX, top: event.clientY, hasSelection })
    return true
  }

  async function performUpload(upload: Upload) {
    setUploads(items => items.some(item => item.id === upload.id)
      ? items.map(item => item.id === upload.id ? { ...item, status: 'uploading', error: undefined } : item)
      : [...items, upload])
    try {
      const path = await latest.current.onUpload(upload.file)
      const editor = view.current
      const anchor = anchors.current.get(upload.id)
      anchors.current.delete(upload.id)
      if (mounted.current && editor && anchor) {
        const alt = upload.file.name.replace(/\.[^.]+$/, '').replace(/[\[\]\r\n]/g, '') || '图片'
        const insert = `![${alt}](${path.replace(/ /g, '%20').replace(/\)/g, '%29')})`
        editor.dispatch({ changes: { from: anchor.from, to: anchor.to, insert } })
      }
      if (mounted.current) setUploads(items => items.filter(item => item.id !== upload.id))
    } catch (error) {
      if (mounted.current) setUploads(items => items.map(item => item.id === upload.id ? { ...item, status: 'error', error: error instanceof Error ? error.message : '上传失败' } : item))
    }
  }

  function uploadFile(file: File, position?: number) {
    const editor = view.current
    if (!editor || aiActive.current) return
    const id = ++uploadCounter.current
    anchors.current.set(id, position === undefined ? { from: editor.state.selection.main.from, to: editor.state.selection.main.to } : { from: position, to: position })
    void performUpload({ id, file, status: 'uploading' })
  }

  commands.current = {
    heading1: () => setHeading(1),
    heading2: () => setHeading(2),
    heading3: () => setHeading(3),
    heading4: () => setHeading(4),
    heading5: () => setHeading(5),
    heading6: () => setHeading(6),
    bold: () => replaceSelection('**', '**'),
    italic: () => replaceSelection('*', '*'),
    strikethrough: () => replaceSelection('~~', '~~'),
    underline: () => replaceSelection('<u>', '</u>'),
    inlineCode: () => replaceSelection('`', '`', '代码'),
    codeBlock: () => replaceSelection('\n```javascript\n', '\n```\n', '// 在这里编写代码'),
    quote: () => prefixLines('> '),
    orderedList: () => prefixLines('1. '),
    unorderedList: () => prefixLines('- '),
  }

  const extensions = useMemo<Extension[]>(() => [
    markdown({ base: markdownLanguage, codeLanguages: languages }),
    autocompletion(),
    textSelectionLayer,
    hideNativeSelection,
    EditorView.lineWrapping,
    EditorView.updateListener.of((update: ViewUpdate) => {
      if (!update.docChanged) return
      for (const [id, anchor] of anchors.current) anchors.current.set(id, {
        from: update.changes.mapPos(anchor.from, 1),
        to: update.changes.mapPos(anchor.to, 1),
      })
      if (suppressChange.current) return
      if (latest.current.onDocChange) {
        latest.current.onDocChange(() => emitDocText(update.view))
      } else {
        latest.current.onChange(emitDocText(update.view))
      }
    }),
    shortcutCompartment.of(shortcutExtension(props.shortcuts, commands)),
    readOnlyCompartment.of([]),
    aiHighlightField,
    EditorState.transactionFilter.of(transaction => {
      if (!aiActive.current || !transaction.docChanged || transaction.annotation(aiAnnotation)) return transaction
      return []
    }),
    keymap.of([
      { key: 'Mod-s', run: () => { latest.current.onSave(); return true } },
      ...searchKeymap,
    ]),
    EditorView.domEventHandlers({
      paste(event) {
        const files = Array.from(event.clipboardData?.items || []).filter(item => item.kind === 'file' && item.type.startsWith('image/')).map(item => item.getAsFile()).filter((file): file is File => file !== null)
        if (!files.length) return false
        event.preventDefault()
        files.forEach(file => uploadFile(file))
        return true
      },
      drop(event, editor) {
        const files = Array.from(event.dataTransfer?.files || []).filter(file => file.type.startsWith('image/'))
        if (!files.length) return false
        event.preventDefault()
        const position = editor.posAtCoords({ x: event.clientX, y: event.clientY }) ?? editor.state.selection.main.head
        files.forEach(file => uploadFile(file, position))
        return true
      },
      contextmenu(event, editor) {
        return openContextMenu.current(event, editor)
      },
    }),
    EditorView.theme({
      '&': { height: '100%', backgroundColor: 'transparent', color: 'var(--text)' },
      '.cm-scroller': { fontFamily: 'var(--font-mono)', fontWeight: 400, fontSize: 'var(--editor-font-size, 14px)', lineHeight: '1.9', overflow: 'auto' },
      '.cm-content': { padding: '32px 36px', minHeight: '100%', caretColor: 'var(--accent)' },
      '.cm-gutters': { backgroundColor: 'transparent', color: 'var(--muted)', borderRight: 'none' },
      '.cm-lineNumbers .cm-gutterElement': { paddingLeft: '12px', paddingRight: '8px' },
      // 当前行用半透明强调色。不透明背景会盖住选区层，单行选中时看不到高亮。
      '.cm-activeLine': { backgroundColor: 'color-mix(in srgb, var(--accent) 12%, transparent)' },
      '.cm-activeLineGutter': { backgroundColor: 'transparent' },
      '&.cm-focused': { outline: 'none' },
      '.cm-selectionBackground': { backgroundColor: 'var(--selection) !important' },
      '.cm-ai-edit': { backgroundColor: 'color-mix(in srgb, var(--accent) 32%, transparent)', borderRadius: '2px' },
    }),
  ], [commands, emitDocText, props.shortcuts, readOnlyCompartment, shortcutCompartment])
  useEffect(() => {
    view.current?.dispatch({ effects: shortcutCompartment.reconfigure(shortcutExtension(props.shortcuts, commands)) })
  }, [commands, props.shortcuts, shortcutCompartment])

  function toolTitle(label: string, actionId?: string) {
    const key = actionId ? bindingFor(props.shortcuts, actionId) : ''
    return key ? `${label} (${formatShortcut(key)})` : label
  }

  function shortcutLabel(actionId: string) {
    const key = bindingFor(props.shortcuts, actionId)
    return key ? formatShortcut(key) : undefined
  }

  const contextMenuItems: EditorContextMenuItem[] = contextMenu ? [
    { id: 'cut', label: '剪切', shortcut: formatShortcut('Mod-x'), disabled: !contextMenu.hasSelection, action: () => { void cutSelection() } },
    { id: 'copy', label: '复制', shortcut: formatShortcut('Mod-c'), disabled: !contextMenu.hasSelection, action: () => { void copySelection() } },
    { id: 'paste', label: '粘贴', shortcut: formatShortcut('Mod-v'), action: () => { void pasteClipboard() } },
    { id: 'sep-clipboard', kind: 'separator' },
    {
      id: 'heading',
      kind: 'submenu',
      label: '设置标题',
      children: headingLabels.map((label, index) => ({
        id: `heading${index + 1}`,
        label: `${label}级标题`,
        shortcut: shortcutLabel(`heading${index + 1}`),
        action: () => commands.current[`heading${index + 1}`]?.(),
      })),
    },
    { id: 'sep-heading', kind: 'separator' },
    { id: 'bold', label: '加粗', shortcut: shortcutLabel('bold'), action: () => commands.current.bold?.() },
    { id: 'italic', label: '斜体', shortcut: shortcutLabel('italic'), action: () => commands.current.italic?.() },
    { id: 'strikethrough', label: '删除线', shortcut: shortcutLabel('strikethrough'), action: () => commands.current.strikethrough?.() },
    { id: 'underline', label: '下划线', shortcut: shortcutLabel('underline'), action: () => commands.current.underline?.() },
    { id: 'inlineCode', label: '行内代码', shortcut: shortcutLabel('inlineCode'), action: () => commands.current.inlineCode?.() },
    { id: 'codeBlock', label: '代码块', shortcut: shortcutLabel('codeBlock'), action: () => commands.current.codeBlock?.() },
    { id: 'sep-text', kind: 'separator' },
    { id: 'orderedList', label: '有序列表', shortcut: shortcutLabel('orderedList'), action: () => commands.current.orderedList?.() },
    { id: 'unorderedList', label: '无序列表', shortcut: shortcutLabel('unorderedList'), action: () => commands.current.unorderedList?.() },
    { id: 'task', label: '待办任务', action: () => { prefixLines('- [ ] '); latest.current.onTaskInsert?.() } },
    { id: 'sep-list', kind: 'separator' },
    {
      id: 'insert',
      kind: 'submenu',
      label: '插入',
      children: [
        { id: 'link', label: '链接', action: () => replaceSelection('[', '](https://)', '链接文字') },
        { id: 'table', label: '表格', action: () => insertText('\n| 列一 | 列二 | 列三 |\n| --- | --- | --- |\n| 内容 | 内容 | 内容 |\n| 内容 | 内容 | 内容 |\n') },
        { id: 'command', label: '命令框', action: () => insertText(ECHO_COMMAND_TEMPLATE) },
        { id: 'image', label: '图片', action: () => fileInput.current?.click() },
        { id: 'drawing', label: '绘图', action: () => { void insertDrawing() } },
        ...cardInsertItems.map(item => ({
          id: `card-${item.id}`,
          label: item.label,
          action: () => insertText(ECHO_CARD_TEMPLATES[item.id]),
        })),
      ],
    },
    {
      id: 'quote',
      kind: 'submenu',
      label: '引用',
      children: [
        { id: 'quoteBlock', label: '引用块', shortcut: shortcutLabel('quote'), action: () => commands.current.quote?.() },
        { id: 'noteRef', label: '引用笔记', action: () => { void insertNoteReference() } },
        { id: 'drawioRef', label: '引用 Draw.io', action: () => { void insertDrawioReference() } },
        { id: 'htmlRef', label: '引用 HTML', action: () => { void insertHtmlReference() } },
      ],
    },
  ] : []

  const tools = [
    { id: 'heading', icon: Heading, title: '标题', action: () => prefixLines('## ') },
    { id: 'bold', icon: Bold, title: toolTitle('加粗', 'bold'), action: () => commands.current.bold?.() },
    { id: 'italic', icon: Italic, title: toolTitle('斜体', 'italic'), action: () => commands.current.italic?.() },
    { id: 'strikethrough', icon: Strikethrough, title: toolTitle('删除线', 'strikethrough'), action: () => commands.current.strikethrough?.() },
    { id: 'underline', icon: Underline, title: toolTitle('下划线', 'underline'), action: () => commands.current.underline?.() },
    { id: 'quote', icon: Quote, title: toolTitle('引用', 'quote'), action: () => commands.current.quote?.() },
    { id: 'unordered', icon: List, title: toolTitle('无序列表', 'unorderedList'), action: () => commands.current.unorderedList?.() },
    { id: 'ordered', icon: ListOrdered, title: toolTitle('有序列表', 'orderedList'), action: () => commands.current.orderedList?.() },
    { id: 'task', icon: ListTodo, title: '待办任务', action: () => { prefixLines('- [ ] '); latest.current.onTaskInsert?.() } },
    { id: 'link', icon: Link, title: '链接', action: () => replaceSelection('[', '](https://)', '链接文字') },
    { id: 'noteRef', icon: FileSymlink, title: '引用笔记', action: () => { void insertNoteReference() } },
    { id: 'drawioRef', icon: Workflow, title: '引用 Draw.io', action: () => { void insertDrawioReference() } },
    { id: 'htmlRef', icon: FileCode2, title: '引用 HTML', action: () => { void insertHtmlReference() } },
    { id: 'image', icon: ImagePlus, title: '上传图片（也可直接粘贴）', action: () => fileInput.current?.click() },
    { id: 'drawing', icon: Shapes, title: '插入绘图', action: () => { void insertDrawing() } },
    { id: 'inlineCode', icon: Code, title: toolTitle('行内代码', 'inlineCode'), action: () => commands.current.inlineCode?.() },
    { id: 'codeBlock', icon: Code2, title: toolTitle('代码块', 'codeBlock'), action: () => commands.current.codeBlock?.() },
    { id: 'command', icon: Terminal, title: '插入命令框', action: () => insertText(ECHO_COMMAND_TEMPLATE) },
    { id: 'table', icon: Table2, title: '插入表格', action: () => insertText('\n| 列一 | 列二 | 列三 |\n| --- | --- | --- |\n| 内容 | 内容 | 内容 |\n| 内容 | 内容 | 内容 |\n') },
  ]

  const cardMenuItems: EditorContextMenuItem[] = cardInsertItems.map(item => ({
    id: item.id,
    label: item.label,
    action: () => insertText(ECHO_CARD_TEMPLATES[item.id]),
  }))

  const basicSetup = useMemo(() => ({
    lineNumbers: props.lineNumbers,
    foldGutter: true,
    highlightActiveLineGutter: false,
    highlightActiveLine: true,
    autocompletion: true,
    closeBrackets: true,
    searchKeymap: true,
    drawSelection: false,
  }), [props.lineNumbers])
  const onCreateEditor = useCallback((editor: EditorView) => {
    view.current = editor
    docCache.current = { doc: editor.state.doc, text: initialValue.current }
    lastSyncedValue.current = initialValue.current
    latest.current.onReady?.(controller.current!)
  }, [])

  return <div className="editor-shell" style={{ '--editor-font-size': `${props.fontSize}px` } as CSSProperties}>
    <div className="editor-toolbar" role="toolbar" aria-label="Markdown 快捷操作">
      {tools.map(({ id, icon: Icon, title, action }) => <button key={id} type="button" className="icon-button" title={title} aria-label={title} disabled={aiLocked} onMouseDown={event => event.preventDefault()} onClick={action}><Icon size={16} strokeWidth={1.7} /></button>)}
      <button
        type="button"
        className="icon-button"
        title="插入卡片"
        aria-label="插入卡片"
        aria-haspopup="menu"
        aria-expanded={Boolean(cardMenu)}
        disabled={aiLocked}
        onMouseDown={event => event.preventDefault()}
        onClick={event => {
          if (cardMenu) {
            setCardMenu(null)
            return
          }
          const rect = event.currentTarget.getBoundingClientRect()
          setCardMenu({ left: rect.left, top: rect.bottom + 4 })
        }}
      ><SquareStack size={16} strokeWidth={1.7} /></button>
      <span className="toolbar-separator" />
      <button type="button" className="icon-button" title="撤销" aria-label="撤销" disabled={aiLocked} onClick={() => { if (view.current) undo(view.current) }}><Undo2 size={16} /></button>
      <button type="button" className="icon-button" title="重做" aria-label="重做" disabled={aiLocked} onClick={() => { if (view.current) redo(view.current) }}><Redo2 size={16} /></button>
      <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden onChange={event => { Array.from(event.target.files || []).forEach(file => uploadFile(file)); event.target.value = '' }} />
    </div>
    {uploads.length > 0 && <div className="upload-status" role="status">{uploads.map(upload => <div className={upload.status === 'error' ? 'upload-item error' : 'upload-item'} key={upload.id}>
      {upload.status === 'uploading' ? <LoaderCircle size={14} className="spin" /> : <ImagePlus size={14} />}
      <span>{upload.file.name} · {upload.status === 'uploading' ? '正在上传…' : upload.error}</span>
      {upload.status === 'error' && <><button type="button" onClick={() => void performUpload(upload)}><RefreshCw size={13} /> 重试</button><button type="button" aria-label="取消上传" onClick={() => { anchors.current.delete(upload.id); setUploads(items => items.filter(item => item.id !== upload.id)) }}><X size={13} /></button></>}
    </div>)}</div>}
    <CodeMirror value={initialValue.current} theme={props.dark ? 'dark' : 'light'} extensions={extensions} basicSetup={basicSetup} onCreateEditor={onCreateEditor} className="codemirror-editor" aria-label="Markdown 源码编辑器" />
    {contextMenu && <EditorContextMenu left={contextMenu.left} top={contextMenu.top} items={contextMenuItems} onClose={() => setContextMenu(null)} />}
    {cardMenu && <EditorContextMenu left={cardMenu.left} top={cardMenu.top} items={cardMenuItems} onClose={() => setCardMenu(null)} />}
  </div>
})
