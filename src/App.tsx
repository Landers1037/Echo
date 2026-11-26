import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, DragEvent as ReactDragEvent, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { MotionConfig, AnimatePresence, motion } from 'motion/react'
import { PanelLeft, ChevronRight, Download, Bell, Sun, Moon, Check, Cloud, LoaderCircle, FileText, FileType, Plus, FolderOpen, FolderPlus, Tag, MoreHorizontal, Pencil, ArrowRightLeft, Trash2, Unlink, X, AlertTriangle, RotateCcw, Copy, CheckCheck, BookOpen, ListTree, Maximize2, Focus, PenTool, Bot, Workflow, Highlighter, Eye, EyeOff, History, Info, GitCompare, Share2 } from 'lucide-react'
import { api, apiURL, ApiError, json, query } from './api'
import type { Note, NoteSummary, TreeEntry, Settings, SettingsPreview, Task, Reminder, TrashEntry, Drawing, DocumentMeta, Plan, PlanDraft, CustomTask, CustomTaskDraft, AgentConfig, AgentConfigInput, AnnotationList, NoteVersion, VersionRepoStatus, LibraryDocumentType, RepositoryList } from './types'
import { Sidebar } from './components/Sidebar'
import { RepoSwitcher } from './components/RepoSwitcher'
import { Logo } from './components/Logo'
import { SettingsPanel } from './components/SettingsPanel'
import { Modal } from './components/UI'
import { Select } from './components/Select'
import { Editor } from './components/Editor'
import { NotePicker } from './components/NotePicker'
import { drawioReferenceMarkdown, htmlReferenceMarkdown, noteReferenceMarkdown } from './noteReference'
import { removeAllDrawingReferences, removeDrawingReference } from './drawingReference'
import type { EditorController } from './components/Editor'
import { AgentPanel } from './components/AgentPanel'
import { saveAgentConfig } from './agent/client'
import { MarkdownView } from './components/MarkdownView'
import { NoteOutline } from './components/NoteOutline'
import { AnnotationLayer, type AnnotationLayerHandle } from './components/annotations/AnnotationLayer'
import { AnnotationToolbar } from './components/annotations/AnnotationToolbar'
import { useAnnotations } from './components/annotations/useAnnotations'
import { NoteTitle } from './components/NoteTitle'
import { NoteVersionSelect } from './components/NoteVersionSelect'
import { VersionDiffView } from './components/VersionDiffView'
import { diffLines, type DiffLine } from './versionDiff'
import { applyNoteTitle } from './noteTitle'
import { applyTableEdit, type TableEditAction } from './markdownTable'
import { NoteTabs } from './components/NoteTabs'
import { TempMarkdownPreview } from './components/TempMarkdownPreview'
import { createTempMarkdown, isTempMarkdownPath, pruneTempMarkdownStorage, readDroppedText, readTempMarkdown, removeTempMarkdown, tempMarkdownLabel, tempMarkdownPath, tempMarkdownStoragePrefix } from './tempMarkdown'
import { TasksView } from './components/TasksView'
import { CalendarView } from './components/CalendarView'
import { planScheduleLabel, PlansView } from './components/PlansView'
import { exportNotes } from './export'
import { DrawingModal } from './components/Drawing'
import { DrawioModal } from './components/Drawio'
import { OfficePreview } from './components/OfficePreview'
import { HtmlPreview } from './components/HtmlPreview'
import { collectOfficePaths, isHtmlPath, isHtmlTreeType, isLibraryDocumentPath, isLibraryDocumentTreeType } from './office'
import { DEFAULT_COMMAND_BLACKLIST } from './commandRules'
import { clearShareLocation, copyShareLink, readShareTarget, shareURL } from './shareLink'

const uiStyleIds: Settings['uiStyle'][] = ['sage', 'paper', 'mono', 'soft', 'glass', 'ink']
const uiFontIds: Settings['uiFont'][] = ['source-han', 'wenkai', 'system']
const uiFontWeightIds: Settings['uiFontWeight'][] = ['thin', 'light', 'regular', 'bold', 'heavy']
const noteWidthIds: Settings['noteWidth'][] = ['default', 'medium', 'large']
const defaults: Settings = { theme: 'system', uiStyle: 'sage', uiFont: 'source-han', uiFontWeight: 'regular', accent: '#72967b', animations: true, editorFontSize: 14, editorLineNumbers: true, previewLineNumbers: false, multiTabs: false, maxTabs: 10, sourceSplitPreview: false, strictLineBreaks: false, autoParseLinks: false, noteWidth: 'default', assetsDir: '.assets', scanExcludes: [], shortcuts: {}, versionRepoEnabled: false, autoVersionDaily: true, commandBlacklist: [...DEFAULT_COMMAND_BLACKLIST], commandWhitelist: [] }
function stringList(value: unknown, fallback: string[]) {
  if (!Array.isArray(value)) return [...fallback]
  return value.filter((item): item is string => typeof item === 'string')
}
function completeSettings(value?: Partial<Settings> | null): Settings {
  const shortcuts = value?.shortcuts && typeof value.shortcuts === 'object' ? value.shortcuts : {}
  const uiStyle = uiStyleIds.includes(value?.uiStyle as Settings['uiStyle']) ? value!.uiStyle! : defaults.uiStyle
  const uiFont = uiFontIds.includes(value?.uiFont as Settings['uiFont']) ? value!.uiFont! : defaults.uiFont
  const uiFontWeight = uiFontWeightIds.includes(value?.uiFontWeight as Settings['uiFontWeight']) ? value!.uiFontWeight! : defaults.uiFontWeight
  const noteWidth = noteWidthIds.includes(value?.noteWidth as Settings['noteWidth']) ? value!.noteWidth! : defaults.noteWidth
  const scanExcludes = Array.isArray(value?.scanExcludes) ? value.scanExcludes.filter((item): item is string => typeof item === 'string') : []
  const commandBlacklist = stringList(value?.commandBlacklist, DEFAULT_COMMAND_BLACKLIST)
  const commandWhitelist = stringList(value?.commandWhitelist, [])
  return { ...defaults, ...value, shortcuts, uiStyle, uiFont, uiFontWeight, noteWidth, scanExcludes, commandBlacklist, commandWhitelist, autoParseLinks: value?.autoParseLinks === true, versionRepoEnabled: value?.versionRepoEnabled === true, autoVersionDaily: value?.autoVersionDaily !== false, maxTabs: tabLimit(value?.maxTabs) }
}
const hiddenPaneStyle: CSSProperties = { position: 'absolute', inset: 0, visibility: 'hidden', pointerEvents: 'none', zIndex: -1 }
const defaultMaxTabs = 10
const tabsKey = 'echo:tabs'
function tabLimit(value: unknown) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 5 && value <= 100 ? value : defaultMaxTabs
}
function limitTabs(list: string[], max = defaultMaxTabs, keep?: string | null) {
  const unique = list.filter((path, index) => list.indexOf(path) === index)
  if (unique.length <= max) return unique.length === list.length ? list : unique
  if (keep && unique.includes(keep)) {
    const allowed = new Set(unique.filter(path => path !== keep).slice(-(max - 1)))
    allowed.add(keep)
    return unique.filter(path => allowed.has(path))
  }
  return unique.slice(-max)
}
function cachedSettings(): Settings { try { return completeSettings(JSON.parse(localStorage.getItem('echo:settings') || '{}')) } catch { return completeSettings() } }
function readTabs(): string[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(tabsKey) || '[]')
    if (!Array.isArray(parsed)) return []
    const paths = parsed.filter((item): item is string => typeof item === 'string' && item.length > 0)
    return limitTabs(paths, tabLimit(cachedSettings().maxTabs))
  } catch { return [] }
}
function pushTab(list: string[], path: string, max = defaultMaxTabs) {
  return limitTabs(list.includes(path) ? list : [...list, path], max, path)
}
function affectsPath(path: string, item: string) { return path === item || path.startsWith(`${item}/`) }
function retargetPath(path: string, from: string, to: string) {
  if (path === from) return to
  if (path.startsWith(`${from}/`)) return to + path.slice(from.length)
  return path
}
function neighborTab(list: string[], path: string, keep: (path: string) => boolean) {
  const index = list.indexOf(path)
  const after = index < 0 ? [] : list.slice(index + 1)
  const before = index < 0 ? [...list].reverse() : [...list.slice(0, index)].reverse()
  return [...after, ...before].find(keep)
}
type Prompt = { title: string; label?: string; value?: string; description?: string; confirm?: string; danger?: boolean }
type TabMemory = { note: Note; content: string; dirty: boolean; conflict: Note | null }
type Toast = { id: number; text: string; error?: boolean }
const draftKey = (path: string) => `echo:draft:${path}`
function clearRepositorySession() {
  const keys: string[] = []
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index)
    if (key && (key === 'echo:last-note' || key === tabsKey || key.startsWith('echo:draft:') || key.startsWith(tempMarkdownStoragePrefix))) keys.push(key)
  }
  keys.forEach(key => localStorage.removeItem(key))
}

