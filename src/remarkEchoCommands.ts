import { visit } from 'unist-util-visit'
import type { Code, Paragraph, Root, RootContent, Text } from 'mdast'

export const ECHO_COMMAND_TEMPLATE = '\n:::command[命令框]\necho "Hello Echo"\n:::\n'

type DirectiveNode = {
  type: 'containerDirective'
  name: string
  attributes?: Record<string, string | null | undefined> | null
  children: RootContent[]
  position?: { start: { line: number }; end: { line: number } }
  data?: { hName?: string; hProperties?: Record<string, unknown> }
}

type SourceFile = { value?: unknown; toString?: () => string }

function sourceText(file: SourceFile | undefined) {
  if (!file) return ''
  if (typeof file.value === 'string') return file.value
  if (file.value instanceof Uint8Array) return new TextDecoder().decode(file.value)
  if (typeof file.toString === 'function') {
    const text = file.toString()
    if (text && !text.startsWith('[object ')) return text
  }
  return ''
}

function plainText(node: { type?: string; value?: string; children?: unknown[] } | null | undefined): string {
  if (!node) return ''
  if (typeof node.value === 'string') return node.value
  if (!Array.isArray(node.children)) return ''
  return node.children.map(child => plainText(child as { type?: string; value?: string; children?: unknown[] })).join('')
}

function commandTitle(node: DirectiveNode) {
  const fromAttrs = (node.attributes?.title || '').trim()
  const first = node.children[0] as (RootContent & { data?: { directiveLabel?: boolean } }) | undefined
  if (first?.data?.directiveLabel) {
    node.children = node.children.slice(1)
    return plainText(first).trim() || fromAttrs
  }
  return fromAttrs
}

function linesBetween(source: string, position: DirectiveNode['position']) {
  if (!source || !position) return null
  const lines = source.split(/\r?\n/)
  const start = position.start.line
  const end = position.end.line
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null
  if (end <= start + 1) return []
  return lines.slice(start, end - 1)
}

function fallbackLines(children: RootContent[]) {
  const lines: string[] = []
  for (const child of children) {
    if (child.type === 'code') {
      lines.push(...child.value.split(/\r?\n/))
      continue
    }
    const text = plainText(child)
    if (text) lines.push(...text.split(/\r?\n/))
  }
  return lines
}

function commandLines(node: DirectiveNode, file: SourceFile | undefined) {
  return linesBetween(sourceText(file), node.position) ?? fallbackLines(node.children)
}

function paragraph(value: string): Paragraph {
  return { type: 'paragraph', children: [{ type: 'text', value } as Text] }
}

function codeBlock(value: string): Code {
  return { type: 'code', lang: 'text', value }
}

/** Turns `:::command` into a preview command box, or a title plus code block for DOCX. */
export function remarkEchoCommands(options?: { flatten?: boolean }) {
  const flatten = options?.flatten ?? false
  return (tree: Root, file?: SourceFile) => {
    visit(tree, (node, index, parent) => {
      if (!parent || typeof index !== 'number') return
      if (node.type !== 'containerDirective') return
      const directive = node as unknown as DirectiveNode
      if (directive.name !== 'command') return
      const title = commandTitle(directive)
      const lines = commandLines(directive, file)
      if (flatten) {
        const replacement: RootContent[] = []
        if (title) replacement.push(paragraph(title))
        replacement.push(codeBlock(lines.join('\n')))
        parent.children.splice(index, 1, ...replacement)
        return index + replacement.length
      }
      directive.data = {
        hName: 'div',
        hProperties: {
          className: ['echo-command'],
          'data-echo-command': 'true',
          'data-commands': JSON.stringify(lines),
          ...(title ? { 'data-title': title } : {}),
        },
      }
      directive.children = []
    })
  }
}
