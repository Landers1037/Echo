import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CommandBlock } from './CommandBlock'
import { api } from '../api'
import type { CommandRunResult } from './CommandBlock'

vi.mock('../api', () => ({ api: vi.fn() }))

const apiMock = vi.mocked(api)

function result(command: string, patch: Partial<CommandRunResult> = {}): CommandRunResult {
  return { allowed: true, blockedReason: '', stdout: command, stderr: '', exitCode: 0, durationMs: 3, ...patch }
}

afterEach(() => { cleanup(); apiMock.mockReset() })

describe('CommandBlock', () => {
  it('runs one line and clears the output', async () => {
    apiMock.mockImplementation(async (_path, options) => {
      const body = JSON.parse(String(options?.body)) as { command: string }
      return result(body.command, { stdout: 'hello-echo' })
    })
    render(<CommandBlock title="构建" commands={['echo hello-echo', '   ', 'git status']} />)
    expect(screen.getByRole('region', { name: '构建' })).toBeInTheDocument()
    expect(screen.queryByText('构建')).not.toBeInTheDocument()
    expect(screen.getByText('echo hello-echo')).toBeInTheDocument()
    expect(screen.getByText('git status')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '运行第 1 行' }))
    expect(await screen.findByText('hello-echo')).toBeInTheDocument()
    expect(apiMock).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(apiMock.mock.calls[0]?.[1]?.body))).toEqual({ command: 'echo hello-echo' })
    expect(screen.getByText('完成')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '清空输出' }))
    expect(screen.queryByText('hello-echo')).not.toBeInTheDocument()
    expect(screen.queryByText('命令框')).not.toBeInTheDocument()
    expect(screen.queryByText('完成')).not.toBeInTheDocument()
  })

  it('replaces the previous result on the next run', async () => {
    apiMock.mockImplementation(async (_path, options) => {
      const body = JSON.parse(String(options?.body)) as { command: string }
      return result(body.command, { stdout: body.command === 'echo first' ? 'first-out' : 'second-out' })
    })
    render(<CommandBlock commands={['echo first', 'echo second']} />)
    fireEvent.click(screen.getByRole('button', { name: '运行第 1 行' }))
    expect(await screen.findByText('first-out')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '运行第 2 行' }))
    expect(await screen.findByText('second-out')).toBeInTheDocument()
    expect(screen.queryByText('first-out')).not.toBeInTheDocument()
    expect(screen.getAllByText('完成')).toHaveLength(1)
  })

  it('stops the sequence when a later command fails or is blocked', async () => {
    apiMock.mockImplementation(async (_path, options) => {
      const body = JSON.parse(String(options?.body)) as { command: string }
      if (body.command === 'bad') return result(body.command, { stdout: '', stderr: 'nope', exitCode: 1 })
      if (body.command === 'rm notes') return result(body.command, { allowed: false, blockedReason: '命令被黑名单拦截：rm', stdout: '', exitCode: -1, durationMs: 0 })
      return result(body.command)
    })
    const { rerender } = render(<CommandBlock commands={['echo a', 'bad', 'echo c']} />)
    fireEvent.click(screen.getByRole('button', { name: '全部运行' }))
    await waitFor(() => expect(apiMock).toHaveBeenCalledTimes(2))
    expect(screen.getByText('失败')).toBeInTheDocument()
    expect(screen.getByText(/退出码 1/)).toBeInTheDocument()
    expect(JSON.parse(String(apiMock.mock.calls[1]?.[1]?.body))).toEqual({ command: 'bad' })

    apiMock.mockClear()
    rerender(<CommandBlock commands={['echo a', 'rm notes', 'echo c']} />)
    fireEvent.click(screen.getByRole('button', { name: '全部运行' }))
    await waitFor(() => expect(screen.getByText('命令被黑名单拦截：rm')).toBeInTheDocument())
    expect(apiMock).toHaveBeenCalledTimes(2)
    expect(screen.getByText('已拦截')).toBeInTheDocument()
  })

  it('hides run controls while exporting', () => {
    render(<CommandBlock title="构建" commands={['echo ok']} exporting />)
    expect(screen.queryByRole('button', { name: '全部运行' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '清空输出' })).not.toBeInTheDocument()
    expect(screen.getByText('echo ok')).toBeInTheDocument()
  })
})
