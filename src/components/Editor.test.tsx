import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { insertNewline } from '@codemirror/commands'
import { EditorView } from '@codemirror/view'
import { Editor } from './Editor'
import type { EditorController } from './Editor'

const emptyRect = { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, bottom: 0, right: 0, toJSON() { return {} } }
const emptyRects = { length: 0, item: () => null, [Symbol.iterator]: function* iterate() {} } as unknown as DOMRectList
Range.prototype.getClientRects = () => emptyRects
Range.prototype.getBoundingClientRect = () => emptyRect

afterEach(cleanup)

const props = {
  value: '正文',
  onChange: () => {},
  fontSize: 14,
  lineNumbers: false,
  dark: false,
  shortcuts: {},
  onUpload: async () => 'image.png',
  onSave: () => {},
}

describe('editor formatting shortcuts', () => {
  it('labels toolbar actions with the active shortcut', () => {
    const { rerender } = render(<Editor {...props} />)
    expect(screen.getByRole('button', { name: /加粗/ })).toHaveAccessibleName(/加粗 \((Ctrl|Cmd) \+ B\)/)
    expect(screen.getByRole('button', { name: /下划线/ })).toHaveAccessibleName(/下划线 \((Ctrl|Cmd) \+ U\)/)
    expect(screen.getByRole('button', { name: /行内代码/ })).toBeInTheDocument()
    rerender(<Editor {...props} shortcuts={{ bold: '', underline: 'Mod-Shift-u' }} />)
    expect(screen.getByRole('button', { name: '加粗' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /下划线/ })).toHaveAccessibleName(/下划线 \((Ctrl|Cmd) \+ Shift \+ U\)/)
  })

  it('keeps formatted text when Enter follows a shortcut', () => {
    render(<Editor {...props} value="你好" />)
    const editor = EditorView.findFromDOM(document.querySelector('.cm-editor')!)
    if (!editor) throw new Error('编辑器尚未挂载')
    editor.dispatch({ selection: { anchor: 0, head: editor.state.doc.length } })
    fireEvent.click(screen.getByRole('button', { name: /加粗/ }))
    insertNewline(editor)
    expect(editor.state.doc.toString()).toBe('**你好**\n')

    editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: '你好' }, selection: { anchor: 0, head: 2 } })
    fireEvent.click(screen.getByRole('button', { name: '标题' }))
    insertNewline(editor)
    expect(editor.state.doc.toString()).toBe('## 你好\n')
  })

  it('replaces the document through the editor controller', async () => {
    const ready = { current: null as EditorController | null }
    const onChange = vi.fn()
    render(<Editor {...props} value={'| a | b |\n| --- | --- |\n| 1 | 2 |'} onChange={onChange} onReady={value => { ready.current = value }} />)
    await waitFor(() => expect(ready.current).toBeTruthy())
    ready.current?.replaceDoc('| a | b | c |\n| --- | --- | --- |\n| 1 | 2 |  |')
    await waitFor(() => expect(onChange.mock.calls.at(-1)?.[0]).toBe('| a | b | c |\n| --- | --- | --- |\n| 1 | 2 |  |'))
  })

  it('streams an AI edit into the document and restores it when rejected', async () => {
    const ready = { current: null as EditorController | null }
    const onChange = vi.fn()
    render(<Editor {...props} value={'# 标题\n\n你好世界'} onChange={onChange} onReady={value => { ready.current = value }} />)
    await waitFor(() => expect(ready.current).toBeTruthy())
    ready.current?.beginAiSession()
    ready.current?.applyAiStream('edit-1', 'edit_note', '{"edits":[{"search":"你好世界","replace":"你好，Echo"}]}')
    await waitFor(() => expect(onChange.mock.calls.some(call => String(call[0]).includes('你好，Echo'))).toBe(true))
    ready.current?.resolveAiSession('reject')
    await waitFor(() => expect(onChange.mock.calls.at(-1)?.[0]).toBe('# 标题\n\n你好世界'))
  })

  it('inserts a note reference returned by the picker', async () => {
    const onChange = vi.fn()
    const onNoteReference = vi.fn(async () => '[介绍](../文档/介绍.md "echo-ref")')
    render(<Editor {...props} value="正文" onChange={onChange} onNoteReference={onNoteReference} />)
    fireEvent.click(screen.getByRole('button', { name: '引用笔记' }))
    await waitFor(() => expect(onChange).toHaveBeenCalled())
    expect(onNoteReference).toHaveBeenCalledOnce()
    expect(String(onChange.mock.calls.at(-1)?.[0])).toContain('[介绍](../文档/介绍.md "echo-ref")')
  })

  it('inserts a drawing reference from the toolbar', async () => {
    const onChange = vi.fn()
    const onDrawingInsert = vi.fn(async () => '../.assets/diagram.excalidraw')
    render(<Editor {...props} onChange={onChange} onDrawingInsert={onDrawingInsert} />)
    fireEvent.click(screen.getByRole('button', { name: '插入绘图' }))
    await waitFor(() => expect(onChange).toHaveBeenCalled())
    expect(onDrawingInsert).toHaveBeenCalledOnce()
    expect(String(onChange.mock.calls.at(-1)?.[0])).toContain('![绘图](../.assets/diagram.excalidraw)')
  })

  it('places the draw.io reference beside the note reference and inserts its markdown', async () => {
    const onChange = vi.fn()
    const onDrawioReference = vi.fn(async () => '![架构](../图表/架构.drawio)')
    render(<Editor {...props} value="正文" onChange={onChange} onDrawioReference={onDrawioReference} />)
    const buttons = screen.getAllByRole('button')
    const noteIndex = buttons.findIndex(button => button.getAttribute('aria-label') === '引用笔记')
    const drawIndex = buttons.findIndex(button => button.getAttribute('aria-label') === '引用 Draw.io')
    const htmlIndex = buttons.findIndex(button => button.getAttribute('aria-label') === '引用 HTML')
    expect(drawIndex).toBe(noteIndex + 1)
    expect(htmlIndex).toBe(drawIndex + 1)
    fireEvent.click(screen.getByRole('button', { name: '引用 Draw.io' }))
    await waitFor(() => expect(onChange).toHaveBeenCalled())
    expect(onDrawioReference).toHaveBeenCalledOnce()
    expect(String(onChange.mock.calls.at(-1)?.[0])).toContain('![架构](../图表/架构.drawio)')
  })

  it('inserts a command block from the toolbar', () => {
    const onChange = vi.fn()
    render(<Editor {...props} value="正文" onChange={onChange} />)
    fireEvent.click(screen.getByRole('button', { name: '插入命令框' }))
    const next = String(onChange.mock.calls.at(-1)?.[0])
    expect(next).toContain(':::command[命令框]')
    expect(next).toContain('echo "Hello Echo"')
    expect(next).toContain(':::')
  })

  it('inserts an HTML reference returned by the picker', async () => {
    const onChange = vi.fn()
    const onHtmlReference = vi.fn(async () => '![演示](../demos/小球.html)')
    render(<Editor {...props} value="正文" onChange={onChange} onHtmlReference={onHtmlReference} />)
    fireEvent.click(screen.getByRole('button', { name: '引用 HTML' }))
    await waitFor(() => expect(onChange).toHaveBeenCalled())
    expect(onHtmlReference).toHaveBeenCalledOnce()
    expect(String(onChange.mock.calls.at(-1)?.[0])).toContain('![演示](../demos/小球.html)')
  })
})

