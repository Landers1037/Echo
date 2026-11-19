import { describe, expect, it } from 'vitest'
import remarkDirective from 'remark-directive'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import type { Code, Paragraph, Root, RootContent } from 'mdast'
import { remarkEchoCommands } from './remarkEchoCommands'

function process(content: string, flatten = false) {
  const processor = unified().use(remarkParse).use(remarkDirective).use(remarkEchoCommands, { flatten })
  return processor.runSync(processor.parse(content), content) as Root
}

describe('remarkEchoCommands', () => {
  it('keeps raw command lines that look like markdown', () => {
    const tree = process(':::command[构建]\necho "ok"\n# 不是标题\n- not a list\nrm -rf ./tmp\n:::\n')
    const command = tree.children[0] as RootContent & { data?: { hProperties?: Record<string, unknown> } }
    expect(command.data?.hProperties).toMatchObject({
      'data-echo-command': 'true',
      'data-title': '构建',
    })
    expect(JSON.parse(String(command.data?.hProperties?.['data-commands']))).toEqual([
      'echo "ok"',
      '# 不是标题',
      '- not a list',
      'rm -rf ./tmp',
    ])
  })

  it('leaves other directives untouched', () => {
    const tree = process(':::note\n提示\n:::\n')
    const node = tree.children[0] as { type: string; name?: string; data?: unknown }
    expect(node.type).toBe('containerDirective')
    expect(node.name).toBe('note')
    expect(node.data).toBeUndefined()
  })

  it('flattens a command box into a title and code block for export', () => {
    const tree = process(':::command[发布]\necho ship\n:::\n', true)
    expect(tree.children[0]).toMatchObject({ type: 'paragraph', children: [{ type: 'text', value: '发布' }] } satisfies Partial<Paragraph>)
    expect(tree.children[1]).toMatchObject({ type: 'code', lang: 'text', value: 'echo ship' } satisfies Partial<Code>)
  })
})