export default function App() {
  const [notes, setNotes] = useState<NoteSummary[]>([])
  const [tree, setTree] = useState<TreeEntry[]>([])
  const [groups, setGroups] = useState<string[]>([])
  const [tags, setTags] = useState<string[]>([])
  const [tasks, setTasks] = useState<Task[]>([])
  const [plans, setPlans] = useState<Plan[]>([])
  const [customTasks, setCustomTasks] = useState<CustomTask[]>([])
  const [reminders, setReminders] = useState<Reminder[]>([])
  const [note, setNote] = useState<Note | null>(null)
  const [tabs, setTabs] = useState<string[]>(readTabs)
  const [tempMdPath, setTempMdPathState] = useState<string | null>(null)
  const tempMdPathRef = useRef<string | null>(null)
  const setTempMdPath = useCallback((value: string | null | ((current: string | null) => string | null)) => {
    const next = typeof value === 'function' ? value(tempMdPathRef.current) : value
    tempMdPathRef.current = next
    setTempMdPathState(next)
  }, [])
  const dropDepth = useRef(0)
  const [dropActive, setDropActive] = useState(false)
  const [content, setContent] = useState('')
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [settings, setSettings] = useState<Settings>(cachedSettings)
  const [appearancePreview, setAppearancePreview] = useState<SettingsPreview | null>(null)
  const [systemDark, setSystemDark] = useState(matchMedia('(prefers-color-scheme: dark)').matches)
  const [view, setView] = useState<'note' | 'plans' | 'board' | 'calendar'>('note')
  const [mode, setMode] = useState<'source' | 'preview'>('source')
  const [outlineOpen, setOutlineOpen] = useState(false)
  const [fullscreenPreview, setFullscreenPreview] = useState(false)
  const [focusMode, setFocusMode] = useState(false)
  const outlineButton = useRef<HTMLButtonElement>(null)
  const fullscreenButton = useRef<HTMLButtonElement>(null)
  const focusButton = useRef<HTMLButtonElement>(null)
  const sourceArea = useRef<HTMLDivElement>(null)
  const [sidebarOpen, setSidebarOpen] = useState(() => !matchMedia('(max-width: 760px)').matches)
  const [revealEntry, setRevealEntry] = useState<{ path: string } | null>(null)
  const [sidebarWidth, setSidebarWidth] = useState(Number(localStorage.getItem('echo:sidebar-width')) || 270)
  const [search, setSearch] = useState('')
  const [searchPaths, setSearchPaths] = useState<string[] | null>(null)
  const [group, setGroup] = useState<string | null>(null)
  const [filterTags, setFilterTags] = useState<string[]>([])
  const [selected, setSelected] = useState<string[]>([])
  const [dialog, setDialog] = useState<'settings' | 'categories' | 'classification' | 'export' | 'trash' | 'reminders' | 'repositories' | 'note-versions' | 'about' | null>(null)
  const [shareLink, setShareLink] = useState<string | null>(null)
  const [manage, setManage] = useState<{ path: string; type: 'folder' | 'note' | 'drawing' | LibraryDocumentType } | null>(null)
  const [officePath, setOfficePath] = useState<string | null>(null)
  const [manageVisible, setManageVisible] = useState<boolean | null>(null)
  const [versionRepoReady, setVersionRepoReady] = useState(false)
  const [noteVersions, setNoteVersions] = useState<NoteVersion[]>([])
  const [activeVersionId, setActiveVersionId] = useState('')
  const [compareFromId, setCompareFromId] = useState<string | null>(null)
  const [versionDiff, setVersionDiff] = useState<{ leftLabel: string; rightLabel: string; lines: DiffLine[] } | null>(null)
  const [drawing, setDrawing] = useState<{ path: string; editing: boolean } | null>(null)
  const [drawingDelete, setDrawingDelete] = useState<string | null>(null)
  const [buildVersion, setBuildVersion] = useState('')
  const [notePicker, setNotePicker] = useState<{ resolve: (value: string | null) => void } | null>(null)
  const [drawioPicker, setDrawioPicker] = useState<{ resolve: (value: string | null) => void } | null>(null)
  const [htmlPicker, setHtmlPicker] = useState<{ resolve: (value: string | null) => void } | null>(null)
  const [drawingVersion, setDrawingVersion] = useState(0)
  const flushDrawing = useRef<(() => Promise<void>) | null>(null)
  const registerDrawingFlush = useCallback((flush: (() => Promise<void>) | null) => { flushDrawing.current = flush }, [])
  const [prompt, setPrompt] = useState<Prompt | null>(null)
  const [promptValue, setPromptValue] = useState('')
  const promptResolve = useRef<(value: string | null) => void>(() => {})
  const [conflict, setConflict] = useState<Note | null>(null)
  const [toasts, setToasts] = useState<Toast[]>([])
  const [loading, setLoading] = useState(true)
  const [fatal, setFatal] = useState('')
  const [classTags, setClassTags] = useState('')
  const [classGroup, setClassGroup] = useState('')
  const [classBatch, setClassBatch] = useState(false)
  const [categoryTab, setCategoryTab] = useState<'groups' | 'tags'>('groups')
  const [trash, setTrash] = useState<TrashEntry[]>([])
  const [exportFormat, setExportFormat] = useState<'md' | 'bundle' | 'html' | 'pdf' | 'docx'>('html')
  const [exportScope, setExportScope] = useState<'current' | 'selected' | 'filtered'>('current')
  const [exportNotePath, setExportNotePath] = useState<string | null>(null)
  const [openingDirectory, setOpeningDirectory] = useState(false)
  const [busy, setBusy] = useState(false)
  const [agentConfig, setAgentConfig] = useState<AgentConfig | null>(null)
  const [agentOpen, setAgentOpen] = useState(false)
  const [agentWidth, setAgentWidth] = useState(() => { const value = Number(localStorage.getItem('echo:agent-width')); return value >= 280 && value <= 560 ? value : 340 })
  const [agentPending, setAgentPendingState] = useState(false)
  const [, setEditorEpoch] = useState(0)
  const noteRef = useRef(note); noteRef.current = note
  const settingsRef = useRef(settings); settingsRef.current = settings
  const tabsRef = useRef(tabs); tabsRef.current = tabs
  const tabMemory = useRef(new Map<string, TabMemory>())
  const previewScrolls = useRef(new Map<string, number>())
  const versionCache = useRef(new Map<string, NoteVersion[]>())
  const saveQueues = useRef(new Map<string, Promise<void>>())
  const switchGen = useRef(0)
  const draftTimer = useRef(0)
  const contentSyncTimer = useRef(0)
  const autosaveTimer = useRef(0)
  const pendingDocRef = useRef<{ path: string; getDoc: () => string } | null>(null)
  const [switchingPath, setSwitchingPath] = useState<string | null>(null)
  const [switchLoaderPath, setSwitchLoaderPath] = useState<string | null>(null)
  const externalRefreshTimer = useRef<number | undefined>(undefined)
  const suppressExternalUntil = useRef(0)
  const applyTabs = useCallback((next: string[]) => {
    if (next === tabsRef.current) return
    for (const path of tabsRef.current) {
      if (isTempMarkdownPath(path) && !next.includes(path)) removeTempMarkdown(path)
    }
    for (const path of tabMemory.current.keys()) {
      if (!next.includes(path)) tabMemory.current.delete(path)
    }
    tabsRef.current = next
    setTabs(next)
    setTempMdPath(current => current && next.includes(current) ? current : null)
  }, [setTempMdPath])
  const contentRef = useRef(content)
  const dirtyRef = useRef(dirty); dirtyRef.current = dirty
  const conflictRef = useRef(conflict); conflictRef.current = conflict
  const flushPendingContent = useCallback((commitState = true) => {
    window.clearTimeout(contentSyncTimer.current)
    contentSyncTimer.current = 0
    const pending = pendingDocRef.current
    if (!pending) return contentRef.current
    pendingDocRef.current = null
    const current = noteRef.current
    if (!current || current.path !== pending.path) return contentRef.current
    const value = pending.getDoc()
    contentRef.current = value
    if (commitState) setContent(value)
    tabMemory.current.set(current.path, { note: current, content: value, dirty: dirtyRef.current, conflict: conflictRef.current })
    return value
  }, [])
  const flight = useRef<Promise<void> | null>(null)
  const mounted = useRef(true)
  const previewRef = useRef<HTMLDivElement>(null)
  const uploadsInFlight = useRef(0)
  const leavingRepository = useRef(false)
  const editorController = useRef<EditorController | null>(null)
  const agentInterrupt = useRef<() => void>(() => {})
  const agentPendingRef = useRef(false)
  const registerAgentInterrupt = useCallback((interrupt: () => void) => { agentInterrupt.current = interrupt }, [])
  const setAgentPending = useCallback((pending: boolean) => { agentPendingRef.current = pending; setAgentPendingState(pending) }, [])
  const leaveRepository = () => {
    if (leavingRepository.current) return
    leavingRepository.current = true
    setVersionRepoReady(false)
    setNoteVersions([])
    setActiveVersionId('')
    clearRepositorySession()
    location.reload()
  }
  const leaveRepositoryRef = useRef(leaveRepository)
  leaveRepositoryRef.current = leaveRepository
  const appearance = appearancePreview || settings
  const dark = appearance.theme === 'dark' || (appearance.theme === 'system' && systemDark)
  const toast = useCallback((text: string, error = false) => { const id = Date.now() + Math.random(); setToasts(v => [...v.slice(-3), { id, text, error }]); setTimeout(() => setToasts(v => v.filter(t => t.id !== id)), error ? 8000 : 4200) }, [])
  const run = useCallback((action: () => Promise<unknown>) => { void action().catch(error => toast((error as Error).message, true)) }, [toast])
  const ask = (p: Prompt) => new Promise<string | null>(resolve => { promptResolve.current = resolve; setPromptValue(p.value || ''); setPrompt(p) })
  const closePrompt = (value: string | null) => { setPrompt(null); promptResolve.current(value) }
  const showNoteRef = useRef<(next: Note, content: string, isDirty: boolean, nextConflict: Note | null) => void>(() => {})
  const writeDraftRef = useRef<(path: string, content: string, revision: string) => void>(() => {})
  const rememberActiveRef = useRef<() => void>(() => {})
  const scheduleAutosaveRef = useRef<() => void>(() => {})
  showNoteRef.current = (next, content, isDirty, nextConflict) => {
    window.clearTimeout(contentSyncTimer.current)
    contentSyncTimer.current = 0
    window.clearTimeout(draftTimer.current)
    draftTimer.current = 0
    window.clearTimeout(autosaveTimer.current)
    autosaveTimer.current = 0
    pendingDocRef.current = null
    noteRef.current = next
    contentRef.current = content
    dirtyRef.current = isDirty
    conflictRef.current = nextConflict
    setNote(next)
    setContent(content)
    setDirty(isDirty)
    setConflict(nextConflict)
    setSaveError('')
    localStorage.setItem('echo:last-note', next.path)
    tabMemory.current.set(next.path, { note: next, content, dirty: isDirty, conflict: nextConflict })
    const max = tabLimit(settingsRef.current.maxTabs)
    while (tabMemory.current.size > max) {
      const oldest = [...tabMemory.current.entries()].find(([key, value]) => key !== next.path && !value.dirty)?.[0]
        ?? [...tabMemory.current.keys()].find(key => key !== next.path)
      if (!oldest) break
      tabMemory.current.delete(oldest)
    }
    if (!settingsRef.current.multiTabs) return
    applyTabs(pushTab(tabsRef.current, next.path, max))
    if (isDirty) scheduleAutosaveRef.current()
  }
  writeDraftRef.current = (path, content, revision) => {
    window.clearTimeout(draftTimer.current)
    try { localStorage.setItem(draftKey(path), JSON.stringify({ content, revision })) }
    catch { toast('本地草稿空间不足，请及时保存笔记。', true) }
  }
  rememberActiveRef.current = () => {
    flushPendingContent(false)
    const current = noteRef.current
    if (!current) return
    if (previewRef.current) previewScrolls.current.set(current.path, previewRef.current.scrollTop)
    tabMemory.current.set(current.path, { note: current, content: contentRef.current, dirty: dirtyRef.current, conflict: conflictRef.current })
    if (dirtyRef.current) writeDraftRef.current(current.path, contentRef.current, current.revision)
  }
  const acceptNote = useCallback((next: Note) => {
    showNoteRef.current(next, next.content, false, null)
  }, [])
  const refreshInFlight = useRef<Promise<{ notes: NoteSummary[]; tree: TreeEntry[] }> | null>(null)
  const refresh = useCallback(async (coalesce = false): Promise<{ notes: NoteSummary[]; tree: TreeEntry[] }> => {
    if (coalesce && refreshInFlight.current) return refreshInFlight.current
    if (refreshInFlight.current) {
      await refreshInFlight.current.catch(() => {})
    }
    const task = (async () => {
      const results = await Promise.all([api<NoteSummary[]>('/notes'), api<TreeEntry[]>('/tree'), api<string[]>('/groups'), api<string[]>('/tags'), api<Task[]>('/tasks'), api<Reminder[]>('/reminders'), api<Plan[]>('/plans'), api<CustomTask[]>('/custom-tasks')])
      if (!mounted.current) return { notes: [] as NoteSummary[], tree: [] as TreeEntry[] }
      const notesList = results[0] || []
      const treeList = results[1] || []
      setNotes(notesList); setTree(treeList); setGroups(results[2] || []); setTags(results[3] || []); setTasks(results[4] || []); setReminders(results[5] || []); setPlans(results[6] || []); setCustomTasks(results[7] || [])
      return { notes: notesList, tree: treeList }
    })()
    refreshInFlight.current = task
    try {
      return await task
    } finally {
      if (refreshInFlight.current === task) refreshInFlight.current = null
    }
  }, [])
  const saveActive = useCallback(async (force = false): Promise<void> => {
    flushPendingContent()
    const current = noteRef.current
    if (agentPendingRef.current || !current || !dirtyRef.current) return
    if (conflictRef.current && !force) { setConflict(conflictRef.current); return Promise.reject(new Error('请先解决笔记版本冲突。')) }
    const path = current.path
    let fallback: TabMemory = { note: current, content: contentRef.current, dirty: true, conflict: conflictRef.current }
    const run = async () => {
      while (mounted.current) {
        const live = noteRef.current?.path === path
        const mem = tabMemory.current.get(path) ?? fallback
        const note = live && noteRef.current ? noteRef.current : mem.note
        const snapshot = live ? contentRef.current : mem.content
        const isDirty = live ? dirtyRef.current : mem.dirty || mem.content !== note.content
        const conflict = live ? conflictRef.current : mem.conflict
        if (!note || !isDirty) return
        if (conflict && !force) {
          if (live) { setConflict(conflict); conflictRef.current = conflict; throw new Error('请先解决笔记版本冲突。') }
          return
        }
        writeDraftRef.current(path, snapshot, note.revision)
        if (live) { setSaving(true); setSaveError('') }
        try {
          const saved = await api<Note>('/notes', json('PUT', { path, content: snapshot, revision: note.revision, force }))
          if (!mounted.current) return
          const stillLive = noteRef.current?.path === path
          const latest = stillLive ? contentRef.current : (tabMemory.current.get(path)?.content ?? snapshot)
          const stillDirty = latest !== snapshot
          const keptConflict = stillDirty ? (stillLive ? conflictRef.current : tabMemory.current.get(path)?.conflict ?? null) : null
          if (stillLive) {
            noteRef.current = saved
            setNote(saved)
            dirtyRef.current = stillDirty
            setDirty(stillDirty)
            setSaveError('')
            if (!stillDirty) { setConflict(null); conflictRef.current = null }
          }
          fallback = { note: saved, content: latest, dirty: stillDirty, conflict: keptConflict }
          tabMemory.current.set(path, fallback)
          if (!stillDirty) localStorage.removeItem(draftKey(path))
          else writeDraftRef.current(path, latest, saved.revision)
          suppressExternalUntil.current = Date.now() + 500
          window.clearTimeout(externalRefreshTimer.current)
          void refresh().catch(() => {})
          if (!stillDirty) return
        } catch (err) {
          const stillLive = noteRef.current?.path === path
          if (stillLive) setSaveError((err as Error).message)
          if (err instanceof ApiError && err.status === 409 && err.data.current) {
            const disk = err.data.current as Note
            if (stillLive) { setConflict(disk); conflictRef.current = disk }
            const existing = tabMemory.current.get(path)
            if (existing) tabMemory.current.set(path, { ...existing, conflict: disk, dirty: true })
          }
          throw err
        } finally {
          if (noteRef.current?.path === path) setSaving(false)
        }
      }
    }
    const previous = saveQueues.current.get(path) ?? Promise.resolve()
    const pending = previous.catch(() => {}).then(run)
    saveQueues.current.set(path, pending.catch(() => {}))
    flight.current = pending
    try { await pending } finally { if (flight.current === pending) flight.current = null }
  }, [refresh, flushPendingContent])
  async function prepareRepositorySwitch() {
    agentInterrupt.current()
    await saveActive()
    if (flushDrawing.current) await flushDrawing.current()
  }
  const loadNote = useCallback(async (path: string, save = true) => {
    if (noteRef.current?.path !== path || agentPendingRef.current) agentInterrupt.current()
    const gen = ++switchGen.current
    const leaving = noteRef.current
    if (save && leaving && leaving.path !== path) {
      rememberActiveRef.current()
      if (dirtyRef.current) void saveActive().catch(error => { if (noteRef.current?.path === leaving.path) toast(error.message, true) })
    } else if (save) {
      await saveActive()
      if (switchGen.current !== gen) return leaving
    }
    setOfficePath(null)
    setTempMdPath(null)
    setView('note')
    if (matchMedia('(max-width: 760px)').matches) setSidebarOpen(false)
    const cached = leaving?.path === path ? undefined : tabMemory.current.get(path)
    if (cached) {
      showNoteRef.current(cached.note, cached.content, cached.dirty, cached.conflict)
      setSwitchingPath(null)
      const verify = async () => {
        if (!mounted.current || switchGen.current !== gen) return
        try {
          const next = await api<Note>(`/notes?path=${query(path)}`)
          if (!mounted.current || switchGen.current !== gen) return
          const mem = tabMemory.current.get(path)
          const live = noteRef.current?.path === path
          const isDirty = live ? dirtyRef.current : Boolean(mem?.dirty)
          if (isDirty) {
            const baseRevision = (live ? noteRef.current?.revision : mem?.note.revision) || ''
            if (baseRevision && baseRevision !== next.revision) {
              if (live) { setConflict(next); conflictRef.current = next }
              const current = tabMemory.current.get(path)
              if (current) tabMemory.current.set(path, { ...current, conflict: next })
            }
            return
          }
          if (live && (noteRef.current?.revision !== next.revision || contentRef.current !== next.content)) showNoteRef.current(next, next.content, false, null)
        } catch { /* keep cached tab visible when background check fails */ }
      }
      if (typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(() => { void verify() })
      } else {
        window.setTimeout(() => { void verify() }, 60)
      }
      return cached.note
    }
    if (leaving && leaving.path !== path) setSwitchingPath(path)
    const next = await api<Note>(`/notes?path=${query(path)}`)
    if (!mounted.current || switchGen.current !== gen) return next
    setSwitchingPath(current => current === path ? null : current)
    const stored = localStorage.getItem(draftKey(path))
    if (stored) {
      try {
        const draft = JSON.parse(stored) as { content?: string; revision?: string }
        if (typeof draft.content === 'string' && draft.content !== next.content) {
          showNoteRef.current(next, draft.content, true, draft.revision !== next.revision ? next : null)
          if (draft.revision === next.revision) toast('已恢复未保存的本地草稿。')
          return next
        }
        localStorage.removeItem(draftKey(path))
      } catch { localStorage.removeItem(draftKey(path)) }
    }
    showNoteRef.current(next, next.content, false, null)
    return next
  }, [saveActive, setTempMdPath, toast])
  async function openOffice(path: string) {
    rememberActiveRef.current()
    if (dirtyRef.current) void saveActive().catch(error => toast(error.message, true))
    else await saveActive()
    if (flushDrawing.current) await flushDrawing.current()
    setDrawing(null)
    setTempMdPath(null)
    setOfficePath(path)
    setView('note')
    setRevealEntry({ path })
    if (settingsRef.current.multiTabs) applyTabs(pushTab(tabsRef.current, path, tabLimit(settingsRef.current.maxTabs)))
    if (matchMedia('(max-width: 760px)').matches) setSidebarOpen(false)
  }
  async function openTempMarkdown(path: string, save = true) {
    if (save) {
      rememberActiveRef.current()
      if (dirtyRef.current) void saveActive().catch(error => toast(error.message, true))
      else await saveActive()
      if (flushDrawing.current) await flushDrawing.current()
    }
    if (!readTempMarkdown(path)) {
      applyTabs(tabsRef.current.filter(item => item !== path))
      toast('临时预览已失效。', true)
      return
    }
    setDrawing(null)
    setOfficePath(null)
    setTempMdPath(path)
    setView('note')
    applyTabs(pushTab(tabsRef.current, path, tabLimit(settingsRef.current.maxTabs)))
    if (matchMedia('(max-width: 760px)').matches) setSidebarOpen(false)
  }
  async function importDroppedMarkdown(files: File[]) {
    const markdown = files.filter(file => /\.md$/i.test(file.name))
    if (!markdown.length) {
      if (files.some(file => !file.type.startsWith('image/'))) toast('请拖入 .md 文件进行预览。', true)
      return
    }
    await saveActive()
    if (flushDrawing.current) await flushDrawing.current()
    let last = ''
    let opened = 0
    for (const file of markdown) {
      let content = ''
      try { content = await readDroppedText(file) } catch { toast(`无法读取 ${file.name}。`, true); continue }
      try {
        const created = createTempMarkdown(file.name, content)
        last = tempMarkdownPath(created.id)
        applyTabs(pushTab(tabsRef.current, last, tabLimit(settingsRef.current.maxTabs)))
        opened += 1
      } catch (error) { toast(error instanceof Error ? error.message : '无法预览该 Markdown 文件。', true) }
    }
    if (!last || !readTempMarkdown(last)) return
    setDrawing(null)
    setOfficePath(null)
    setTempMdPath(last)
    setView('note')
    if (matchMedia('(max-width: 760px)').matches) setSidebarOpen(false)
    if (opened > 1) toast(`已打开 ${opened} 个 Markdown 预览。`)
  }
  function dragHasFiles(event: { dataTransfer: DataTransfer | null }) {
    return Array.from(event.dataTransfer?.types || []).includes('Files')
  }
  function onMarkdownDragEnter(event: ReactDragEvent) {
    if (!dragHasFiles(event)) return
    event.preventDefault()
    dropDepth.current += 1
    setDropActive(true)
  }
  function onMarkdownDragOver(event: ReactDragEvent) {
    if (!dragHasFiles(event)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
  }
  function onMarkdownDragLeave(event: ReactDragEvent) {
    if (!dragHasFiles(event)) return
    dropDepth.current = Math.max(0, dropDepth.current - 1)
    if (dropDepth.current === 0) setDropActive(false)
  }
  function onMarkdownDrop(event: ReactDragEvent) {
    if (!dragHasFiles(event)) return
    event.preventDefault()
    dropDepth.current = 0
    setDropActive(false)
    void importDroppedMarkdown(Array.from(event.dataTransfer.files || []))
  }
  const refreshCurrent = useRef<() => void>(() => {})
  refreshCurrent.current = () => {
    void refresh(true).catch(() => {})
    const current = noteRef.current
    if (current && !dirtyRef.current && !flight.current) void api<Note>(`/notes?path=${query(current.path)}`).then(next => { if (noteRef.current?.path === next.path && !dirtyRef.current && !flight.current && noteRef.current.revision !== next.revision) acceptNote(next) }).catch(() => {})
  }
  useEffect(() => {
    mounted.current = true
    void (async () => {
      try {
        let share = readShareTarget(window.location.href)
        if (share) {
          try {
            const switched = await api<RepositoryList>('/repositories/switch', json('POST', { path: share.repo }))
            if (!mounted.current) return
            if (switched.switched) {
              leaveRepositoryRef.current()
              return
            }
            clearShareLocation()
          } catch (error) {
            if (!mounted.current) return
            clearShareLocation()
            toast(`无法打开分享链接：${(error as Error).message}`, true)
            share = null
          }
        }
        const [loaded, agentLoaded] = await Promise.all([api<Settings>('/settings'), api<AgentConfig>('/agent/config').catch(() => null)])
        if (!mounted.current) return
        setAgentConfig(agentLoaded)
        if (agentLoaded?.enabled && localStorage.getItem('echo:agent-open') === '1') setAgentOpen(true)
        const loadedSettings = completeSettings(loaded)
        settingsRef.current = loadedSettings
        setSettings(loadedSettings)
        if (loadedSettings.versionRepoEnabled) {
          try {
            const status = await api<VersionRepoStatus>('/version-repo/status')
            if (mounted.current) setVersionRepoReady(status.initialized)
          } catch { if (mounted.current) setVersionRepoReady(false) }
        }
        const snapshot = await refresh()
        if (!mounted.current) return
        const list = snapshot?.notes || []
        const libraryPaths = new Set([...list.map(item => item.path), ...collectOfficePaths(snapshot?.tree || [])])
        const open = tabsRef.current.filter(path => isTempMarkdownPath(path) ? Boolean(readTempMarkdown(path)) : !loadedSettings.multiTabs || libraryPaths.has(path))
        const unchanged = open.length === tabsRef.current.length && open.every((item, index) => item === tabsRef.current[index])
        if (!unchanged) applyTabs(open)
        pruneTempMarkdownStorage(tabsRef.current)
        const last = localStorage.getItem('echo:last-note')
        const fallback = list.find(item => item.path === last)?.path || list[0]?.path
        const shared = share && list.some(item => item.path === share.note) ? share.note : ''
        if (share && !shared) toast('分享链接中的笔记不存在。', true)
        const path = shared || fallback
        if (path) await loadNote(path, false)
      } catch (e) { setFatal((e as Error).message) } finally { setLoading(false) }
    })()
    const events = new EventSource(apiURL('/api/events'))
    const changed = () => {
      if (Date.now() < suppressExternalUntil.current) return
      window.clearTimeout(externalRefreshTimer.current)
      externalRefreshTimer.current = window.setTimeout(() => refreshCurrent.current(), 250)
    }
    // 切换完成后再保存会把旧笔记写进新仓库，因此这里只退出并重新加载。发起切换的窗口会先保存。
    events.onmessage = (event: MessageEvent) => {
      try {
        const data = JSON.parse(String(event.data)) as { type?: string }
        if (data?.type === 'switched') { leaveRepositoryRef.current(); return }
      } catch { /* 非 JSON 事件仍按内容变更处理 */ }
      changed()
    }
    events.addEventListener('changed', changed); events.addEventListener('reminder', changed)
    const focus = () => refreshCurrent.current()
    window.addEventListener('focus', focus)
    const poll = window.setInterval(focus, 30000)
    return () => { mounted.current = false; events.close(); window.clearTimeout(externalRefreshTimer.current); clearInterval(poll); window.removeEventListener('focus', focus) }
  }, [applyTabs, refresh, loadNote])
  useEffect(() => {
    if (!note?.path || !versionRepoReady || !settings.versionRepoEnabled) { setNoteVersions([]); setActiveVersionId(''); return }
    const cached = versionCache.current.get(note.path)
    if (cached) {
      setNoteVersions(cached)
      setActiveVersionId(current => cached.some(item => item.id === current) ? current : (cached[0]?.id || ''))
    }
    let canceled = false
    void api<NoteVersion[]>(`/note-versions?path=${query(note.path)}`).then(items => {
      if (canceled) return
      versionCache.current.set(note.path, items)
      setNoteVersions(items)
      setActiveVersionId(current => items.some(item => item.id === current) ? current : (items[0]?.id || ''))
    }).catch(() => { if (!canceled) { setNoteVersions([]); setActiveVersionId('') } })
    return () => { canceled = true }
  }, [note?.path, note?.revision, versionRepoReady, settings.versionRepoEnabled])
  useEffect(() => {
    if (dialog !== 'about') return
    let canceled = false
    void api<{ version?: string }>('/health').then(info => {
      if (!canceled) setBuildVersion(info.version?.trim() || 'dev')
    }).catch(() => { if (!canceled) setBuildVersion('dev') })
    return () => { canceled = true }
  }, [dialog])
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)'); const change = () => setSystemDark(media.matches); media.addEventListener('change', change)
    return () => media.removeEventListener('change', change)
  }, [])
  useEffect(() => {
    const media = matchMedia('(max-width: 760px)')
    const change = () => setSidebarOpen(!media.matches)
    media.addEventListener('change', change)
    return () => media.removeEventListener('change', change)
  }, [])
  useEffect(() => { document.documentElement.dataset.theme = dark ? 'dark' : 'light'; document.documentElement.dataset.style = appearance.uiStyle || 'sage'; document.documentElement.dataset.font = appearance.uiFont || 'source-han'; document.documentElement.dataset.fontWeight = appearance.uiFontWeight || 'regular'; document.documentElement.style.setProperty('--accent', appearance.accent) }, [dark, appearance.accent, appearance.uiStyle, appearance.uiFont, appearance.uiFontWeight])
  useEffect(() => { document.documentElement.dataset.animations = String(settings.animations); document.documentElement.dataset.noteWidth = settings.noteWidth; localStorage.setItem('echo:settings', JSON.stringify(settings)) }, [settings])
  useEffect(() => { localStorage.setItem(tabsKey, JSON.stringify(tabs)) }, [tabs])
  useEffect(() => {
    const max = tabLimit(settings.maxTabs)
    const active = tempMdPathRef.current || officePath || noteRef.current?.path || null
    if (tabsRef.current.length > max) applyTabs(limitTabs(tabsRef.current, max, active))
    while (tabMemory.current.size > max) {
      const oldest = [...tabMemory.current.entries()].find(([key, value]) => key !== active && !value.dirty)?.[0]
        ?? [...tabMemory.current.keys()].find(key => key !== active)
      if (!oldest) break
      tabMemory.current.delete(oldest)
    }
  }, [settings.maxTabs, officePath, applyTabs])
  const scheduleAutosave = useCallback(() => {
    window.clearTimeout(autosaveTimer.current)
    if (!dirtyRef.current || conflictRef.current || agentPendingRef.current) {
      autosaveTimer.current = 0
      return
    }
    autosaveTimer.current = window.setTimeout(() => {
      autosaveTimer.current = 0
      if (!dirtyRef.current || conflictRef.current || agentPendingRef.current) return
      void saveActive().catch(() => {})
    }, 800)
  }, [saveActive])
  scheduleAutosaveRef.current = scheduleAutosave
  useEffect(() => {
    if (!dirty || conflict || conflictRef.current || agentPending) {
      window.clearTimeout(autosaveTimer.current)
      autosaveTimer.current = 0
      return
    }
    scheduleAutosave()
    return () => { window.clearTimeout(autosaveTimer.current) }
  }, [dirty, conflict, agentPending, scheduleAutosave])
  useEffect(() => {
    const before = (e: BeforeUnloadEvent) => {
      flushPendingContent()
      const current = noteRef.current
      if (current && dirtyRef.current) writeDraftRef.current(current.path, contentRef.current, current.revision)
      if (dirtyRef.current) { e.preventDefault(); e.returnValue = '' }
    }
    const key = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); void saveActive().catch(err => toast(err.message, true)) }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setFocusMode(false); setSidebarOpen(true); requestAnimationFrame(() => document.querySelector<HTMLInputElement>('[aria-label="搜索笔记"]')?.focus()) }
      if (e.key === 'Escape' && focusMode && !dialog && !manage && !drawing && !fullscreenPreview) { e.preventDefault(); exitFocusMode() }
    }
    window.addEventListener('beforeunload', before); window.addEventListener('keydown', key)
    return () => { window.removeEventListener('beforeunload', before); window.removeEventListener('keydown', key) }
  }, [saveActive, flushPendingContent, toast, focusMode, dialog, manage, drawing, fullscreenPreview])
  useEffect(() => { if (view !== 'note' || officePath || tempMdPath || !note) setFocusMode(false) }, [view, officePath, tempMdPath, note])
  useEffect(() => {
    if (!switchingPath) { setSwitchLoaderPath(null); return }
    const id = window.setTimeout(() => setSwitchLoaderPath(switchingPath), 90)
    return () => window.clearTimeout(id)
  }, [switchingPath])
  useEffect(() => {
    if (!switchingPath) { setSwitchLoaderPath(null); return }
    const id = window.setTimeout(() => setSwitchLoaderPath(switchingPath), 90)
    return () => window.clearTimeout(id)
  }, [switchingPath])
  useLayoutEffect(() => {
    if (!note?.path || !previewRef.current) return
    previewRef.current.scrollTop = previewScrolls.current.get(note.path) ?? 0
  }, [note?.path])
  useEffect(() => { if (tempMdPath && !readTempMarkdown(tempMdPath)) setTempMdPath(null) }, [tempMdPath, setTempMdPath])
  useEffect(() => { if (!search) { setSearchPaths(null); return } let canceled = false; const id = setTimeout(() => { void api<NoteSummary[]>(`/notes?q=${query(search)}`).then(list => { if (!canceled) setSearchPaths(list.map(n => n.path)) }).catch(() => {}) }, 180); return () => { canceled = true; clearTimeout(id) } }, [search, notes])
  const notified = useRef(new Set<string>())
  useEffect(() => {
    const pending = reminders.filter(r => !r.acknowledged && !notified.current.has(r.id))
    if (!pending.length) return
    pending.forEach(r => notified.current.add(r.id))
    void (async () => {
      const claimed: Reminder[] = []
      for (const reminder of pending) { try { if ((await api<{ claimed: boolean }>('/reminders/ack', json('POST', { id: reminder.id }))).claimed) claimed.push(reminder) } catch { notified.current.delete(reminder.id) } }
      if (claimed.length) { toast(`${claimed.length} 项计划已到提醒时间，可在右上角提醒中心查看。`); if ('Notification' in window && Notification.permission === 'granted') new Notification('Echo · 计划提醒', { body: claimed.length === 1 ? claimed[0].text : `${claimed.length} 项计划需要关注。`, tag: 'echo-reminders' }) }
    })()
  }, [reminders, toast])
  const changeContent = useCallback((value: string) => {
    window.clearTimeout(contentSyncTimer.current)
    contentSyncTimer.current = 0
    pendingDocRef.current = null
    setContent(value); contentRef.current = value; setDirty(true); dirtyRef.current = true; setSaveError(prev => prev ? '' : prev)
    const current = noteRef.current
    if (!current) return
    tabMemory.current.set(current.path, { note: current, content: value, dirty: true, conflict: conflictRef.current })
    window.clearTimeout(draftTimer.current)
    draftTimer.current = window.setTimeout(() => {
      if (noteRef.current?.path !== current.path || contentRef.current !== value) return
      writeDraftRef.current(current.path, value, noteRef.current.revision)
    }, 300)
    scheduleAutosave()
  }, [scheduleAutosave])
  const handleDocChange = useCallback((getDoc: () => string) => {
    const current = noteRef.current
    if (!current) return
    dirtyRef.current = true
    setDirty(true)
    setSaveError(prev => prev ? '' : prev)
    pendingDocRef.current = { path: current.path, getDoc }
    window.clearTimeout(contentSyncTimer.current)
    contentSyncTimer.current = window.setTimeout(() => {
      flushPendingContent()
    }, 200)
    window.clearTimeout(draftTimer.current)
    draftTimer.current = window.setTimeout(() => {
      if (noteRef.current?.path !== current.path) return
      const value = flushPendingContent()
      if (noteRef.current?.path !== current.path) return
      writeDraftRef.current(current.path, value, noteRef.current.revision)
    }, 300)
    scheduleAutosave()
  }, [flushPendingContent, scheduleAutosave])
  const editTable = useCallback((startLine: number, action: TableEditAction) => {
    flushPendingContent()
    const next = applyTableEdit(contentRef.current, startLine, action)
    if (!next || next === contentRef.current) return
    if (editorController.current) editorController.current.replaceDoc(next)
    else changeContent(next)
  }, [changeContent, flushPendingContent])
  function saveNoteTitle(title: string) {
    flushPendingContent()
    const current = noteRef.current
    if (!current) return
    const nextContent = applyNoteTitle(contentRef.current, title)
    const next = { ...current, title }
    noteRef.current = next
    setNote(next)
    setNotes(items => items.map(item => item.path === current.path ? { ...item, title } : item))
    if (nextContent !== contentRef.current) changeContent(nextContent)
    void saveActive().catch(error => toast(error.message, true))
  }
  const scrollPreviewHeading = useCallback((line: number) => {
    const heading = previewRef.current?.querySelector<HTMLElement>(`[data-heading-line="${line}"]`)
    heading?.scrollIntoView({ block: 'start', behavior: settingsRef.current.animations && !matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'auto' })
    if (mode !== 'source') heading?.focus({ preventScroll: true })
  }, [mode])
  const navigateHeading = useCallback((line: number) => {
    if (mode === 'source') {
      sourceArea.current?.querySelector('.cm-editor')?.dispatchEvent(new CustomEvent('echo:goto-line', { detail: line, bubbles: true }))
      if (settingsRef.current.sourceSplitPreview) scrollPreviewHeading(line)
    } else scrollPreviewHeading(line)
    if (matchMedia('(max-width: 760px)').matches) setOutlineOpen(false)
  }, [mode, scrollPreviewHeading])
  const closeOutline = useCallback(() => { setOutlineOpen(false); outlineButton.current?.focus() }, [])
  function closeFullscreenPreview() { setFullscreenPreview(false); fullscreenButton.current?.focus() }
  function exitFocusMode() { setFocusMode(false); focusButton.current?.focus() }
  async function createNote(parent = '') {
    const value = await ask({ title: '新建笔记', label: parent ? '笔记名称' : '笔记路径', value: '未命名笔记.md', description: parent ? `创建位置：${parent}\n填写笔记名称，可用 / 创建多层目录。` : '支持用 / 创建多层目录，例如：工作/项目想法.md', confirm: '创建笔记' })
    if (!value?.trim()) return
    const name = value.trim().replace(/\\/g, '/')
    const relative = /\.md$/i.test(name) ? name : `${name}.md`
    const path = parent ? `${parent}/${relative}` : relative
    await saveActive()
    const next = await api<Note>('/notes', json('POST', { path, content: '' }))
    setOfficePath(null); setTempMdPath(null); acceptNote(next); setMode('source'); setView('note')
    if (!parent || matchMedia('(max-width: 760px)').matches) setSidebarOpen(false)
    await refresh(); setRevealEntry({ path: next.path }); toast('笔记已创建。')
  }
  async function newFolder(parent = '') {
    const value = await ask({ title: parent ? '新建目录' : '新建文件夹', label: parent ? '目录名称' : '文件夹路径', description: parent ? `创建位置：${parent}\n填写子目录名称，可用 / 创建多层目录。` : '例如：工作/项目资料', confirm: parent ? '创建目录' : '创建文件夹' })
    if (!value?.trim()) return
    const name = value.trim().replace(/\\/g, '/')
    const path = parent ? `${parent}/${name}` : name
    await api('/folders', json('POST', { path })); await refresh(); setRevealEntry({ path }); toast('目录已创建。')
  }
  async function createDrawing(parent = '') {
    const value = await ask({ title: '新建绘图', label: parent ? '绘图名称' : '绘图路径', value: '未命名绘图.excalidraw', description: parent ? `创建位置：${parent}\n填写绘图名称，可用 / 创建多层目录。` : '支持用 / 创建多层目录，例如：工作/架构图.excalidraw', confirm: '创建绘图' })
    if (!value?.trim()) return
    const name = value.trim().replace(/\\/g, '/')
    const relative = /\.excalidraw$/i.test(name) ? name : `${name}.excalidraw`
    const path = parent ? `${parent}/${relative}` : relative
    const created = await api<Drawing>('/drawings', json('POST', { path }))
    await refresh(); setRevealEntry({ path: created.path }); setDrawing({ path: created.path, editing: true })
    if (matchMedia('(max-width: 760px)').matches) setSidebarOpen(false)
    toast('绘图已创建。')
  }
  async function createDrawio(parent = '') {
    const value = await ask({ title: '新建 Draw.io', label: parent ? '绘图名称' : '绘图路径', value: '未命名图表.drawio', description: parent ? `创建位置：${parent}\n填写绘图名称，可用 / 创建多层目录。` : '支持用 / 创建多层目录，例如：工作/流程图.drawio', confirm: '创建 Draw.io' })
    if (!value?.trim()) return
    const name = value.trim().replace(/\\/g, '/')
    const relative = /\.drawio$/i.test(name) ? name : `${name}.drawio`
    const path = parent ? `${parent}/${relative}` : relative
    const created = await api<Drawing>('/drawings', json('POST', { path }))
    await refresh(); setRevealEntry({ path: created.path }); setDrawing({ path: created.path, editing: true })
    if (matchMedia('(max-width: 760px)').matches) setSidebarOpen(false)
    toast('Draw.io 图表已创建。')
  }
  const editDrawing = useCallback((path: string) => {
    if (document.fullscreenElement) { setFullscreenPreview(false); void document.exitFullscreen().catch(() => {}) }
    setOfficePath(null)
    setDrawing({ path, editing: true })
  }, [])
  const askDeleteDrawing = useCallback((path: string) => {
    setDrawingDelete(path)
  }, [])
  async function confirmDeleteDrawing(mode: 'file' | 'reference') {
    const path = drawingDelete
    const notePath = noteRef.current?.path
    if (!path || !notePath) { setDrawingDelete(null); return }
    setDrawingDelete(null)
    flushPendingContent()
    const current = contentRef.current
    const next = mode === 'file'
      ? removeAllDrawingReferences(current, notePath, path)
      : removeDrawingReference(current, notePath, path)
    if (next !== current) changeContent(next)
    if (mode === 'file') {
      if (flushDrawing.current) await flushDrawing.current()
      await saveActive()
      await api(`/drawings?path=${query(path)}`, json('DELETE'))
      setDrawing(currentDrawing => currentDrawing && affectsPath(currentDrawing.path, path) ? null : currentDrawing)
      await refresh()
      toast('绘图已移至回收站，引用已删除。')
      return
    }
    toast('已删除绘图引用。')
  }
  async function insertDrawing() {
    const notePath = noteRef.current?.path
    if (!notePath) throw new Error('请先新建笔记。')
    const created = await api<Drawing>('/drawings', json('POST', { notePath }))
    if (!created.markdownPath) throw new Error('绘图引用缺失。')
    setDrawing({ path: created.path, editing: true })
    return created.markdownPath
  }
  function clearActive() {
    window.clearTimeout(contentSyncTimer.current); contentSyncTimer.current = 0
    window.clearTimeout(draftTimer.current); draftTimer.current = 0
    window.clearTimeout(autosaveTimer.current); autosaveTimer.current = 0
    pendingDocRef.current = null
    editorController.current = null; noteRef.current = null; contentRef.current = ''; dirtyRef.current = false; setNote(null); setContent(''); setDirty(false); setSaveError('')
  }
  async function closeTab(path: string) {
    if (!tabsRef.current.includes(path)) return
    const closingTemp = isTempMarkdownPath(path) && tempMdPathRef.current === path
    const closingOffice = !isTempMarkdownPath(path) && isLibraryDocumentPath(path) && officePath === path
    const closingNote = !isTempMarkdownPath(path) && !isLibraryDocumentPath(path) && noteRef.current?.path === path && !officePath && !tempMdPathRef.current
    const closingActive = closingOffice || closingNote || closingTemp
    if (closingNote) agentInterrupt.current()
    if (closingNote) await saveActive()
    const current = tabsRef.current
    if (!current.includes(path)) return
    const neighbor = neighborTab(current, path, item => item !== path)
    if (closingActive && neighbor) {
      if (isTempMarkdownPath(neighbor)) await openTempMarkdown(neighbor, false)
      else if (isLibraryDocumentPath(neighbor)) await openOffice(neighbor)
      else await loadNote(neighbor, false)
    }
    applyTabs(tabsRef.current.filter(item => item !== path))
    if (closingOffice && !neighbor) setOfficePath(null)
    if (!closingActive || neighbor || closingTemp || isLibraryDocumentPath(path)) return
    localStorage.removeItem(draftKey(path))
    clearActive()
  }
  async function manageAction(action: 'rename' | 'move' | 'delete') {
    if (!manage) return
    const item = manage
    setManage(null)
    if (flushDrawing.current) await flushDrawing.current()
    const resource = item.type === 'note' ? 'notes' : item.type === 'drawing' ? 'drawings' : isLibraryDocumentTreeType(item.type) ? 'documents' : 'folders'
    if (action === 'delete') {
      if (await ask({ title: '移至回收站', description: `${item.path}${item.type === 'folder' ? ' 及其内容' : ''}将移至回收站，可随时恢复。`, confirm: '移至回收站', danger: true }) === null) return
      if (noteRef.current && affectsPath(noteRef.current.path, item.path)) agentInterrupt.current()
      await saveActive()
      await api(`/${resource}?path=${query(item.path)}`, json('DELETE'))
      setDrawing(current => current && affectsPath(current.path, item.path) ? null : current)
      setOfficePath(current => current && affectsPath(current, item.path) ? null : current)
      const removed = (path: string) => affectsPath(path, item.path)
      const previous = tabsRef.current
      const remaining = previous.filter(path => !removed(path))
      applyTabs(remaining)
      previous.filter(removed).forEach(path => localStorage.removeItem(draftKey(path)))
      const active = noteRef.current?.path
      if (active && removed(active)) {
        const neighbor = neighborTab(previous, active, path => !removed(path))
        if (settingsRef.current.multiTabs && neighbor) {
          try { await loadNote(neighbor, false) } catch (error) { clearActive(); throw error }
        } else clearActive()
      }
      setSelected(paths => paths.filter(path => !removed(path)))
      await refresh()
      toast('已移至回收站。')
      return
    }
    const value = await ask({ title: action === 'rename' ? '重命名' : '移动位置', label: '完整路径', value: item.path, description: '填写相对于笔记库的路径，引用将自动更新。', confirm: '保存' })
    if (!value?.trim() || value === item.path) return
    await saveActive()
    let target = value.trim()
    if (item.type === 'note' && !/\.md$/i.test(target)) target = `${target}.md`
    if (item.type === 'drawing') {
      const ext = /\.drawio$/i.test(item.path) ? '.drawio' : '.excalidraw'
      if (!target.toLowerCase().endsWith(ext)) target = target.replace(/\.(?:drawio|excalidraw)$/i, '') + ext
    }
    if (isLibraryDocumentTreeType(item.type)) {
      const ext = item.type === 'html' ? (/\.htm$/i.test(item.path) && !/\.html$/i.test(item.path) ? '.htm' : '.html') : '.' + item.type
      if (!target.toLowerCase().endsWith(ext)) target = target.replace(/\.(?:docx|pptx|xlsx|html|htm)$/i, '') + ext
    }
    const current = item.type === 'note' ? await api<Note>(`/notes?path=${query(item.path)}`) : item.type === 'drawing' ? await api<Drawing>(`/drawings?path=${query(item.path)}`) : isLibraryDocumentTreeType(item.type) ? await api<DocumentMeta>(`/documents?path=${query(item.path)}&meta=1`) : null
    await api(`/${resource}/move`, json('POST', { path: item.path, target, revision: current?.revision }))
    setDrawing(currentDrawing => currentDrawing ? { ...currentDrawing, path: retargetPath(currentDrawing.path, item.path, target) } : currentDrawing)
    setOfficePath(currentPath => currentPath ? retargetPath(currentPath, item.path, target) : currentPath)
    const mapped = tabsRef.current.map(path => retargetPath(path, item.path, target))
    const unique = mapped.filter((path, index) => mapped.indexOf(path) === index)
    applyTabs(unique)
    const active = noteRef.current?.path
    if (active && !isLibraryDocumentTreeType(item.type)) await loadNote(retargetPath(active, item.path, target), false)
    setSelected([])
    await refresh()
    toast('路径已更新。')
  }
  function openClassification(batch = false) { run(async () => { await saveActive(); const current = noteRef.current; setClassBatch(batch); setClassTags(batch ? '' : current?.metadata.tags?.join(', ') || ''); setClassGroup(batch ? '' : current?.metadata.group || ''); setDialog('classification') }) }
  async function applyClassification() { await saveActive(); const paths = classBatch ? selected : note ? [note.path] : []; const updated = await api<Note[]>('/notes/batch', json('POST', { paths, tags: [...new Set(classTags.split(/[,，\n]/).map(s => s.trim()).filter(Boolean))], group: classGroup, revisions: Object.fromEntries(notes.filter(n => paths.includes(n.path)).map(n => [n.path, n.path === noteRef.current?.path ? noteRef.current.revision : n.revision])) })); const active = updated.find(n => n.path === noteRef.current?.path); if (active) acceptNote(active); await refresh(); setDialog(null); toast('标签与分组已更新。') }
  async function categoryAction(kind: 'groups' | 'tags', name?: string, remove = false) { await saveActive(); if (remove && name) { if (await ask({ title: `删除${kind === 'groups' ? '分组' : '标签'}`, description: `删除“${name}”将移除对应分类，笔记文件会保留。`, confirm: '删除', danger: true }) === null) return; await api(`/${kind}?name=${query(name)}`, json('DELETE')) } else { const newName = await ask({ title: `${name ? '重命名' : '新增'}${kind === 'groups' ? '分组' : '标签'}`, label: '名称', value: name, confirm: '保存' }); if (!newName?.trim()) return; await api(`/${kind}`, json(name ? 'PUT' : 'POST', name ? { name, newName: newName.trim() } : { name: newName.trim() })) } await refresh(); if (noteRef.current) await loadNote(noteRef.current.path, false) }
  async function updateTask(task: Task, patch: Partial<Task>) { await saveActive(); const latest = await api<Task[]>('/tasks'); const fresh = latest.find(t => t.id === task.id && t.notePath === task.notePath); if (!fresh) throw new Error('任务已被修改，请刷新后重试。'); const updated = await api<Note>('/tasks', json('PUT', { ...patch, notePath: fresh.notePath, line: fresh.line, id: fresh.id, revision: fresh.revision })); if (updated.path === noteRef.current?.path) acceptNote(updated); await refresh() }
  async function savePlan(plan: PlanDraft) { await api<Plan>('/plans', json(plan.id ? 'PUT' : 'POST', plan)); await refresh() }
  async function deletePlan(plan: Plan) { await api(`/plans?id=${query(plan.id)}`, json('DELETE')); await refresh() }
  async function saveCustomTask(task: CustomTaskDraft) { await api<CustomTask>('/custom-tasks', json(task.id ? 'PUT' : 'POST', task)); await refresh() }
  async function deleteCustomTask(task: CustomTask) { await api(`/custom-tasks?id=${query(task.id)}`, json('DELETE')); await refresh() }
  const upload = useCallback(async (file: File) => { const path = noteRef.current?.path; if (!path) throw new Error('请先新建笔记。'); uploadsInFlight.current++; try { const body = new FormData(); body.append('file', file); const result = await api<{ markdownPath: string }>(`/assets?notePath=${query(path)}`, { method: 'POST', body }); return result.markdownPath } finally { uploadsInFlight.current-- } }, [])
  async function openLocalDirectory() {
    if (openingDirectory) return
    setOpeningDirectory(true)
    try { await api('/storage/open', json('POST')); toast('已打开笔记库目录。') }
    finally { setOpeningDirectory(false) }
  }
  async function prepareStorageAction() { if (uploadsInFlight.current) throw new Error('图片正在上传，请完成后再继续。'); await saveActive(); if (uploadsInFlight.current) throw new Error('图片正在上传，请完成后再继续。') }
  async function saveSettings(next: Settings) {
    await saveActive()
    const prev = settingsRef.current
    const result = completeSettings(await api<Settings>('/settings', json('PUT', next)))
    settingsRef.current = result
    setSettings(result)
    suppressExternalUntil.current = Date.now() + 500
    window.clearTimeout(externalRefreshTimer.current)
    const excludesChanged = prev.scanExcludes.length !== result.scanExcludes.length || prev.scanExcludes.some((item, index) => item !== result.scanExcludes[index])
    const libraryChanged = prev.assetsDir !== result.assetsDir || excludesChanged
    if (result.versionRepoEnabled || prev.versionRepoEnabled) await refreshVersionRepo()
    const maxTabs = tabLimit(result.maxTabs)
    const activeTab = tempMdPathRef.current || officePath || noteRef.current?.path || null
    if (!prev.multiTabs && result.multiTabs && activeTab) {
      applyTabs(pushTab(tabsRef.current, activeTab, maxTabs))
    } else if (result.multiTabs && tabsRef.current.length > maxTabs) {
      applyTabs(limitTabs(tabsRef.current, maxTabs, activeTab))
    }
    if (libraryChanged) {
      await refresh()
      if (noteRef.current) await loadNote(noteRef.current.path, false)
    }
    toast('设置已保存。')
  }
  const refreshVersionRepo = useCallback(async () => {
    if (!settingsRef.current.versionRepoEnabled) { setVersionRepoReady(false); setNoteVersions([]); setActiveVersionId(''); return }
    try {
      const status = await api<VersionRepoStatus>('/version-repo/status')
      setVersionRepoReady(status.initialized)
      if (!status.initialized) { setNoteVersions([]); setActiveVersionId('') }
    } catch { setVersionRepoReady(false); setNoteVersions([]); setActiveVersionId('') }
  }, [])
  const refreshNoteVersions = useCallback(async (path: string) => {
    if (!settingsRef.current.versionRepoEnabled || !versionRepoReady) { setNoteVersions([]); setActiveVersionId(''); return }
    try {
      const items = await api<NoteVersion[]>(`/note-versions?path=${query(path)}`)
      setNoteVersions(items)
      setActiveVersionId(items[0]?.id || '')
    } catch { setNoteVersions([]); setActiveVersionId('') }
  }, [versionRepoReady])
  async function commitNoteVersion(path: string) {
    await saveActive()
    const target = path === noteRef.current?.path ? noteRef.current.path : path
    if (target === noteRef.current?.path && dirtyRef.current) await saveActive()
    const created = await api<NoteVersion>('/note-versions', json('POST', { path: target }))
    await refreshNoteVersions(target)
    setActiveVersionId(created.id)
    toast(`已提交版本 ${created.label}`)
  }
  async function restoreNoteVersion(versionId: string) {
    const current = noteRef.current
    if (!current) return
    const target = noteVersions.find(item => item.id === versionId)
    if (!target || target.id === activeVersionId) return
    if (await ask({ title: '恢复历史版本', description: `将用 ${target.label} 覆盖当前笔记内容。未保存的修改会先尝试保存。`, confirm: '恢复此版本' }) === null) return
    await saveActive()
    const latest = noteRef.current
    if (!latest) return
    const restored = await api<Note>('/note-versions/restore', json('POST', { versionId: target.id, revision: latest.revision }))
    acceptNote(restored)
    setActiveVersionId(target.id)
    await refresh()
    toast(`已恢复到 ${target.label}`)
  }
  async function renameNoteVersion(versionId: string) {
    const target = noteVersions.find(item => item.id === versionId)
    if (!target) return
    const name = await ask({ title: '修改版本名称', label: '版本名称', value: target.label, confirm: '保存' })
    if (!name?.trim() || name.trim() === target.label) return
    const updated = await api<NoteVersion>('/note-versions', json('PUT', { id: versionId, label: name.trim() }))
    const path = noteRef.current?.path
    if (path) await refreshNoteVersions(path)
    if (activeVersionId === versionId) setActiveVersionId(updated.id)
    toast(`版本名称已改为 ${updated.label}`)
  }
  async function deleteNoteVersion(versionId: string) {
    const target = noteVersions.find(item => item.id === versionId)
    if (!target) return
    if (await ask({ title: '确认删除版本', description: `删除 ${target.label} 后无法恢复该快照。`, confirm: '删除', danger: true }) === null) return
    await api(`/note-versions?id=${query(versionId)}`, json('DELETE'))
    const path = noteRef.current?.path
    if (path) await refreshNoteVersions(path)
    if (compareFromId === versionId) setCompareFromId(null)
    toast('已删除历史版本。')
  }
  async function compareNoteVersions(fromId: string, toId: string) {
    if (fromId === toId) return
    const left = noteVersions.find(item => item.id === fromId)
    const right = noteVersions.find(item => item.id === toId)
    if (!left || !right) return
    const [leftBody, rightBody] = await Promise.all([
      api<{ content: string }>(`/note-versions/content?id=${query(fromId)}`),
      api<{ content: string }>(`/note-versions/content?id=${query(toId)}`),
    ])
    setVersionDiff({ leftLabel: left.label, rightLabel: right.label, lines: diffLines(leftBody.content, rightBody.content) })
    setCompareFromId(null)
  }
  async function saveAgent(input: AgentConfigInput) {
    const saved = await saveAgentConfig(input)
    setAgentConfig(saved)
    if (!saved.enabled) { agentInterrupt.current(); setAgentOpen(false); localStorage.setItem('echo:agent-open', '0') }
  }
  function resolveAgentEdits(action: 'accept' | 'reject') {
    if (action === 'reject') {
      flushPendingContent()
      const current = noteRef.current
      if (current && contentRef.current === current.content) { dirtyRef.current = false; setDirty(false); setSaveError(''); localStorage.removeItem(draftKey(current.path)) }
      return
    }
    void saveActive().catch(err => toast(err.message, true))
  }
  function toggleAgent() {
    setAgentOpen(open => {
      const next = !open
      localStorage.setItem('echo:agent-open', next ? '1' : '0')
      return next
    })
  }
  async function shareCurrentNote() {
    const current = noteRef.current
    if (!current) return
    const list = await api<RepositoryList>('/repositories')
    const url = shareURL(window.location.href, list.current, current.path)
    setShareLink(url)
    try {
      await copyShareLink(url)
      toast('分享链接已复制。')
    } catch {
      toast('无法写入剪贴板，请手动复制链接。', true)
    }
  }
  const annotations = useAnnotations(note?.path, toast)
  const annotationLayerRef = useRef<AnnotationLayerHandle>(null)
  useEffect(() => { if (mode !== 'preview') annotations.closeTool() }, [mode, annotations.closeTool])
  useEffect(() => {
    if (!manage || manage.type !== 'note') { setManageVisible(null); return }
    if (annotations.state?.path === manage.path) { setManageVisible(annotations.state.visible); return }
    let alive = true
    setManageVisible(null)
    void api<AnnotationList>(`/annotations?path=${query(manage.path)}`).then(list => { if (alive) setManageVisible(list.visible) }).catch(() => { if (alive) setManageVisible(null) })
    return () => { alive = false }
  }, [manage, annotations.state?.path, annotations.state?.visible])
  const filtered = notes.filter(n => (group === null || n.metadata.group === group) && filterTags.every(t => (n.metadata.tags ?? []).includes(t)) && (!search || (searchPaths ? searchPaths.includes(n.path) : `${n.title} ${n.path}`.toLowerCase().includes(search.toLowerCase()))))
  const noteTitles = useMemo(() => Object.fromEntries(notes.map(item => [item.path, item.title || item.path.replace(/\.md$/i, '')])), [notes])
  const exportPaths = exportNotePath ? [exportNotePath] : exportScope === 'current' ? note ? [note.path] : [] : exportScope === 'selected' ? selected : filtered.map(n => n.path)
  async function doExport() { setBusy(true); try { await exportNotes({ paths: exportPaths, format: exportFormat, lineNumbers: settings.previewLineNumbers, strictLineBreaks: settings.strictLineBreaks, beforeExport: saveActive, onWarning: async warning => (await ask({ title: '导出资源提示', description: [...(warning.missing.length ? [`缺失资源：${warning.missing.join('、')}`] : []), ...(warning.external.length ? [`包含 ${warning.external.length} 张外链图片，离线时可能无法显示。`] : [])].join('\n'), confirm: '继续导出' })) !== null }); setDialog(null); toast(exportFormat === 'pdf' ? '打印视图已打开，请选择“另存为 PDF”。' : '导出已完成。') } finally { setBusy(false) } }
  const selectedCount = selected.length
  const showAnnotations = Boolean(annotations.state?.visible && note && annotations.state.path === note.path)
  const annotationLayer = (readOnly: boolean) => showAnnotations && annotations.state ? <AnnotationLayer ref={readOnly ? undefined : annotationLayerRef} items={annotations.state.items} tool={readOnly || !annotations.toolOpen ? null : annotations.tool} color={annotations.color} strokePixels={annotations.strokePixels} animations={settings.animations} onCreate={annotations.create} onUpdate={annotations.update} onDelete={annotations.remove} onStaleChange={annotations.setStaleIds} /> : null
  const inlineAnnotations = useMemo(() => annotationLayer(false), [showAnnotations, annotations.state, annotations.toolOpen, annotations.tool, annotations.color, annotations.strokePixels, settings.animations, annotations.create, annotations.update, annotations.remove, annotations.setStaleIds])
  const previewVisible = mode === 'preview' || (settings.sourceSplitPreview && mode === 'source')
  const editorVisible = mode === 'source'
  const activeNotePath = note?.path || ''
  const [previewSnapshot, setPreviewSnapshot] = useState<{ path: string; content: string }>({ path: '', content: '' })
  if (previewVisible && (previewSnapshot.path !== activeNotePath || previewSnapshot.content !== content)) {
    setPreviewSnapshot({ path: activeNotePath, content })
  } else if (!previewVisible && previewSnapshot.path !== activeNotePath) {
    setPreviewSnapshot({ path: activeNotePath, content: '' })
  }
  const retainPaths = useMemo(() => tabs.filter(path => !isTempMarkdownPath(path) && !isLibraryDocumentPath(path)).join('\n'), [tabs])
  const noteStats = useMemo(() => {
    let chars = 0
    let lines = 1
    for (let i = 0; i < content.length; i++) {
      const code = content.charCodeAt(i)
      if (code === 10) { lines++; continue }
      if (code === 32 || code === 9 || code === 13 || code === 11 || code === 12) continue
      if (code >= 127 && /\s/.test(content[i])) continue
      chars++
    }
    return { chars: chars.toLocaleString(), lines }
  }, [content])
  const modifiedLabel = useMemo(
    () => note?.modified ? new Date(note.modified).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : '',
    [note?.modified]
  )
  const openOfficeRef = useRef(openOffice)
  openOfficeRef.current = openOffice
  const updateTaskRef = useRef(updateTask)
  updateTaskRef.current = updateTask
  const handleEditorDrawingInsert = useCallback(async () => { try { return await insertDrawing() } catch (error) { toast((error as Error).message, true); return '' } }, [toast])
  const handleNoteReference = useCallback(() => new Promise<string | null>(resolve => setNotePicker(current => { current?.resolve(null); return { resolve } })), [])
  const handleDrawioReference = useCallback(() => new Promise<string | null>(resolve => setDrawioPicker(current => { current?.resolve(null); return { resolve } })), [])
  const handleHtmlReference = useCallback(() => new Promise<string | null>(resolve => setHtmlPicker(current => { current?.resolve(null); return { resolve } })), [])
  const handleEditorSave = useCallback(() => run(saveActive), [run, saveActive])
  const handleEditorReady = useCallback((controller: EditorController) => { if (editorController.current === controller) return; editorController.current = controller; setEditorEpoch(value => value + 1) }, [])
  const handleOpenHtml = useCallback((path: string) => run(() => openOfficeRef.current(path)), [run])
  const handleNavigateNote = useCallback((path: string) => run(() => loadNote(path)), [run, loadNote])
  const handleToggleTask = useCallback((line: number, checked: boolean) => run(async () => {
    const currentPath = noteRef.current?.path
    if (!currentPath) return
    await saveActive()
    const latest = await api<Task[]>('/tasks')
    const task = latest.find(t => t.notePath === currentPath && t.line === line)
    if (!task) throw new Error('任务位置发生变化，请重试。')
    await updateTaskRef.current(task, { status: checked ? 'done' : 'todo' })
  }), [run, saveActive])
  const tempFile = tempMdPath ? readTempMarkdown(tempMdPath) : null
  const visibleTabs = settings.multiTabs ? tabs : tabs.filter(isTempMarkdownPath)
  if (loading || fatal) return <div className="loading-screen"><Logo /><h1>echo.</h1>{fatal ? <><p role="alert">{fatal}</p><button className="button primary" onClick={() => location.reload()}>重新连接</button></> : <><LoaderCircle className="spin" size={20} /><p>正在打开你的本地空间…</p></>}</div>
  return <MotionConfig skipAnimations={!settings.animations} reducedMotion={settings.animations ? 'user' : 'always'} transition={{ duration: settings.animations ? .18 : 0 }}>
    <div className={`app-shell${focusMode ? ' focus-mode' : ''}`} style={{ '--sidebar-width': `${sidebarWidth}px` } as React.CSSProperties} onDragEnter={onMarkdownDragEnter} onDragOver={onMarkdownDragOver} onDragLeave={onMarkdownDragLeave} onDrop={onMarkdownDrop}>
      <Sidebar notes={notes} tree={tree} groups={groups} tags={tags} active={note?.path || ''} view={view} open={sidebarOpen} revealEntry={revealEntry} search={search} setSearch={setSearch} searchPaths={searchPaths} group={group} setGroup={setGroup} filterTags={filterTags} setFilterTags={setFilterTags} selected={selected} setSelected={setSelected} onSelect={path => run(() => loadNote(path))} onView={next => run(async () => { await saveActive(); setOfficePath(null); setView(next); if (matchMedia('(max-width: 760px)').matches) setSidebarOpen(false); await refresh() })} onCreate={() => run(createNote)} onFolder={() => run(newFolder)} onCreateDrawing={() => run(() => createDrawing())} onDraw={() => run(() => createDrawio())} onOpenDrawing={editDrawing} activeDrawing={drawing?.path || ''} onOpenOffice={path => run(() => openOffice(path))} activeOffice={officePath || ''} onManage={(path, type) => setManage({ path, type })} onOpenDirectory={() => run(openLocalDirectory)} openingDirectory={openingDirectory} onSettings={() => setDialog('settings')} onTrash={() => run(async () => { setTrash(await api<TrashEntry[]>('/trash')); setDialog('trash') })} onRepositories={() => setDialog('repositories')} onCategories={() => setDialog('categories')} onClose={() => setSidebarOpen(false)} />
      <div className="sidebar-resizer" hidden={!sidebarOpen} role="separator" aria-label="调整目录宽度" aria-orientation="vertical" tabIndex={0} onKeyDown={e => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { const width = Math.max(220, Math.min(430, sidebarWidth + (e.key === 'ArrowRight' ? 10 : -10))); setSidebarWidth(width); localStorage.setItem('echo:sidebar-width', String(width)) } }} onPointerDown={e => { const start = e.clientX, width = sidebarWidth; e.currentTarget.setPointerCapture(e.pointerId); e.currentTarget.onpointermove = event => setSidebarWidth(Math.max(220, Math.min(430, width + event.clientX - start))); e.currentTarget.onpointerup = event => { const value = Math.max(220, Math.min(430, width + event.clientX - start)); localStorage.setItem('echo:sidebar-width', String(value)); e.currentTarget.onpointermove = null; e.currentTarget.onpointerup = null } }} />
      <main className="main-panel"><header className="topbar"><div className="topbar-left"><button className="icon-button" aria-label={sidebarOpen ? '折叠目录' : '展开目录'} title={sidebarOpen ? '折叠目录' : '展开目录'} aria-expanded={sidebarOpen} aria-controls="note-sidebar" onClick={() => setSidebarOpen(open => !open)}><PanelLeft size={18} /></button><div className="breadcrumb"><span>我的空间</span><ChevronRight size={13} /><span>{view === 'note' ? (tempFile?.name || officePath || note?.path || '全部笔记') : view === 'plans' ? '计划与提醒' : view === 'calendar' ? '日历视图' : '任务看板'}</span></div></div><div className="topbar-actions">{view === 'note' && note && !officePath && !tempMdPath && <button className={`save-status ${dirty ? 'unsaved' : 'saved'}`} title={saveError || 'Ctrl+S 保存'} onClick={() => run(saveActive)}>{saving ? <LoaderCircle size={13} className="spin" /> : saveError ? <AlertTriangle size={13} /> : dirty ? <Cloud size={14} /> : <CheckCheck size={14} />}<span>{saving ? '保存中' : saveError ? '保存失败' : dirty ? '待保存' : '已保存'}</span></button>}{agentConfig?.enabled && <button className="icon-button" aria-label={agentOpen ? '关闭 Agent' : '打开 Agent'} title="笔记 Agent" aria-expanded={agentOpen} onClick={toggleAgent}><Bot size={17} /></button>}<button className="icon-button" aria-label={dark ? '切换明亮模式' : '切换暗黑模式'} onClick={() => run(() => saveSettings({ ...settings, theme: dark ? 'light' : 'dark' }))}>{dark ? <Sun size={17} /> : <Moon size={17} />}</button><button className="icon-button notification-button" aria-label="提醒中心" onClick={() => setDialog('reminders')}><Bell size={17} />{reminders.length > 0 && <i />}</button><button className="icon-button" aria-label="关于 Echo" title="关于" onClick={() => setDialog('about')}><Info size={17} /></button><span className="topbar-divider" /><button className="button export-button" onClick={() => { setExportNotePath(null); setExportScope(selected.length ? 'selected' : note ? 'current' : 'filtered'); setDialog('export') }}><Download size={15} /><span>导出</span></button></div></header>
      {view === 'note' && visibleTabs.length > 0 && <NoteTabs tabs={visibleTabs} active={switchingPath || tempMdPath || officePath || note?.path || ''} loadingPath={switchingPath} dirty={Boolean(dirty && !switchingPath && !officePath && !tempMdPath)} getTabLabel={path => isTempMarkdownPath(path) ? tempMarkdownLabel(path) : undefined} getTabTitle={path => isTempMarkdownPath(path) ? `临时预览 · ${readTempMarkdown(path)?.name || tempMarkdownLabel(path)}` : undefined} onSelect={path => { if (path === (switchingPath || tempMdPath || officePath || noteRef.current?.path)) return; run(() => isTempMarkdownPath(path) ? openTempMarkdown(path) : isLibraryDocumentPath(path) ? openOffice(path) : loadNote(path)) }} onClose={path => run(() => closeTab(path))} />}
      {switchLoaderPath && view === 'note' && <div className="note-switch-progress" role="progressbar" aria-label="正在打开笔记"><i /></div>}
      {selectedCount > 0 && <div className="selection-bar"><span>已选择 {selectedCount} 篇笔记</span><button onClick={() => openClassification(true)}>批量设置分类</button><button onClick={() => { setExportNotePath(null); setExportScope('selected'); setDialog('export') }}>导出所选</button><button className="icon-button" aria-label="取消选择" onClick={() => setSelected([])}><X size={14} /></button></div>}
      {view === 'note' ? <>{tabs.filter(isTempMarkdownPath).map(path => { const file = readTempMarkdown(path); if (!file) return null; return <div key={path} className="keep-alive" hidden={tempMdPath !== path}><TempMarkdownPreview file={file} fontSize={appearance.editorFontSize} lineNumbers={settings.previewLineNumbers} dark={dark} strictLineBreaks={settings.strictLineBreaks} autoParseLinks={settings.autoParseLinks} animations={settings.animations} onClose={() => run(() => closeTab(tempMarkdownPath(file.id)))} /></div> })}{(settings.multiTabs ? tabs.filter(isLibraryDocumentPath) : []).concat(officePath && !(settings.multiTabs && tabs.includes(officePath)) ? [officePath] : []).map(path => <div key={path} className="keep-alive" hidden={officePath !== path || Boolean(tempMdPath)}>{isHtmlPath(path) ? <HtmlPreview path={path} onClose={() => setOfficePath(null)} onError={message => toast(message, true)} /> : <OfficePreview path={path} onClose={() => setOfficePath(null)} onError={message => toast(message, true)} />}</div>)}{note ? <div className="note-workspace" hidden={Boolean(tempMdPath || officePath)}>{switchLoaderPath && <div className="note-switch-mask" role="status"><LoaderCircle className="spin" size={18} /><span>正在打开笔记…</span></div>}<section className="note-heading"><div className="note-title-row"><NoteTitle key={note.path} title={note.title || note.path.replace(/\.md$/i, '')} onSave={saveNoteTitle} /><div className="note-title-actions">{settings.versionRepoEnabled && versionRepoReady && <NoteVersionSelect versions={noteVersions} currentId={activeVersionId} onSelect={id => run(() => restoreNoteVersion(id))} />}<button className="icon-button" aria-label="笔记操作" onClick={() => setManage({ path: note.path, type: 'note' })}><MoreHorizontal size={19} /></button></div></div><div className="note-meta"><button className="meta-button" onClick={() => openClassification()}><FolderOpen size={13} />{note.metadata.group || '未分组'}<ChevronRight size={11} /></button><span className="meta-divider" />{(note.metadata.tags ?? []).map(tag => <button className="tag" key={tag} onClick={() => setFilterTags(filterTags.includes(tag) ? filterTags.filter(t => t !== tag) : [...filterTags, tag])}># {tag}</button>)}<button className="tag-add" onClick={() => openClassification()}><Plus size={12} />{(note.metadata.tags ?? []).length ? '编辑标签' : '添加标签'}</button></div>{note.metadataError && <p className="form-error">文件头格式有误：{note.metadataError}。请在源码中修复后修改分类。</p>}</section>
        <div className="mode-bar"><div className="mode-tabs" role="tablist" aria-label="编辑模式"><button role="tab" aria-selected={mode === 'source'} className={mode === 'source' ? 'active' : ''} onClick={() => setMode('source')}><span>〈/〉</span>源码</button><button role="tab" aria-selected={mode === 'preview'} className={mode === 'preview' ? 'active' : ''} onClick={() => { flushPendingContent(); setMode('preview') }}><BookOpen size={13} />预览</button></div><button ref={fullscreenButton} type="button" className="outline-toggle" aria-label="全屏预览" onClick={() => { flushPendingContent(); setFullscreenPreview(true) }}><Maximize2 size={15} />全屏</button><button ref={focusButton} type="button" className="outline-toggle" aria-label="聚焦" aria-pressed={focusMode} onClick={() => setFocusMode(open => !open)}><Focus size={15} />聚焦</button>{mode === 'preview' && <button type="button" className="outline-toggle" aria-label="标注" aria-expanded={annotations.toolOpen} onClick={() => { void annotations.toggleTool().catch(() => {}) }}><Highlighter size={15} />标注</button>}<button ref={outlineButton} type="button" className="outline-toggle" aria-label="导航" aria-expanded={outlineOpen} aria-controls="note-outline" onClick={() => { flushPendingContent(); setOutlineOpen(open => !open) }}><ListTree size={15} />导航</button><button type="button" className="outline-toggle" aria-label="分享" title="生成分享链接" onClick={() => run(shareCurrentNote)}><Share2 size={15} />分享</button></div>
        <div className="note-body">
          {outlineOpen && <NoteOutline key={note.path} content={content} onNavigate={navigateHeading} onClose={closeOutline} />}
          <div className={`note-content${settings.sourceSplitPreview && mode === 'source' ? ' split-preview' : ''}`}>
            <div ref={sourceArea} className="editor-area" style={editorVisible ? undefined : hiddenPaneStyle} aria-hidden={!editorVisible || undefined}><Editor path={note.path} retainPaths={retainPaths} visible={!tempMdPath && !officePath && view === 'note'} value={content} onChange={changeContent} onDocChange={handleDocChange} fontSize={appearance.editorFontSize} lineNumbers={settings.editorLineNumbers} dark={dark} shortcuts={settings.shortcuts} onUpload={upload} onDrawingInsert={handleEditorDrawingInsert} onNoteReference={handleNoteReference} onDrawioReference={handleDrawioReference} onHtmlReference={handleHtmlReference} onSave={handleEditorSave} onReady={handleEditorReady} /></div><div ref={previewRef} className={`preview-area${annotations.toolOpen && mode === 'preview' ? ' annotating' : ''}${showAnnotations ? ' has-annotations' : ''}`} style={previewVisible ? undefined : hiddenPaneStyle} aria-hidden={!previewVisible || undefined}>{annotations.toolOpen && mode === 'preview' && <AnnotationToolbar tool={annotations.tool} setTool={annotations.setTool} color={annotations.color} setColor={annotations.setColor} strokePixels={annotations.strokePixels} setStrokePixels={annotations.setStrokePixels} canUndo={annotations.undoCount > 0} onUndo={() => { void annotations.undo().catch(() => {}) }} onDone={annotations.closeTool} staleCount={annotations.staleIds.length} onClearStale={() => { void annotations.removeMany(annotations.staleIds) }} items={annotations.state?.path === note.path ? annotations.state.items : []} staleIds={annotations.staleIds} onJump={id => annotationLayerRef.current?.scrollTo(id)} />}<MarkdownView content={previewSnapshot.content} notePath={note.path} noteTitles={noteTitles} fontSize={appearance.editorFontSize} lineNumbers={settings.previewLineNumbers} drawingVersion={drawingVersion} dark={dark} strictLineBreaks={settings.strictLineBreaks} autoParseLinks={settings.autoParseLinks} onEditDrawing={editDrawing} onDeleteDrawing={askDeleteDrawing} onOpenHtml={handleOpenHtml} onEditTable={settings.sourceSplitPreview && mode === 'source' ? editTable : undefined} onNavigate={handleNavigateNote} onToggleTask={handleToggleTask} annotations={inlineAnnotations} /></div>
          </div>
        </div>
        {fullscreenPreview && createPortal(<FullscreenPreview title={note.title || note.path.replace(/\.md$/i, '')} hasAnnotations={showAnnotations} onClose={closeFullscreenPreview}><MarkdownView content={content} notePath={note.path} noteTitles={noteTitles} fontSize={appearance.editorFontSize} lineNumbers={settings.previewLineNumbers} drawingVersion={drawingVersion} dark={dark} strictLineBreaks={settings.strictLineBreaks} autoParseLinks={settings.autoParseLinks} onEditDrawing={editDrawing} onDeleteDrawing={askDeleteDrawing} onOpenHtml={handleOpenHtml} onNavigate={handleNavigateNote} onToggleTask={handleToggleTask} annotations={annotationLayer(true)} /></FullscreenPreview>, document.body)}
        <footer className="statusbar"><span><span className="local-dot" /><time dateTime={note.modified} title="最后更新">{modifiedLabel}</time></span><div><span>{noteStats.chars} 字符</span><span>{noteStats.lines} 行</span><span>UTF-8</span></div></footer></div> : null}{!note && !tempMdPath && !officePath && <div className="empty-state"><div className="empty-symbol"><BookOpen size={36} strokeWidth={1.3} /></div><h1>留一点空间，给新的想法。</h1><p>选择一篇笔记，或开始记录你的第一份灵感。</p><button className="button primary" onClick={() => run(createNote)}><Plus size={16} />新建笔记</button></div>}</> : view === 'calendar' ? <CalendarView notes={notes} onOpen={path => run(() => loadNote(path))} /> : view === 'plans' ? <PlansView plans={plans} onSave={savePlan} onDelete={deletePlan} /> : <TasksView tasks={tasks} customTasks={customTasks} onUpdateTask={updateTask} onNavigate={task => run(async () => { await loadNote(task.notePath); setMode('source'); setTimeout(() => { const editor = document.querySelector('.cm-editor'); editor?.dispatchEvent(new CustomEvent('echo:goto-line', { detail: task.line, bubbles: true })) }, 50) })} onSaveCustom={saveCustomTask} onDeleteCustom={deleteCustomTask} />}
      </main>
      {agentConfig?.enabled && agentOpen && <div className="agent-resizer" role="separator" aria-label="调整 Agent 宽度" aria-orientation="vertical" tabIndex={0} onKeyDown={event => { if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return; const width = Math.max(280, Math.min(560, agentWidth + (event.key === 'ArrowLeft' ? 16 : -16))); setAgentWidth(width); localStorage.setItem('echo:agent-width', String(width)) }} onPointerDown={event => { const start = event.clientX; const width = agentWidth; event.currentTarget.setPointerCapture(event.pointerId); event.currentTarget.onpointermove = move => setAgentWidth(Math.max(280, Math.min(560, width + start - move.clientX))); event.currentTarget.onpointerup = move => { const value = Math.max(280, Math.min(560, width + start - move.clientX)); setAgentWidth(value); localStorage.setItem('echo:agent-width', String(value)); event.currentTarget.onpointermove = null; event.currentTarget.onpointerup = null } }} />}
      {agentConfig?.enabled && <AgentPanel open={agentOpen} width={agentWidth} note={note ? { path: note.path, title: note.title || note.path.replace(/\.md$/i, '') } : null} getNoteContent={() => flushPendingContent()} editor={editorController.current} onPendingChange={setAgentPending} onEnsureSource={() => setMode('source')} onEditsResolved={resolveAgentEdits} onRegisterInterrupt={registerAgentInterrupt} onCollapse={() => { setAgentOpen(false); localStorage.setItem('echo:agent-open', '0') }} />}
      {dropActive && <div className="md-drop-overlay" role="status"><div className="md-drop-card"><FileText size={28} strokeWidth={1.4} /><strong>松开以预览 Markdown</strong><span>内容只保存在浏览器中，关闭标签页后清除</span></div></div>}
    </div>
    <AnimatePresence>{dialog === 'settings' && <SettingsPanel settings={settings} systemDark={systemDark} agent={agentConfig} onPreview={setAppearancePreview} onSave={saveSettings} onSaveAgent={saveAgent} beforeStorageAction={prepareStorageAction} onClose={() => { setAppearancePreview(null); setDialog(null) }} />}
    {dialog === 'repositories' && <RepoSwitcher onClose={() => setDialog(null)} onPrepare={prepareRepositorySwitch} onSwitched={() => leaveRepositoryRef.current()} />}
    {drawingDelete && <Modal title="删除绘图" onClose={() => setDrawingDelete(null)}><p className="field-help">{drawingDelete}</p><div className="dialog-stack"><button type="button" className="button danger" onClick={() => run(() => confirmDeleteDrawing('file'))}><Trash2 size={16} />删除文件</button><button type="button" className="button" onClick={() => run(() => confirmDeleteDrawing('reference'))}><Unlink size={16} />删除引用</button><button type="button" className="button" onClick={() => setDrawingDelete(null)}>取消</button></div></Modal>}
    {manage && <Modal title={manage.type === 'note' ? '笔记操作' : manage.type === 'drawing' ? '绘图操作' : isLibraryDocumentTreeType(manage.type) ? (isHtmlTreeType(manage.type) ? 'HTML 操作' : '文档操作') : '文件夹操作'} onClose={() => setManage(null)}><p className="field-help">{manage.path}</p><div className="dialog-stack">{manage.type === 'folder' && <><button className="button" onClick={() => { const parent = manage.path; setManage(null); run(() => newFolder(parent)) }}><FolderPlus size={16} />新建目录</button><button className="button" onClick={() => { const parent = manage.path; setManage(null); run(() => createNote(parent)) }}><FileText size={16} />新建笔记</button><button className="button" onClick={() => { const parent = manage.path; setManage(null); run(() => createDrawing(parent)) }}><PenTool size={16} />新建绘图</button><button className="button" onClick={() => { const parent = manage.path; setManage(null); run(() => createDrawio(parent)) }}><Workflow size={16} />新建 Draw.io</button></>}{isLibraryDocumentTreeType(manage.type) && <button className="button" onClick={() => { const path = manage.path; setManage(null); run(() => openOffice(path)) }}><FileType size={16} />{isHtmlTreeType(manage.type) ? '预览 HTML' : '预览文档'}</button>}<button className="button" onClick={() => run(() => manageAction('rename'))}><Pencil size={16} />重命名</button><button className="button" onClick={() => run(() => manageAction('move'))}><ArrowRightLeft size={16} />移动位置</button>{manage.type === 'note' && <><button className="button" onClick={() => run(async () => { const path = manage.path; setManage(null); await loadNote(path); openClassification() })}><Tag size={16} />标签与分组</button><button className="button" onClick={() => { setExportNotePath(manage.path); setExportScope('current'); setManage(null); setDialog('export') }}><Download size={16} />导出该笔记</button>{settings.versionRepoEnabled && versionRepoReady && <><button className="button" onClick={() => { const path = manage.path; setManage(null); run(() => commitNoteVersion(path)) }}><History size={16} />提交版本</button><button className="button" onClick={() => { setManage(null); setDialog('note-versions') }}><History size={16} />管理历史版本…</button></>}{manageVisible != null && <button className="button" onClick={() => { const next = !manageVisible; void annotations.setNoteVisible(manage.path, next).then(() => setManageVisible(next)).catch(() => {}) }}>{manageVisible ? <EyeOff size={16} /> : <Eye size={16} />}{manageVisible ? '隐藏标注' : '显示标注'}</button>}</>}<button className="button danger" onClick={() => run(() => manageAction('delete'))}><Trash2 size={16} />移至回收站</button></div></Modal>}
    {dialog === 'note-versions' && <Modal title="管理历史版本" onClose={() => { setCompareFromId(null); setDialog(null) }}><p className="field-help">{compareFromId ? `已选择「${noteVersions.find(item => item.id === compareFromId)?.label || ''}」，再点另一个历史版本进行对比（不能对比当前编辑内容）。` : '可修改版本名称、对比两个历史版本，或删除不再需要的快照。删除后无法恢复该版本内容。'}</p><div className="category-list">{noteVersions.map(item => <div className={`category-row${compareFromId === item.id ? ' is-selected' : ''}`} key={item.id}><div><strong>{item.label}</strong><small>{item.source === 'auto' ? '自动' : '手动'} · {new Date(item.createdAt).toLocaleString('zh-CN')}</small></div><div>{compareFromId && compareFromId !== item.id ? <button className="button" onClick={() => run(() => compareNoteVersions(compareFromId, item.id))}><GitCompare size={14} />与此对比</button> : <><button className="icon-button" aria-label={`对比 ${item.label}`} disabled={noteVersions.length < 2 || compareFromId === item.id} onClick={() => setCompareFromId(item.id)}><GitCompare size={14} /></button><button className="icon-button" aria-label={`重命名 ${item.label}`} onClick={() => run(() => renameNoteVersion(item.id))}><Pencil size={14} /></button><button className="icon-button danger" aria-label={`删除 ${item.label}`} onClick={() => run(() => deleteNoteVersion(item.id))}><Trash2 size={14} /></button></>}</div></div>)}{!noteVersions.length && <div className="tasks-empty"><History size={24} /><p>还没有历史版本</p></div>}</div>{compareFromId && <div className="modal-actions"><button type="button" className="button" onClick={() => setCompareFromId(null)}>取消对比</button></div>}</Modal>}
    {versionDiff && <Modal title="版本对比" wide onClose={() => setVersionDiff(null)}><VersionDiffView lines={versionDiff.lines} leftLabel={versionDiff.leftLabel} rightLabel={versionDiff.rightLabel} /><div className="modal-actions"><button type="button" className="button primary" onClick={() => setVersionDiff(null)}>关闭</button></div></Modal>}
    {dialog === 'classification' && <Modal title={classBatch ? `设置 ${selectedCount} 篇笔记的分类` : '标签与分组'} onClose={() => setDialog(null)}><form onSubmit={e => { e.preventDefault(); run(applyClassification) }}><label className="field-label" htmlFor="note-group">分组</label><div className="inline-field"><Select id="note-group" value={classGroup} onChange={setClassGroup} options={[{ value: '', label: '未分组' }, ...groups.map(value => ({ value, label: value }))]} /><button type="button" className="button" onClick={() => run(async () => { const name = await ask({ title: '新增分组', label: '分组名称', confirm: '创建' }); if (!name?.trim()) return; await api('/groups', json('POST', { name: name.trim() })); await refresh(); setClassGroup(name.trim()) })}><Plus size={15} />新增</button></div><label className="field-label" htmlFor="note-tags">标签</label><input id="note-tags" value={classTags} onChange={e => setClassTags(e.target.value)} placeholder="用逗号分隔，例如：灵感, 工作" /><div className="tag-suggestions">{tags.map(t => <button type="button" className="tag" key={t} onClick={() => setClassTags(v => [...new Set([...v.split(/[,，]/).map(s => s.trim()).filter(Boolean), t])].join(', '))}># {t}</button>)}</div><p className="field-help">{classBatch ? '将替换所选笔记的标签和分组。' : '分组不会移动文件，一篇笔记可设置多个标签。'}</p><div className="modal-actions"><button type="button" className="button" onClick={() => setDialog(null)}>取消</button><button className="button primary" type="submit">保存分类</button></div></form></Modal>}
    {dialog === 'categories' && <Modal title="管理分类" onClose={() => setDialog(null)}><div className="category-tabs"><button className={categoryTab === 'groups' ? 'active' : ''} onClick={() => setCategoryTab('groups')}>分组</button><button className={categoryTab === 'tags' ? 'active' : ''} onClick={() => setCategoryTab('tags')}>标签</button><button className="button" onClick={() => run(() => categoryAction(categoryTab))}><Plus size={14} />新增</button></div><div className="category-list">{(categoryTab === 'groups' ? groups : tags).map(name => <div className="category-row" key={name}><span>{categoryTab === 'groups' ? <FolderOpen size={15} /> : <Tag size={15} />}{name}</span><div><button className="icon-button" aria-label={`重命名 ${name}`} onClick={() => run(() => categoryAction(categoryTab, name))}><Pencil size={14} /></button><button className="icon-button danger" aria-label={`删除 ${name}`} onClick={() => run(() => categoryAction(categoryTab, name, true))}><Trash2 size={14} /></button></div></div>)}{!(categoryTab === 'groups' ? groups : tags).length && <p className="field-help">还没有分类，点击新增开始整理。</p>}</div></Modal>}
    {dialog === 'export' && <Modal title="导出笔记" onClose={() => { if (!busy) setDialog(null) }}><label className="field-label" htmlFor={exportNotePath ? undefined : 'export-scope'}>{exportNotePath ? '导出笔记' : '导出范围'}</label>{exportNotePath ? <p className="field-help">{exportNotePath}</p> : <Select id="export-scope" value={exportScope} onChange={value => setExportScope(value as typeof exportScope)} options={[{ value: 'current', label: '当前笔记', disabled: !note }, { value: 'selected', label: '所选笔记（' + selected.length + ' 篇）', disabled: !selected.length }, { value: 'filtered', label: '当前分组 / 标签 / 搜索结果（' + filtered.length + ' 篇）' }]} />}<label className="field-label">导出格式</label><div className="export-options">{([['md', 'Markdown', '原始 .md 文件，不含图片资源'], ['bundle', 'Markdown 资源包', '保留目录和元数据，包含本地图片'], ['html', 'HTML 网页', '独立网页，内嵌本地图片与高亮样式'], ['pdf', 'PDF 文档', '专用打印排版，浏览器另存为 PDF'], ['docx', 'Word 文档', '可编辑的 .docx，多篇打包为 ZIP']] as const).map(([value, label, help]) => <button key={value} className={`export-format ${exportFormat === value ? 'selected' : ''}`} onClick={() => setExportFormat(value)} disabled={value === 'md' && exportPaths.length !== 1}><FileText size={19} /><span><strong>{label}</strong><small>{help}</small></span>{exportFormat === value && <Check size={16} />}</button>)}</div><p className="field-help">将导出 {exportPaths.length} 篇笔记。导出前自动保存；外链图片需要联网显示。</p><div className="modal-actions"><button className="button" disabled={busy} onClick={() => setDialog(null)}>取消</button><button className="button primary" disabled={busy || !exportPaths.length || (exportFormat === 'md' && exportPaths.length !== 1)} onClick={() => run(doExport)}>{busy ? <LoaderCircle className="spin" size={15} /> : <Download size={15} />}{busy ? '准备导出…' : '开始导出'}</button></div></Modal>}
    {dialog === 'trash' && <Modal title="回收站" onClose={() => setDialog(null)} wide><p className="field-help">移除的笔记和文件夹保留在这里，恢复时不会覆盖同名文件。</p><div className="category-list">{trash.map(item => <div className="category-row" key={item.id}><div><strong>{item.path}</strong><small>{new Date(item.deletedAt).toLocaleString('zh-CN')}</small></div><button className="button" onClick={() => run(async () => { await api('/trash/restore', json('POST', { id: item.id })); setTrash(await api<TrashEntry[]>('/trash')); await refresh(); toast('已恢复。') })}><RotateCcw size={14} />恢复</button></div>)}{!trash.length && <div className="tasks-empty"><Trash2 size={24} /><p>回收站是空的</p></div>}</div></Modal>}
    {dialog === 'about' && <Modal title="关于 Echo" onClose={() => setDialog(null)}><div className="about-dialog"><Logo /><div><h3>Echo</h3><p className="field-help">构建版本 {buildVersion || '…'}</p></div></div><p className="field-help">留一点空间，给新的想法。</p><div className="modal-actions"><button type="button" className="button primary" onClick={() => setDialog(null)}>关闭</button></div></Modal>}
    {shareLink && <Modal title="分享笔记" onClose={() => setShareLink(null)}><p className="field-help">链接由当前笔记仓库和文件路径确定，同一篇笔记始终得到同一条链接。在本机浏览器中打开后，会进入对应仓库并打开这篇笔记。</p><label className="field-label" htmlFor="share-link">分享链接</label><textarea id="share-link" className="share-link" readOnly rows={3} value={shareLink} onFocus={event => event.currentTarget.select()} /><div className="modal-actions"><button type="button" className="button" onClick={() => setShareLink(null)}>关闭</button><button type="button" className="button primary" onClick={() => run(async () => { await copyShareLink(shareLink); toast('分享链接已复制。') })}><Copy size={14} />复制链接</button></div></Modal>}
    {dialog === 'reminders' && <Modal title="提醒中心" onClose={() => setDialog(null)} wide><div className="setting-row"><p className="field-help">网页打开时显示通知，关闭期间的到期计划在重新打开后补提醒。</p><button className="button" onClick={() => run(async () => { if (!('Notification' in window)) { toast('此浏览器不支持系统通知。', true); return } const permission = await Notification.requestPermission(); toast(permission === 'granted' ? '已开启浏览器通知。' : '未开启系统通知，应用内提醒仍然有效。') })}><Bell size={14} />开启浏览器通知</button></div><div className="category-list">{reminders.slice().reverse().map(item => { const plan = plans.find(entry => entry.id === item.planId); const detail = plan ? planScheduleLabel(plan) : item.notePath || '计划提醒'; return <button className="reminder-row" key={item.id} onClick={() => { setView('plans'); setDialog(null) }}><Bell size={16} /><span><strong>{item.text}</strong><small>{detail} · {new Date(item.due).toLocaleString('zh-CN')}</small></span><ChevronRight size={14} /></button> })}{!reminders.length && <div className="tasks-empty"><Bell size={25} /><p>还没有到期提醒</p></div>}</div></Modal>}
    {conflict && <Modal title="笔记存在版本冲突" onClose={() => setConflict(null)} wide><p className="field-help">磁盘上的笔记已变化。你的草稿仍保存在浏览器中，请选择如何处理。</p><div className="conflict-grid"><div className="conflict-column"><strong>当前草稿</strong><pre>{content}</pre></div><div className="conflict-column"><strong>磁盘版本</strong><pre>{conflict.content}</pre></div></div><div className="modal-actions wrap"><button className="button" onClick={() => run(async () => { const disk = conflict; const path = `${disk.path.replace(/\.md$/i, '')}-草稿-${Date.now()}.md`; await api('/notes', json('POST', { path, content: contentRef.current })); localStorage.removeItem(draftKey(disk.path)); setConflict(null); conflictRef.current = null; acceptNote(disk); await refresh(); toast('草稿已另存为新笔记，当前显示磁盘版本。') })}><Copy size={14} />另存草稿副本</button><button className="button" onClick={() => { localStorage.removeItem(draftKey(conflict.path)); acceptNote(conflict); setConflict(null); conflictRef.current = null }}>使用磁盘版本</button><button className="button danger" onClick={() => run(async () => { await saveActive(true); setConflict(null); conflictRef.current = null; toast('已用草稿覆盖磁盘版本。') })}>覆盖磁盘版本</button></div></Modal>}
    {drawing && (/\.drawio$/i.test(drawing.path)
      ? <DrawioModal key={drawing.path} path={drawing.path} dark={dark} onClose={() => { setDrawing(null); setDrawingVersion(version => version + 1) }} onConflict={() => toast('绘图已被其他窗口或外部程序修改，未覆盖磁盘内容。', true)} onError={message => toast(message, true)} onRegisterFlush={registerDrawingFlush} />
      : <DrawingModal key={drawing.path} path={drawing.path} editing={drawing.editing} dark={dark} onClose={() => { setDrawing(null); setDrawingVersion(version => version + 1) }} onConflict={() => toast('绘图已被其他窗口或外部程序修改，未覆盖磁盘内容。', true)} onError={message => toast(message, true)} onRegisterFlush={registerDrawingFlush} />)}
    {prompt && <Modal title={prompt.title} onClose={() => closePrompt(null)}><form onSubmit={e => { e.preventDefault(); closePrompt(prompt.label ? promptValue : 'confirmed') }}>{prompt.description && <p className="field-help preserve-lines">{prompt.description}</p>}{prompt.label && <><label className="field-label" htmlFor="prompt-input">{prompt.label}</label><input id="prompt-input" autoFocus value={promptValue} onChange={e => setPromptValue(e.target.value)} required /></>}<div className="modal-actions"><button className="button" type="button" onClick={() => closePrompt(null)}>取消</button><button className={`button ${prompt.danger ? 'danger' : 'primary'}`} type="submit">{prompt.confirm || '确定'}</button></div></form></Modal>}
    {notePicker && <NotePicker tree={tree} notes={notes} exclude={note?.path || ''} onSelect={path => { const current = noteRef.current?.path; const target = notes.find(item => item.path === path); notePicker.resolve(current && target ? noteReferenceMarkdown(current, { path: target.path, title: target.title }) : null); setNotePicker(null) }} onClose={() => { notePicker.resolve(null); setNotePicker(null) }} />}
    {drawioPicker && <NotePicker kind="drawio" tree={tree} notes={notes} exclude="" onSelect={path => { const current = noteRef.current?.path; drawioPicker.resolve(current ? drawioReferenceMarkdown(current, path) : null); setDrawioPicker(null) }} onClose={() => { drawioPicker.resolve(null); setDrawioPicker(null) }} />}
    {htmlPicker && <NotePicker kind="html" tree={tree} notes={notes} exclude="" onSelect={path => { const current = noteRef.current?.path; htmlPicker.resolve(current ? htmlReferenceMarkdown(current, path) : null); setHtmlPicker(null) }} onClose={() => { htmlPicker.resolve(null); setHtmlPicker(null) }} />}
    </AnimatePresence>
    <div className="toast-stack" aria-live="polite"><AnimatePresence>{toasts.map(t => <motion.div key={t.id} className={`toast ${t.error ? 'toast-error' : 'toast-success'}`} initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 8 }}>{t.error ? <AlertTriangle size={17} /> : <Check size={17} />}<span>{t.text}</span><button className="icon-button" aria-label="关闭通知" onClick={() => setToasts(v => v.filter(item => item.id !== t.id))}><X size={14} /></button></motion.div>)}</AnimatePresence></div>
  </MotionConfig>
}

function FullscreenPreview({ title, hasAnnotations = false, onClose, children }: { title: string; hasAnnotations?: boolean; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    const node = ref.current
    const onChange = () => { if (!document.fullscreenElement) close.current() }
    document.addEventListener('fullscreenchange', onChange)
    void node?.requestFullscreen?.().catch(() => {})
    return () => {
      document.removeEventListener('fullscreenchange', onChange)
      if (document.fullscreenElement === node) void document.exitFullscreen().catch(() => {})
    }
  }, [])
  return createPortal(<div ref={ref} className="fullscreen-preview" role="region" aria-label="全屏预览">
    <div className="fullscreen-preview-bar"><h2>{title}</h2><button type="button" className="outline-toggle" onClick={() => { if (document.fullscreenElement) void document.exitFullscreen().catch(() => close.current()); else close.current() }}><X size={15} />退出全屏</button></div>
    <div className={`preview-area${hasAnnotations ? ' has-annotations' : ''}`}>{children}</div>
  </div>, document.body)
}