describe('editor context menu', () => {
  it('intercepts the native context menu and closes on Escape', () => {
    render(<Editor {...props} />)
    const content = document.querySelector('.cm-content')
    if (!content) throw new Error('编辑器尚未挂载')
    fireEvent.contextMenu(content, { clientX: 40, clientY: 60 })
    expect(screen.getByRole('menu', { name: '编辑器快捷菜单' })).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('menu', { name: '编辑器快捷菜单' })).not.toBeInTheDocument()
  })

  it('wraps the current selection in bold from the context menu', () => {
    const onChange = vi.fn()
    render(<Editor {...props} value="你好" onChange={onChange} />)
    const editor = EditorView.findFromDOM(document.querySelector('.cm-editor')!)
    if (!editor) throw new Error('编辑器尚未挂载')
    editor.dispatch({ selection: { anchor: 0, head: editor.state.doc.length } })
    fireEvent.contextMenu(editor.contentDOM, { clientX: 24, clientY: 24 })
    fireEvent.click(screen.getByRole('menuitem', { name: /加粗/ }))
    expect(editor.state.doc.toString()).toBe('**你好**')
    expect(screen.queryByRole('menu', { name: '编辑器快捷菜单' })).not.toBeInTheDocument()
  })

  it('inserts a markdown table template from the insert submenu', () => {
    const onChange = vi.fn()
    render(<Editor {...props} value="" onChange={onChange} />)
    const editor = EditorView.findFromDOM(document.querySelector('.cm-editor')!)
    if (!editor) throw new Error('编辑器尚未挂载')
    fireEvent.contextMenu(editor.contentDOM, { clientX: 24, clientY: 24 })
    fireEvent.mouseEnter(screen.getByRole('menuitem', { name: '插入' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '表格' }))
    expect(editor.state.doc.toString()).toContain('| 列一 | 列二 | 列三 |')
    expect(editor.state.doc.toString()).toContain('| --- | --- | --- |')
  })

  it('inserts a card template from the insert submenu', () => {
    render(<Editor {...props} value="" />)
    const editor = EditorView.findFromDOM(document.querySelector('.cm-editor')!)
    if (!editor) throw new Error('编辑器尚未挂载')
    fireEvent.contextMenu(editor.contentDOM, { clientX: 24, clientY: 24 })
    fireEvent.mouseEnter(screen.getByRole('menuitem', { name: '插入' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '普通卡片' }))
    expect(editor.state.doc.toString()).toContain(':::card[卡片标题]')
    expect(editor.state.doc.toString()).toContain(':::')
  })

  it('inserts a command block from the insert submenu', () => {
    render(<Editor {...props} value="" />)
    const editor = EditorView.findFromDOM(document.querySelector('.cm-editor')!)
    if (!editor) throw new Error('编辑器尚未挂载')
    fireEvent.contextMenu(editor.contentDOM, { clientX: 24, clientY: 24 })
    fireEvent.mouseEnter(screen.getByRole('menuitem', { name: '插入' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '命令框' }))
    expect(editor.state.doc.toString()).toContain(':::command[命令框]')
    expect(editor.state.doc.toString()).toContain('echo "Hello Echo"')
  })
})

