import { DEFAULT_COMMAND_BLACKLIST } from '../commandRules'

type Props = {
  blacklist: string[]
  whitelist: string[]
  onBlacklistChange: (value: string[]) => void
  onWhitelistChange: (value: string[]) => void
}

function lines(value: string) {
  return value.split('\n')
}

export function CommandSettings({ blacklist, whitelist, onBlacklistChange, onWhitelistChange }: Props) {
  return <>
    <div className="settings-page-heading"><h3>命令设置</h3><button type="button" className="font-size-reset" onClick={() => onBlacklistChange([...DEFAULT_COMMAND_BLACKLIST])}>恢复默认黑名单</button></div>
    <p className="field-help">预览里的命令框会把每一行交给本机执行，工作目录是当前笔记库。黑名单始终拦截匹配的命令。白名单为空时不做额外限制；白名单非空时，每一段命令都必须匹配白名单才会执行。</p>
    <section className="settings-section">
      <h4>黑名单</h4>
      <label className="field-label" htmlFor="command-blacklist">拦截规则</label>
      <textarea id="command-blacklist" className="scan-excludes" value={blacklist.join('\n')} onChange={event => onBlacklistChange(lines(event.target.value))} spellCheck={false} />
      <p className="field-help">一行一条。rm 匹配命令名；mkfs.* 使用通配符；Remove-Item -Recurse 这类多词规则只匹配从命令名开始的前缀。大小写不敏感，并会忽略路径和 .exe、.cmd、.bat、.ps1 后缀。用 &amp;&amp;、|、; 串起来的每一段都会检查。</p>
    </section>
    <section className="settings-section">
      <h4>白名单</h4>
      <label className="field-label" htmlFor="command-whitelist">允许规则</label>
      <textarea id="command-whitelist" className="scan-excludes" value={whitelist.join('\n')} onChange={event => onWhitelistChange(lines(event.target.value))} placeholder={'echo\ngit'} spellCheck={false} />
      <p className="field-help">留空表示不启用白名单。填写后，只有命中这里的命令可以执行，黑名单里的命令仍然会被拦截。以 # 开头的行会被忽略。</p>
    </section>
  </>
}
