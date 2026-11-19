import { useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { LoaderCircle, Play, Square, Trash2 } from 'lucide-react'
import { api } from '../api'
import './CommandBlock.css'

export type CommandRunResult = {
  allowed: boolean
  blockedReason: string
  stdout: string
  stderr: string
  exitCode: number
  durationMs: number
  truncated?: boolean
}

type LineStatus = 'idle' | 'running' | 'ok' | 'error' | 'blocked' | 'stopped'
type RunOutcome = 'ok' | 'error' | 'blocked' | 'stopped'

type OutputEntry = {
  id: number
  command: string
  allowed: boolean
  blockedReason: string
  stdout: string
  stderr: string
  exitCode: number | null
  durationMs: number
  truncated: boolean
  error: string
}

const statusLabel: Record<LineStatus, string> = {
  idle: '',
  running: '运行中',
  ok: '完成',
  error: '失败',
  blocked: '已拦截',
  stopped: '已停止',
}

function classList(value: unknown) {
  if (Array.isArray(value)) return value.map(String).join(' ')
  return typeof value === 'string' ? value : ''
}

function attr(props: Record<string, unknown>, name: string) {
  const raw = props[name] ?? props[name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())]
  return raw == null ? '' : String(raw)
}

function isAbort(error: unknown) {
  return error instanceof Error && error.name === 'AbortError'
}

export function commandLines(commands: string[]) {
  return commands.map(line => line.replace(/\s+$/, '')).filter(line => line.trim() !== '')
}

export function commandBlockFromDivProps(props: Record<string, unknown>, exporting: boolean): ReactElement | null {
  const marker = attr(props, 'data-echo-command')
  if (marker !== 'true' && !/\becho-command\b/.test(classList(props.className))) return null
  let commands: string[] = []
  const raw = attr(props, 'data-commands')
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown
      if (Array.isArray(parsed)) commands = parsed.filter((item): item is string => typeof item === 'string')
    } catch { /* The directive carried no readable command list. */ }
  }
  return <CommandBlock title={attr(props, 'data-title')} commands={commands} exporting={exporting} />
}

