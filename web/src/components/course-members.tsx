import { useEffect, useState, type FormEvent } from 'react'
import { Check, Copy, Infinity as InfinityIcon, Link2, MailPlus, UserMinus } from 'lucide-react'
import { api } from '../data/api'
import { library } from '../data/store'
import type { Course } from '../data/model'
import { Dialog } from './ui/dialog'
import { Button } from './ui/button'
import { ErrorNotice } from './ui/error-notice'
import { Loading } from './ui/loading'

type Role = 'viewer' | 'editor'
type Member = { id: string; name: string; email: string | null; role: Role | 'owner' }
type Invite = { active: true; token: string | null; role: Role; expires: number | null; uses: number; maxUses: number | null }
type Limits = { maxUses: number | null; ttlHours?: number | null }
const roleNames = { owner: 'Владелец', editor: 'Редактор', viewer: 'Читатель' }
const accessNames = { viewer: 'Чтение', editor: 'Редактирование' }
const expiryDate = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })

function InviteForm({ current, busy, onSave, onCancel }: {
  current?: Invite; busy: boolean; onSave: (role: Role, limits: Limits) => void; onCancel: () => void
}) {
  const [role, setRole] = useState<Role>(current?.role ?? 'viewer')
  const [ttl, setTtl] = useState(current?.token ? 'keep' : '24')
  const [uses, setUses] = useState(String(current?.maxUses ?? 1))
  const [unlimited, setUnlimited] = useState(current?.maxUses === null)
  const updating = !!current?.token && current.role === role
  const min = updating ? current.uses + 1 : 1

  function save(event: FormEvent) {
    event.preventDefault()
    const limits: Limits = { maxUses: unlimited ? null : Number(uses) }
    if (ttl !== 'keep') limits.ttlHours = ttl === 'forever' ? null : Number(ttl)
    onSave(role, limits)
  }
  return <form onSubmit={save} className="invite-form">
    <div className="invite-options">
      <label>Доступ по ссылке
        <select value={role} disabled={busy} onChange={event => {
          const value = event.target.value as Role
          setRole(value)
          if (current) setTtl(current.token && current.role === value ? 'keep' : '24')
        }}>
          <option value="viewer">Чтение</option>
          <option value="editor">Редактирование</option>
        </select>
      </label>
      <label>Срок действия
        <select value={ttl} disabled={busy} onChange={e => setTtl(e.target.value)}>
          {updating && <option value="keep">Не менять</option>}
          <option value="1">1 час</option>
          <option value="24">24 часа</option>
          <option value="168">7 дней</option>
          <option value="720">30 дней</option>
          <option value="forever">Бессрочно</option>
        </select>
      </label>
      <div>
        <label htmlFor="invite-uses">Активации</label>
        <div className="invite-limit">
          <input id="invite-uses" type="number" min={min} max={100} step={1} required disabled={busy || unlimited}
            value={unlimited ? '' : uses} placeholder={unlimited ? 'Без лимита' : undefined} onChange={e => setUses(e.target.value)} />
          <button type="button" className="icon-action" disabled={busy || (unlimited && min > 100)}
            title="Без лимита активаций" aria-label="Без лимита активаций" aria-pressed={unlimited}
            onClick={() => { if (unlimited) setUses(String(Math.max(min, Number(uses) || 1))); setUnlimited(!unlimited) }}>
            <InfinityIcon size={18} />
          </button>
        </div>
      </div>
    </div>
    {current && !updating && <p className="field-hint">Прежняя ссылка перестанет действовать.</p>}
    <div className="invite-actions">
      <Button size="sm" type="submit" disabled={busy}>{updating ? 'Сохранить' : current ? 'Заменить ссылку' : 'Создать ссылку'}</Button>
      {current && <Button size="sm" type="button" variant="ghost" disabled={busy} onClick={onCancel}>Отмена</Button>}
    </div>
  </form>
}

function ActiveInvite({ invite, busy, edit, revoke }: { invite: Invite; busy: boolean; edit: () => void; revoke: () => void }) {
  const [copied, setCopied] = useState(false)
  const [manual, setManual] = useState(false)
  const link = invite.token ? window.location.origin + '/invite#' + invite.token : ''
  useEffect(() => {
    if (!copied) return
    const id = window.setTimeout(() => setCopied(false), 2000)
    return () => window.clearTimeout(id)
  }, [copied])
  async function copy() {
    try {
      await navigator.clipboard.writeText(link)
      setManual(false)
      setCopied(true)
    } catch { setManual(true) }
  }
  return <>
    <p className="invite-status" role="status">
      <strong>{accessNames[invite.role]}</strong> · {invite.expires ? 'до ' + expiryDate.format(invite.expires) : 'Бессрочно'}
      <span>Активации {invite.uses} из {invite.maxUses ?? '∞'}</span>
    </p>
    {link && <div className="invite-url">
      <input readOnly aria-label="Ссылка для участника" value={link} onFocus={e => e.target.select()} />
      <Button size="sm" variant="outline" type="button" disabled={busy} onClick={() => void copy()}
        aria-label={copied ? 'Скопировано' : 'Скопировать ссылку'} title={copied ? 'Скопировано' : 'Скопировать ссылку'}>
        {copied ? <Check size={16}/> : <Copy size={16}/>}<span>{copied ? 'Скопировано' : 'Скопировать'}</span>
      </Button>
    </div>}
    {manual && <p className="field-hint">Выделите ссылку и скопируйте вручную.</p>}
    <div className="invite-actions">
      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={edit}>{link ? 'Изменить' : 'Заменить ссылку'}</Button>
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={revoke}>Отозвать ссылку</Button>
    </div>
  </>
}

