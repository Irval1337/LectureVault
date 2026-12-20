import { Loading } from './ui/loading'
import { PasswordInput } from './ui/password-input'
import { ErrorNotice } from './ui/error-notice'
import { ArrowLeft, Clock3 } from 'lucide-react'
import { Fragment, useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom'
import { Brand } from './brand'
import { api, ApiError } from '../data/api'
import { auth, useSession, type User } from '../data/store'
import { pendingInvite } from './invitation'
import { ThemeButton } from './theme'
import { Button } from './ui/button'

const authPaths = ['/login', '/register', '/forgot-password', '/reset-password', '/verify-email']

export function SessionGate({ children }: { children: ReactNode }) {
  const session = useSession()
  const location = useLocation()
  useEffect(() => { void auth.initialize() }, [])
  useEffect(() => {
    if (location.pathname === '/invite' && /^[A-Za-z0-9_-]{43}$/.test(location.hash.slice(1))) sessionStorage.setItem(pendingInvite, location.hash.slice(1))
  }, [location.pathname, location.hash])
  if (location.pathname === '/privacy') return <Privacy />
  if (session.loading) return <main className="session-page"><Loading /></main>
  if (authPaths.includes(location.pathname)) {
    if (session.user && ['/login', '/register'].includes(location.pathname)) return <Navigate to={sessionStorage.getItem(pendingInvite) ? '/invite' : '/'} replace />
    return <AuthScreen key={location.pathname} />
  }
  if (session.user) return <Fragment key={session.user.id}>{children}</Fragment>
  return <AuthScreen />
}

type MailResult = { message: string; retryAfter: number }

function AuthScreen() {
  const location = useLocation()
  const navigate = useNavigate()
  const session = useSession()
  const path = authPaths.includes(location.pathname) ? location.pathname : '/login'
  const [token, setToken] = useState(() => new URLSearchParams(location.hash.slice(1)).get('token') ?? '')
  const [email, setEmail] = useState((location.state as { email?: string })?.email ?? '')
  const [wait, setWait] = useState<{ email: string; until: number } | undefined>(location.state?.wait)
  const [time, setTime] = useState(Date.now)
  // A link opened in this tab can change just the hash and preserve the resend timer.
  const requestingMail = path === '/forgot-password' || (path === '/verify-email' && !token)
  const waiting = requestingMail && wait?.email === email.trim().toLowerCase() ? Math.max(0, Math.ceil((wait.until - time) / 1000)) : 0
  useEffect(() => {
    if (!requestingMail || !wait || time >= wait.until) return
    const id = window.setTimeout(() => setTime(Date.now()), 1000)
    return () => window.clearTimeout(id)
  }, [requestingMail, wait, time])
  const cooldown = (seconds: number) => ({ email: email.trim().toLowerCase(), until: Date.now() + seconds * 1000 })
  const startWait = (seconds: number) => { setTime(Date.now()); setWait(cooldown(seconds)) }
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [field, setField] = useState('')
  const [notice, setNotice] = useState('')
  useEffect(() => {
    if (location.hash && ['/verify-email', '/reset-password'].includes(location.pathname)) {
      setToken(new URLSearchParams(location.hash.slice(1)).get('token') ?? '')
      window.history.replaceState(window.history.state, '', location.pathname)
    }
  }, [location.hash, location.pathname])
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy || waiting) return
    setError(''); setField(''); setNotice('')
    if (['/register', '/reset-password'].includes(path) && password !== confirm) { setError('Пароли не совпадают.'); setField('confirm'); return }
    setBusy(true)
    try {
      if (path === '/register') {
        const result = await api<MailResult>('/auth/register', { method: 'POST', body: JSON.stringify({ email, name, password }) })
        setPassword(''); setConfirm('')
        if (session.emailVerification) navigate('/verify-email', { state: { email, wait: cooldown(result.retryAfter) } })
        else { await auth.initialize(true); navigate(sessionStorage.getItem(pendingInvite) ? '/invite' : '/') }
      } else if (path === '/login') {
        await auth.login(email, password)
        if (authPaths.includes(location.pathname)) navigate(sessionStorage.getItem(pendingInvite) ? '/invite' : '/', { replace: true })
      } else if (path === '/forgot-password') {
        const result = await api<MailResult>('/auth/forgot-password', { method: 'POST', body: JSON.stringify({ email }) })
        startWait(result.retryAfter); setNotice(result.message)
      } else if (path === '/verify-email') {
        if (token) {
          const result = await api<{ user: User }>('/auth/verify-email', { method: 'POST', body: JSON.stringify({ token }) })
          await auth.acceptUser(result.user); navigate(sessionStorage.getItem(pendingInvite) ? '/invite' : '/')
        } else {
          const result = await api<MailResult>('/auth/resend-verification', { method: 'POST', body: JSON.stringify({ email }) })
          startWait(result.retryAfter); setNotice(result.message)
        }
      } else if (path === '/reset-password') {
        if (!token) throw new Error('Откройте ссылку из письма для восстановления пароля.')
        await api('/auth/reset-password', { method: 'POST', body: JSON.stringify({ token, password }) })
        setPassword(''); setConfirm(''); setNotice('Пароль изменён. Войдите с новым паролем.')
      }
    } catch (error) {
      if (path === '/login' && error instanceof ApiError && error.code === 'EMAIL_UNVERIFIED') {
        navigate('/verify-email', { state: { email } })
        return
      }
      if (error instanceof ApiError && error.retryAfter && requestingMail) {
        startWait(error.retryAfter)
      }
      setError((error as Error).message); setField(error instanceof ApiError ? error.field ?? '' : '')
    }
    finally { setBusy(false) }
  }
  const title = { '/login': 'Вход', '/register': 'Создать аккаунт', '/forgot-password': 'Восстановить доступ', '/reset-password': 'Новый пароль', '/verify-email': 'Подтвердите email' }[path]
  const action = { '/login': 'Войти', '/register': 'Создать аккаунт', '/forgot-password': 'Отправить ссылку', '/reset-password': 'Сохранить пароль', '/verify-email': token ? 'Подтвердить email' : 'Отправить письмо повторно' }[path]
  const showEmail = path !== '/reset-password' && !(path === '/verify-email' && token)
  const showPassword = ['/register', '/login', '/reset-password'].includes(path)
  const countdown = Math.floor(waiting / 60) + ':' + String(waiting % 60).padStart(2, '0')
  return <main className="session-page">
    <ThemeButton />
    <section className="session-panel">
      <Link to="/login" className="brand"><Brand/></Link>
      <h1>{title}</h1>
      {path === '/verify-email' && <p>{token ? 'Подтвердите адрес, чтобы открыть свою библиотеку.' : 'Проверьте почту и папку «Спам». Если письмо не пришло, запросите новое.'}</p>}
      {path === '/forgot-password' && <p>Пришлём ссылку для смены пароля.</p>}
      <form className="auth-form" onSubmit={submit}>
        {path === '/register' && <div>
          <label className="field-label" htmlFor="auth-name">Имя</label>
          <input id="auth-name" value={name} onChange={e => setName(e.target.value)} autoComplete="name" maxLength={80} required aria-invalid={field === 'name'} />
        </div>}
        {showEmail && <div>
          <label className="field-label" htmlFor="auth-email">Email</label>
          <input id="auth-email" type="email" value={email} onChange={e => { setEmail(e.target.value); setNotice(''); setError('') }} autoComplete="email" maxLength={254} required aria-invalid={field === 'email'} />
        </div>}
        {showPassword && <div>
          <label className="field-label" htmlFor="auth-password">Пароль</label>
          <PasswordInput id="auth-password" value={password} onChange={e => setPassword(e.target.value)} autoComplete={path === '/login' ? 'current-password' : 'new-password'} minLength={path === '/login' ? 1 : 15} maxLength={128} required aria-invalid={field === 'password'} />
          {path !== '/login' && <p className="field-hint">От 15 до 128 символов. Можно использовать длинную фразу.</p>}
        </div>}
        {['/register', '/reset-password'].includes(path) && <div>
          <label className="field-label" htmlFor="auth-confirm">Повторите пароль</label>
          <PasswordInput id="auth-confirm" description="повтор пароля" value={confirm} onChange={e => setConfirm(e.target.value)} autoComplete="new-password" maxLength={128} required aria-invalid={field === 'confirm'} />
        </div>}
        {(error || session.error) && <ErrorNotice id="auth-error" message={error || session.error} />}
        {notice && <p role="status" className="auth-notice">{notice}</p>}
        <Button type="submit" className={waiting ? 'mail-countdown' : undefined} disabled={busy || waiting > 0 || (path === '/reset-password' && !token)}>
          {busy ? 'Подождите…' : waiting ? <><Clock3 size={15} />Отправить повторно через {countdown}</> : action}
        </Button>
      </form>
      <nav className="auth-links" aria-label="Доступ к аккаунту">
        {path === '/login' ? <><Link to="/register">Создать аккаунт</Link><Link to="/forgot-password">Забыли пароль?</Link></>
          : <><Link to="/login">Ко входу</Link>{path === '/verify-email' && <Link to="/forgot-password">Восстановить пароль</Link>}</>}
      </nav>
      <Link className="privacy-link" to="/privacy">Конфиденциальность</Link>
      {session.error && <Button variant="outline" onClick={() => void auth.initialize(true)}>Повторить подключение</Button>}
    </section>
  </main>
}