export function CommandBlock({ title, commands, exporting = false }: { title?: string; commands: string[]; exporting?: boolean }) {
  const lines = commandLines(commands)
  const [lineState, setLineState] = useState<Record<number, LineStatus>>({})
  const [outputs, setOutputs] = useState<OutputEntry[]>([])
  const [busy, setBusy] = useState(false)
  const abortRef = useRef<AbortController | null>(null)
  const busyRef = useRef(false)
  const outputId = useRef(0)
  useEffect(() => () => abortRef.current?.abort(), [])

  function pushOutput(entry: Omit<OutputEntry, 'id'>) {
    const id = ++outputId.current
    setOutputs(current => [...current, { ...entry, id }])
  }

  async function runLine(index: number, signal: AbortSignal): Promise<RunOutcome> {
    const command = lines[index] ?? ''
    setLineState(current => ({ ...current, [index]: 'running' }))
    try {
      const result = await api<CommandRunResult>('/commands/run', { method: 'POST', body: JSON.stringify({ command }), signal })
      if (signal.aborted) {
        setLineState(current => ({ ...current, [index]: 'stopped' }))
        return 'stopped'
      }
      pushOutput({
        command,
        allowed: result.allowed,
        blockedReason: result.blockedReason || '',
        stdout: result.stdout || '',
        stderr: result.stderr || '',
        exitCode: result.exitCode,
        durationMs: result.durationMs || 0,
        truncated: Boolean(result.truncated),
        error: '',
      })
      if (!result.allowed) {
        setLineState(current => ({ ...current, [index]: 'blocked' }))
        return 'blocked'
      }
      const ok = result.exitCode === 0
      setLineState(current => ({ ...current, [index]: ok ? 'ok' : 'error' }))
      return ok ? 'ok' : 'error'
    } catch (error) {
      if (signal.aborted || isAbort(error)) {
        setLineState(current => ({ ...current, [index]: 'stopped' }))
        return 'stopped'
      }
      pushOutput({
        command,
        allowed: false,
        blockedReason: '',
        stdout: '',
        stderr: '',
        exitCode: null,
        durationMs: 0,
        truncated: false,
        error: error instanceof Error ? error.message : '命令执行失败',
      })
      setLineState(current => ({ ...current, [index]: 'error' }))
      return 'error'
    }
  }

  async function runLines(indexes: number[]) {
    if (busyRef.current || !indexes.length) return
    const controller = new AbortController()
    abortRef.current = controller
    busyRef.current = true
    setBusy(true)
    setOutputs([])
    setLineState({})
    try {
      for (const index of indexes) {
        if (controller.signal.aborted) break
        const outcome = await runLine(index, controller.signal)
        if (outcome !== 'ok') break
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null
      busyRef.current = false
      setBusy(false)
    }
  }

  function stop() {
    abortRef.current?.abort()
  }

  function clearOutput() {
    if (busy) return
    setOutputs([])
    setLineState({})
  }

  if (exporting) {
    return <div className="echo-command echo-command--static">
      <div className="echo-command-screen">
        {lines.map((line, index) => <div className="echo-command-line" key={`${index}-${line}`}>
          <span className="echo-command-prompt" aria-hidden="true">$</span>
          <code className="echo-command-text">{line}</code>
        </div>)}
      </div>
    </div>
  }

  return <div className={`echo-command${busy ? ' is-busy' : ''}`} role="region" aria-label={title || '命令框'}>
    <div className="echo-command-chrome">
      <span className="echo-command-lights" aria-hidden="true"><i /><i /><i /></span>
      <div className="echo-command-actions">
        <button type="button" className="echo-command-chrome-button" onClick={clearOutput} disabled={busy || outputs.length === 0}><Trash2 size={12} />清空输出</button>
        {busy
          ? <button type="button" className="echo-command-chrome-button" onClick={stop}><Square size={12} />停止</button>
          : <button type="button" className="echo-command-chrome-button is-primary" onClick={() => void runLines(lines.map((_, index) => index))} disabled={!lines.length}><Play size={12} />全部运行</button>}
      </div>
    </div>
    <div className="echo-command-screen">
      <div className="echo-command-lines">
        {lines.length === 0 && <p className="echo-command-empty"><span className="echo-command-prompt">$</span>没有可运行的命令</p>}
        {lines.map((line, index) => {
          const status = lineState[index] || 'idle'
          return <div className={`echo-command-line${status === 'idle' ? '' : ` is-${status}`}`} key={`${index}-${line}`}>
            <span className="echo-command-prompt" aria-hidden="true">$</span>
            <code className="echo-command-text">{line}</code>
            {status !== 'idle' && <span className={`echo-command-line-state is-${status}`}>{status === 'running' ? <LoaderCircle size={12} className="spin" /> : null}{statusLabel[status]}</span>}
            <button type="button" className="echo-command-run" aria-label={`运行第 ${index + 1} 行`} disabled={busy} onClick={() => void runLines([index])}><Play size={12} /></button>
          </div>
        })}
      </div>
      {outputs.length > 0 && <div className="echo-command-log" aria-live="polite">
        {outputs.map(entry => <article className={entry.allowed ? 'echo-command-entry' : 'echo-command-entry is-blocked'} key={entry.id}>
          <header>
            <span className="echo-command-prompt" aria-hidden="true">$</span>
            <code>{entry.command}</code>
            {entry.error
              ? <span>{entry.error}</span>
              : entry.allowed
                ? <span>退出码 {entry.exitCode} · {entry.durationMs} ms{entry.truncated ? ' · 输出已截断' : ''}</span>
                : <span>{entry.blockedReason || '命令未执行'}</span>}
          </header>
          {entry.stdout ? <pre>{entry.stdout}</pre> : null}
          {entry.stderr ? <pre className="stderr">{entry.stderr}</pre> : null}
        </article>)}
      </div>}
    </div>
  </div>
}