export function CourseMembers({ course, inherited, onClose }: { course: Course; inherited: boolean; onClose: () => void }) {
  const owner = course.role === 'owner'
  const root = '/courses/' + course.id
  const [members, setMembers] = useState<Member[]>()
  const [invite, setInvite] = useState<Invite>()
  const [editing, setEditing] = useState(false)
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<Role>('viewer')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (busy) return
    const controller = new AbortController()
    const { signal } = controller
    let reading = false
    async function refresh() {
      if (reading || document.hidden) return
      reading = true
      try {
        const [rows, status] = await Promise.all([
          api<Member[]>(root + '/members', { signal }),
          owner ? api<Invite | { active: false }>(root + '/invite', { signal }) : undefined,
        ])
        if (!signal.aborted) {
          setMembers(rows)
          setInvite(status?.active ? status : undefined)
        }
      } catch (e) { if (!signal.aborted) setError((e as Error).message) }
      finally { reading = false }
    }
    void refresh()
    const timer = window.setInterval(refresh, 15000)
    window.addEventListener('focus', refresh)
    return () => {
      controller.abort()
      window.clearInterval(timer)
      window.removeEventListener('focus', refresh)
    }
  }, [root, owner, busy])
  useEffect(() => {
    setEditing(false)
  }, [invite?.token])
  useEffect(() => {
    const until = invite?.expires
    if (!until) return
    // Longer lifetimes are covered by the periodic refresh, without overflowing browser timers.
    if (until - Date.now() > 2147483647) return
    const timer = window.setTimeout(() => setInvite(undefined), Math.max(0, until - Date.now()))
    return () => window.clearTimeout(timer)
  }, [invite?.expires])

  async function save(action: () => Promise<void>) {
    if (busy) return
    setBusy(true); setError('')
    try { await action() }
    catch (e) { setError((e as Error).message) }
    finally { setBusy(false) }
  }
  function change(member: Member, role: string) {
    if (role === 'none' && !window.confirm('Убрать доступ для «' + member.name + '»?')) return
    void save(async () => {
      await api(root + '/members/' + member.id, { method: 'PUT', body: JSON.stringify({ role }) })
      await library.syncAfterWrite()
    })
  }
  function add(event: FormEvent) {
    event.preventDefault()
    void save(async () => {
      await api(root + '/members', { method: 'POST', body: JSON.stringify({ email, role }) })
      setEmail('')
      await library.syncAfterWrite()
    })
  }
  function saveLink(role: Role, limits: Limits) {
    void save(async () => {
      const updating = invite?.token && invite.role === role
      const result = await api<Invite>(root + '/invite', {
        method: updating ? 'PATCH' : 'POST',
        body: JSON.stringify(updating ? { ...limits, token: invite.token } : { ...limits, role }),
      })
      setInvite(result)
      setEditing(false)
    })
  }
  function revoke() {
    void save(async () => {
      await api(root + '/invite', { method: 'DELETE' })
      setInvite(undefined)
    })
  }

  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose() }} className="course-members"
    title="Доступ к категории" description={inherited ? 'Права действуют на всю категорию «' + course.title + '».' : course.title}>
    {!members && !error && <Loading />}
    {owner && members && <>
      <section className="invite-links">
        <h3><Link2 size={17} />Ссылка-приглашение</h3>
        {invite && !editing
          ? <ActiveInvite key={invite.token} invite={invite} busy={busy} edit={() => { setError(''); setEditing(true) }} revoke={revoke} />
          : <InviteForm key={invite?.token} current={invite} busy={busy} onSave={saveLink} onCancel={() => { setError(''); setEditing(false) }} />}
      </section>
      <details className="member-by-email">
        <summary><MailPlus size={16} />Добавить по email</summary>
        <form className="member-invite" onSubmit={add}>
          <div>
            <label className="field-label" htmlFor="member-email">Добавить участника по email</label>
            <input id="member-email" type="email" value={email} onChange={event => setEmail(event.target.value)} autoComplete="off" maxLength={254} required />
          </div>
          <label>Роль<select value={role} onChange={event => setRole(event.target.value as Role)}>
            <option value="viewer">Читатель</option><option value="editor">Редактор</option>
          </select></label>
          <Button size="sm" variant="outline" type="submit" disabled={busy}>Добавить участника</Button>
        </form>
      </details>
    </>}
    {error && <ErrorNotice message={error}/>}
    {members && <section className="members-list">
      <h3>Участники <span>{members.length}</span></h3>
      {members.map(member => <div className="member-row" key={member.id}>
        <span className="member-identity">{member.name}{member.email && <small>{member.email}</small>}</span>
        {member.role === 'owner' || !owner ? <span className="member-role">{roleNames[member.role]}</span> : <div className="member-tools">
          <select aria-label={'Роль ' + member.name} value={member.role} disabled={busy} onChange={event => change(member, event.target.value)}>
            <option value="viewer">Читатель</option><option value="editor">Редактор</option>
          </select>
          <button type="button" className="icon-action" title="Убрать доступ" aria-label={'Убрать доступ для ' + member.name}
            disabled={busy} onClick={() => change(member, 'none')}><UserMinus size={16}/></button>
        </div>}
      </div>)}
    </section>}
  </Dialog>
}