export function Privacy() {
  const session = useSession()
  const navigate = useNavigate()
  return <main className="privacy-page">
    <ThemeButton />
    <header>
      <button className="icon-action" type="button" aria-label="Назад" title="Назад"
        onClick={() => window.history.state?.idx > 0 ? navigate(-1) : navigate('/', { replace: true })}><ArrowLeft size={20} /></button>
      <Link className="brand" to="/"><Brand/></Link>
    </header>
    <h1>Конфиденциальность</h1>
    <p>LectureVault хранит данные аккаунта, категории, Markdown-заметки, загруженные материалы и состояние заданий на сервере сервиса. Пароли хранятся в виде хешей Argon2id.</p>
    <h2>Доступ к материалам</h2>
    <p>Личные категории доступны владельцу. Общие категории видят только добавленные участники, с назначенными владельцем правами. Оператор сервера имеет технический доступ к хранилищу и резервным копиям.</p>
    <h2>Генерация</h2>
    <p>Подключение провайдера необязательно. Способ распознавания речи выбирает администратор. При локальном распознавании аудио обрабатывается на сервере LectureVault. При внешнем распознавании сервер отправляет аудиодорожку настроенному сервису. Получатель указан в настройках подключений. После распознавания или отмены задания исходная запись удаляется. При сбое распознавания её можно использовать повторно в течение 24 часов с момента загрузки. Расшифровка и контрольная сумма записи, загруженный PDF и исходный текст сохраняются в папке. Расшифровка или исходный текст, текст PDF и ваши инструкции отправляются выбранному провайдеру. Модели с поддержкой изображений также получают страницы презентации. К материалам применяются также условия этого провайдера. Ручные заметки без генерации ему не отправляются.</p>
    <h2>Подключения и браузер</h2>
    <p>Codex использует собственный вход OpenAI по одноразовому коду. Его токены не передаются браузеру LectureVault. Личные ключи API хранятся на сервере в зашифрованном виде. Для бесплатной модели используется ключ администратора. В настройках можно выбрать провайдера по умолчанию и удалить личные подключения. Если бесплатный лимит исчерпан, переход на личный аккаунт требует вашего выбора. Браузер хранит сессионную cookie, ваши несохранённые черновики и настройки интерфейса. Аналитические и рекламные cookies не используются.</p>
    <h2>Удаление</h2>
    <p>Заметки и категории можно удалить в библиотеке. Во вкладке «Хранилище» владельцы могут управлять файлами своих категорий. Удаление аккаунта в настройках удаляет его личные материалы, принадлежащие ему общие категории и подключения. Резервные копии могут сохраняться в пределах срока, установленного оператором. Данные из них не возвращаются в рабочий аккаунт автоматически.</p>
    {session.supportEmail && <p>По вопросам о данных пишите на <a href={`mailto:${session.supportEmail}`}>{session.supportEmail}</a>.</p>}
  </main>
}
