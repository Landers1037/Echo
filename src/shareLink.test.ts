import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearShareLocation, copyShareLink, readShareTarget, shareURL } from './shareLink'

afterEach(() => { window.history.replaceState(null, '', '/') })

describe('share links', () => {
  it('builds a stable link from the repository and note path', () => {
    const first = shareURL('http://127.0.0.1:8080/app/?old=1#section', 'D:\\Notes', '目录\\测序.md')
    const second = shareURL('http://127.0.0.1:8080/app/', 'D:\\Notes', '目录/测序.md')
    expect(first).toBe(second)
    const url = new URL(first)
    expect(url.origin).toBe('http://127.0.0.1:8080')
    expect(url.pathname).toBe('/app/')
    expect(url.hash).toBe('')
    expect(url.searchParams.get('old')).toBeNull()
    expect(readShareTarget(first)).toEqual({ repo: 'D:\\Notes', note: '目录/测序.md' })
  })

  it('reads only a repository plus a markdown file inside that repository', () => {
    expect(readShareTarget('http://localhost/?repo=D%3A%5CNotes&note=%E7%AC%94%E8%AE%B0.MD')).toEqual({ repo: 'D:\\Notes', note: '笔记.MD' })
    expect(readShareTarget('http://localhost/?repo=D%3A%5CNotes&note=a%2Fb%2Fc.md')).toEqual({ repo: 'D:\\Notes', note: 'a/b/c.md' })
    expect(readShareTarget('http://localhost/?note=a.md')).toBeNull()
    expect(readShareTarget('http://localhost/?repo=D%3A%5CNotes')).toBeNull()
    expect(readShareTarget('http://localhost/?repo=%0A&note=a.md')).toBeNull()
    expect(readShareTarget('http://localhost/?repo=D%3A%5CNotes&note=..%2Fsecret.md')).toBeNull()
    expect(readShareTarget('http://localhost/?repo=D%3A%5CNotes&note=..%5Csecret.md')).toBeNull()
    expect(readShareTarget('http://localhost/?repo=D%3A%5CNotes&note=%2Fabs.md')).toBeNull()
    expect(readShareTarget('http://localhost/?repo=D%3A%5CNotes&note=C%3A%2Fx.md')).toBeNull()
    expect(readShareTarget('http://localhost/?repo=D%3A%5CNotes&note=.echo%2Fx.md')).toBeNull()
    expect(readShareTarget('http://localhost/?repo=D%3A%5CNotes&note=foo.txt')).toBeNull()
    expect(readShareTarget('http://localhost/?repo=D%3A%5CNotes&note=foo.md.')).toBeNull()
    expect(readShareTarget('not a url')).toBeNull()
  })

  it('removes the share parameters and keeps the rest of the address', () => {
    window.history.pushState(null, '', '/?repo=D%3A%5CNotes&note=a.md&extra=1#keep')
    clearShareLocation()
    expect(`${window.location.pathname}${window.location.search}${window.location.hash}`).toBe('/?extra=1#keep')
    clearShareLocation()
    expect(`${window.location.pathname}${window.location.search}${window.location.hash}`).toBe('/?extra=1#keep')
  })

  it('copies the link when the clipboard is available', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    await copyShareLink('http://127.0.0.1:8080/?repo=notes&note=a.md')
    expect(writeText).toHaveBeenCalledWith('http://127.0.0.1:8080/?repo=notes&note=a.md')
    Reflect.deleteProperty(navigator, 'clipboard')
    await expect(copyShareLink('http://127.0.0.1:8080/')).rejects.toThrow('无法写入剪贴板')
  })
})