describe('editor selection', () => {
  it('draws a highlight layer so a single-line selection stays visible', () => {
    render(<Editor {...props} value="你好世界" />)
    const editor = EditorView.findFromDOM(document.querySelector('.cm-editor')!)
    if (!editor) throw new Error('编辑器尚未挂载')
    editor.dispatch({ selection: { anchor: 0, head: 2 } })
    expect(document.querySelector('.cm-textSelection')).toBeInTheDocument()
    expect(editor.state.selection.main.from).toBe(0)
    expect(editor.state.selection.main.to).toBe(2)
  })
})

describe('editor card toolbar', () => {
  it('opens the card menu and inserts a horizontal tabs template', () => {
    const onChange = vi.fn()
    render(<Editor {...props} value="" onChange={onChange} />)
    fireEvent.click(screen.getByRole('button', { name: '插入卡片' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '横向切换卡片' }))
    expect(String(onChange.mock.calls.at(-1)?.[0])).toContain(':::htabs')
    expect(String(onChange.mock.calls.at(-1)?.[0])).toContain('## 标签一')
  })
})

describe('editor performance optimizations', () => {
  it('notifies onDocChange lazily without converting the full doc to string on every keystroke', () => {
    const onChange = vi.fn()
    const onDocChange = vi.fn()
    render(<Editor {...props} path="a.md" value="初始" onChange={onChange} onDocChange={onDocChange} />)
    const editor = EditorView.findFromDOM(document.querySelector('.cm-editor')!)
    if (!editor) throw new Error('编辑器尚未挂载')
    const toStringSpy = vi.spyOn(editor.state.doc, 'toString')
    editor.dispatch({ changes: { from: 2, insert: '甲' } })
    editor.dispatch({ changes: { from: 3, insert: '乙' } })
    expect(onChange).not.toHaveBeenCalled()
    expect(onDocChange).toHaveBeenCalledTimes(2)
    expect(toStringSpy).not.toHaveBeenCalled()
    const getDoc = onDocChange.mock.calls.at(-1)![0] as () => string
    expect(getDoc()).toBe('初始甲乙')
    expect(getDoc()).toBe('初始甲乙')
  })

  it('reuses cached EditorState on tab switch and applies external value changes on the same path', () => {
    const { rerender } = render(<Editor {...props} path="a.md" value="甲" />)
    const editor = EditorView.findFromDOM(document.querySelector('.cm-editor')!)
    if (!editor) throw new Error('编辑器尚未挂载')
    editor.dispatch({ selection: { anchor: 1 } })
    rerender(<Editor {...props} path="b.md" value="乙" />)
    expect(editor.state.doc.toString()).toBe('乙')
    rerender(<Editor {...props} path="a.md" value="甲" />)
    expect(editor.state.doc.toString()).toBe('甲')
    expect(editor.state.selection.main.head).toBe(1)
    rerender(<Editor {...props} path="a.md" value="甲-外部更新" />)
    expect(editor.state.doc.toString()).toBe('甲-外部更新')
  })
})
