export type ShareTarget = { repo: string; note: string }

function normalizeRepository(raw: string) {
  const repo = raw.trim()
  if (!repo || /[\u0000\r\n]/.test(repo)) return ''
  return repo
}

function normalizeNotePath(raw: string) {
  const name = raw.trim().replaceAll('\\', '/')
  if (!name || name.startsWith('/') || name.includes(':') || name.includes('\0')) return ''
  const parts = name.split('/')
  if (parts.some(part => part === '' || part === '.' || part === '..' || part.toLowerCase() === '.echo' || part !== part.replace(/[ .]+$/u, ''))) return ''
  if (!/\.md$/i.test(name)) return ''
  return name
}

export function shareURL(page: string, repo: string, note: string) {
  const repository = normalizeRepository(repo)
  const file = normalizeNotePath(note)
  if (!repository || !file) throw new Error('无法生成分享链接')
  const current = new URL(page)
  const url = new URL(current.pathname || '/', current.origin)
  url.searchParams.set('repo', repository)
  url.searchParams.set('note', file)
  return url.toString()
}

export function readShareTarget(href: string): ShareTarget | null {
  let url: URL
  try { url = new URL(href) } catch { return null }
  const repo = normalizeRepository(url.searchParams.get('repo') || '')
  const note = normalizeNotePath(url.searchParams.get('note') || '')
  if (!repo || !note) return null
  return { repo, note }
}

export function clearShareLocation() {
  const url = new URL(window.location.href)
  if (!url.searchParams.has('repo') && !url.searchParams.has('note')) return
  url.searchParams.delete('repo')
  url.searchParams.delete('note')
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`)
}

export async function copyShareLink(url: string) {
  if (!navigator.clipboard?.writeText) throw new Error('无法写入剪贴板')
  await navigator.clipboard.writeText(url)
}
