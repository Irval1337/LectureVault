import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Folder, LoaderCircle } from 'lucide-react'
import { api, ApiError } from '../data/api'
import { library } from '../data/store'
import { Button } from './ui/button'
import { Dialog } from './ui/dialog'
import { ErrorNotice } from './ui/error-notice'
import { Loading } from './ui/loading'

export const pendingInvite = 'lecturevault.invitation'
const roleNames = { owner: 'владелец', editor: 'редактор', viewer: 'читатель' }
type Role = keyof typeof roleNames
type Preview = { id: string; title: string; role: Role; currentRole: Role | null }

export function Invitation() {
  const navigate = useNavigate()
  const [token] = useState(() => location.hash.slice(1) || sessionStorage.getItem(pendingInvite) || '')
  const [course, setCourse] = useState<Preview>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const hasAccess = course && course.currentRole === course.role

  useEffect(() => {
    let mounted = true
    api<Preview>('/invitations/preview', { method: 'POST', body: JSON.stringify({ token }) })
      .then(value => { if (mounted) setCourse(value) })
      .catch(e => { if (mounted) setError(e.message) })
    return () => { mounted = false }
  }, [token])

  function dismiss() {
    if (busy) return
    sessionStorage.removeItem(pendingInvite)
    navigate('/', { replace: true })
  }

  async function accept() {
    if (!course || busy) return
    setBusy(true)
    setError('')
    try {
      const result = hasAccess ? course : await api<{ id: string }>('/invitations/accept', {
        method: 'POST', body: JSON.stringify({ token }),
      })
      sessionStorage.removeItem(pendingInvite)
      await library.syncAfterWrite()
      navigate('/courses/' + result.id, { replace: true })
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) setCourse(undefined)
      setError((e as Error).message)
    } finally { setBusy(false) }
  }

  return <Dialog open focusTitle onOpenChange={open => { if (!open) dismiss() }} className="invitation-dialog"
    title={hasAccess ? 'У вас уже есть доступ' : 'Приглашение в категорию'} description="">
    {!course && !error && <Loading label="Проверяем приглашение" />}
    {course && <div className="invitation-category" aria-live="polite">
      <span className="folder-symbol" aria-hidden="true"><Folder /></span>
      <div>
        <strong>{course.title}</strong>
        <span>{course.currentRole && !hasAccess ? 'Новая роль' : 'Ваша роль'} — {roleNames[course.role]}</span>
      </div>
    </div>}
    {error && <ErrorNotice message={error} />}
    {course ? <div className="dialog-actions">
      {!hasAccess && <Button variant="outline" disabled={busy} onClick={dismiss}>Отклонить</Button>}
      <Button className="relative" disabled={busy} aria-busy={busy} onClick={() => void accept()}>
        <span className={busy ? 'opacity-0' : undefined}>{hasAccess ? 'Открыть категорию' : 'Принять приглашение'}</span>
        {busy && <LoaderCircle className="spin absolute" size={16} aria-hidden="true" />}
      </Button>
    </div> : error && <div className="dialog-actions"><Button onClick={dismiss}>Понятно</Button></div>}
  </Dialog>
}
