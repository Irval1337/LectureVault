import { PasswordInput } from './ui/password-input'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Link, NavLink, useLocation } from 'react-router-dom'
import { Settings2 } from 'lucide-react'
import { api, ApiError } from '../data/api'
import { PROVIDER_NAMES, type ProviderId } from '../data/model'
import { Button } from './ui/button'
import { ErrorNotice } from './ui/error-notice'
import { Dialog } from './ui/dialog'
import { useLibrary, useSession } from '../data/store'
import { TranscriptionNotice } from './transcription-notice'

type Model = { id: string; name: string; efforts: string[]; supportsImages?: boolean }
type PersonalProvider = {
  id: Exclude<ProviderId, 'shared'>; name: string; connected: boolean; models: Model[]
  managedBy?: string; baseUrl?: string; catalogError?: string; login: { status: string; url?: string; userCode?: string }
}
type SharedProvider = {
  id: 'shared'; name: string; connected: boolean; models: Model[]; service?: string; sharedTarget?: string
  message?: string; remaining?: number; resetAt?: number; dailyLimit?: number; userDailyLimit?: number
}
type Provider = PersonalProvider | SharedProvider
type Catalog = { providers: Provider[]; preferredProvider?: ProviderId | null }
export type GenerationOptions = {
  apiBase?: string; sharedTarget?: string; provider: ProviderId; model: string; effort: 'low' | 'medium' | 'high' | 'xhigh'
  priorityAtSelection?: ProviderId | null
}

function initialProvider({ providers, preferredProvider }: Catalog): ProviderId {
  if (preferredProvider) return preferredProvider
  if (providers.some(p => p.id === 'shared')) return 'shared'
  return providers.find(p => p.connected)?.id ?? 'codex'
}

function SharedDetails({ provider }: { provider: SharedProvider }) {
  const { models, service, resetAt, remaining, dailyLimit, userDailyLimit } = provider
  const limit = Math.min(dailyLimit ?? 0, userDailyLimit ?? 0)
  return <div className="shared-details">
    {models.length > 0 && <p>{service} · {models[0].name}</p>}
    {provider.message && <p>{provider.message}</p>}
    {resetAt && <p className="shared-quota">
      {remaining ? <>Осталось сегодня <strong>{remaining} из {limit}</strong> · </> : null}
      Обновление в {new Date(resetAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}
    </p>}
  </div>
}

export const defaultGeneration: GenerationOptions = { provider: 'codex', model: '', effort: 'medium' }
const endpoints = ['https://api.openai.com/v1', 'https://api.anthropic.com/v1', 'https://openrouter.ai/api/v1', 'https://generativelanguage.googleapis.com/v1beta/openai', 'http://host.docker.internal:11434/v1']
const endpointNames = ['OpenAI', 'Anthropic', 'OpenRouter', 'Gemini', 'Ollama']

export function ProviderConnections() {
  const session = useSession()
  return <NavLink className={() => 'help-link account-trigger'} to="/settings" title="Настройки аккаунта">
    <span className="account-name">{session.user?.name}</span><Settings2 size={15} aria-hidden="true" /><span className="sr-only">Настройки</span>
  </NavLink>
}

export function ConnectionLink({ state }: { state?: { fromGeneration: boolean; generationSearch: string } }) {
  return <Link className="icon-action" to="/settings#connections" state={state} title="Настроить подключения" aria-label="Настроить подключения">
    <Settings2 size={16} />
  </Link>
}

export function ConnectionSettings() {
  const { transcriptionHost, transcriptionAllowed } = useLibrary()
  const [catalog, setCatalog] = useState<Catalog>({ providers: [] })
  const { providers } = catalog
  const personal = providers.filter(p => p.id !== 'shared')
  const shared = providers.find(p => p.id === 'shared')
  const priority = initialProvider(catalog)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [preferenceNotice, setPreferenceNotice] = useState('')
  const [activeDialog, setActiveDialog] = useState<PersonalProvider['id'] | null>(null)
  const [baseUrl, setBaseUrl] = useState(endpoints[0])
  const [workspace, setWorkspace] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [copied, setCopied] = useState(false)
  const [password, setPassword] = useState('')
  const [reauth, setReauth] = useState(false)
  const pending = useRef<(() => Promise<void>) | null>(null)
  const load = () => api<Catalog>('/providers')
    .then(setCatalog)
    .catch(error => setError(error.message))
  useEffect(() => {
    void load()
    if (activeDialog !== 'codex') return
    const timer = window.setInterval(load, 4000)
    return () => window.clearInterval(timer)
  }, [activeDialog])
  const codex = personal.find(provider => provider.id === 'codex')
  useEffect(() => {
    if (activeDialog === 'codex' && codex?.connected) {
      setActiveDialog(null); setNotice('Codex подключён.')
    }
  }, [codex?.connected, activeDialog])

  const closeDialog = () => {
    setActiveDialog(null); setApiKey(''); setCopied(false); setError('')
  }
  const action = async (provider: PersonalProvider['id'], command: 'key' | 'connect' | 'disconnect', key?: string) => {
    setBusy(provider); setError(''); setNotice('')
    try {
      await api(`/providers/${provider}/${command}`, { method: 'POST', body: JSON.stringify(command === 'key' ? { apiKey: key ?? '', baseUrl: provider === 'claude' ? endpoints[1] : baseUrl.trim(), workspace: provider === 'claude' ? '' : workspace.trim() } : {}) })
      if (command === 'key') { setApiKey(''); setActiveDialog(null); setNotice('Подключение сохранено.') }
      if (command === 'disconnect') { setActiveDialog(null); setNotice(provider === 'openai' ? 'API отключён.' : `${PROVIDER_NAMES[provider]} отключён.`) }
      setCopied(false); await load()
    } catch (error) {
      if (error instanceof ApiError && error.status === 428) { pending.current = () => action(provider, command, key); setReauth(true) }
      else setError((error as Error).message)
    } finally { setBusy('') }
  }
  const openConnection = (provider: PersonalProvider) => {
    setError(''); setNotice(''); setApiKey(''); setBaseUrl(provider.baseUrl || endpoints[0]); setWorkspace(''); setActiveDialog(provider.id)
    if (provider.id === 'codex' && !['starting', 'waiting'].includes(provider.login.status)) void action('codex', 'connect')
  }
  const refreshModels = async () => {
    setBusy('refresh'); setError(''); setNotice('')
    try {
      const result = await api<Catalog>('/providers?refresh=true')
      setCatalog(result)
      const catalogError = result.providers.find((provider): provider is PersonalProvider => provider.id === 'openai')?.catalogError
      if (catalogError) setError(catalogError)
      else setNotice('Список моделей обновлён.')
    } catch (error) { setError((error as Error).message) }
    finally { setBusy('') }
  }
  const savePreference = async (provider: ProviderId) => {
    setBusy('preference'); setError(''); setNotice(''); setPreferenceNotice('')
    try {
      await api('/providers/preference', { method: 'PUT', body: JSON.stringify({ provider }) })
      setCatalog(current => ({ ...current, preferredProvider: provider }))
      setPreferenceNotice('Выбор по умолчанию сохранён.')
    } catch (error) { setError((error as Error).message) }
    finally { setBusy('') }
  }
  const confirmPassword = async (event: FormEvent) => {
    event.preventDefault(); setBusy('reauth'); setError('')
    try {
      await api('/auth/reauth', { method: 'POST', body: JSON.stringify({ password }) })
      setPassword(''); setReauth(false); await pending.current?.(); pending.current = null
    } catch (error) { setError((error as Error).message) }
    finally { setBusy('') }
  }
  const waiting = codex && ['starting', 'waiting'].includes(codex.login.status)
  return <section id="connections" className="settings-section connection-settings">
    <h2 className="sr-only">Подключения</h2>
    {transcriptionHost && <p className="field-hint">Распознавание речи · {transcriptionHost}</p>}
    {transcriptionAllowed === false && <TranscriptionNotice />}
    <div className="provider-connections">
      {!providers.length && !error && <p role="status" className="field-hint">Проверяем подключения…</p>}
      {providers.length > 0 && <>
        {(shared || catalog.preferredProvider || personal.some(p => p.connected)) ? <div className="provider-priority">
          <label className="field-label" htmlFor="preferred-provider">Провайдер по умолчанию</label>
          <select id="preferred-provider" disabled={!!busy} value={priority} onChange={event => void savePreference(event.target.value as ProviderId)}>
            {priority === 'shared' && !shared && <option value="shared" disabled>Бесплатная модель · недоступна</option>}
            {providers.map(item => <option key={item.id} value={item.id} disabled={!item.connected && item.id !== 'shared'}>
              {item.name}{item.connected ? '' : item.id === 'shared' ? ' · недоступна' : ' · не подключён'}
            </option>)}
          </select>
          {preferenceNotice && <p className="auth-notice" role="status">{preferenceNotice}</p>}
        </div> : <p className="field-hint">Для генерации конспектов подключите Codex, Claude Code или свой API.</p>}
        {shared && <div className="provider-row shared-provider">
          <div className="provider-heading"><strong>{shared.name}</strong>
            <span role="status" className={shared.connected ? 'provider-connected' : ''}>{shared.connected ? 'Доступна' : 'Недоступна'}</span>
          </div>
          <div className="provider-description"><SharedDetails provider={shared}/></div>
        </div>}
      </>}
      {personal.map(provider => <div key={provider.id} className="provider-row">
        <div className="provider-heading">
          <strong>{provider.name}</strong>
          <span role="status" className={provider.connected ? 'provider-connected' : ''}>
            {provider.connected ? 'Подключён' : provider.id === 'codex' && waiting ? 'Ожидаем входа' : provider.login.status === 'unavailable' ? 'Недоступен' : 'Не подключён'}
          </span>
        </div>
        <p className="provider-description">{provider.id === 'codex' ? 'Аккаунт ChatGPT' : provider.id === 'claude' ? (provider.managedBy ? 'Использует ключ из «Свой API»' : 'Ключ Anthropic API') : provider.baseUrl || 'OpenAI, Claude, Gemini или локальная модель'}</p>
        {provider.managedBy ? <Button size="sm" variant="ghost" onClick={() => { const owner = personal.find(p => p.id === provider.managedBy); if (owner) openConnection(owner) }}>Настроить ключ</Button> : provider.connected
          ? <div className="provider-actions">{provider.id === 'openai' && <><Button size="sm" variant="outline" disabled={!!busy} onClick={() => openConnection(provider)}>Изменить</Button><Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void refreshModels()}>{busy === 'refresh' ? 'Обновляем…' : 'Обновить модели'}</Button></>}<Button size="sm" variant="ghost" disabled={!!busy} onClick={() => { if (window.confirm(`Отключить ${provider.id === 'openai' ? 'API' : provider.name}?`)) void action(provider.id, 'disconnect') }}>Отключить</Button></div>
          : <Button size="sm" variant="outline" disabled={!!busy || provider.login.status === 'unavailable'} onClick={() => openConnection(provider)} aria-label={provider.id === 'openai' ? 'Подключить API' : `Подключить ${provider.name}`}>
            {provider.id === 'codex' && waiting ? 'Продолжить вход' : 'Подключить'}
          </Button>}
      </div>)}
      {error && !activeDialog && !reauth && <ErrorNotice message={error}/>}
      {notice && <p role="status" className="auth-notice">{notice}</p>}
    </div>
    <Dialog open={!!activeDialog} onOpenChange={open => { if (!open) closeDialog() }} title={activeDialog === 'openai' ? 'Настроить API' : activeDialog === 'claude' ? 'Подключить Claude Code' : 'Подключить Codex'} description={activeDialog === 'openai' ? 'Сервер с поддержкой OpenAI Chat Completions.' : activeDialog === 'claude' ? 'Используется ключ из консоли Anthropic.' : 'Подтвердите вход в ваш аккаунт на странице OpenAI.'} className="connection-dialog">
      {activeDialog === 'codex' && <>
        {codex?.login.url && waiting ? <div className="provider-login">
          <div className="device-code-row"><code className="device-code" aria-label="Одноразовый код">{codex.login.userCode || 'Получаем код…'}</code><Button size="sm" variant="ghost" disabled={!codex.login.userCode} onClick={() => { void navigator.clipboard.writeText(codex.login.userCode!).then(() => setCopied(true)).catch(() => setError('Выделите код и скопируйте его вручную.')) }}>{copied ? 'Скопировано' : 'Скопировать'}</Button></div>
          <Button asChild><a href={codex.login.url} target="_blank" rel="noopener noreferrer">Открыть OpenAI</a></Button>
          <p className="field-hint">Введите этот код на странице OpenAI. После подтверждения окно закроется.</p>
        </div> : <p role="status" className="field-hint">{['failed', 'expired'].includes(codex?.login.status ?? '') ? 'Вход не завершён. Попробуйте ещё раз.' : 'Получаем код входа…'}</p>}
        {['failed', 'expired'].includes(codex?.login.status ?? '') && <Button size="sm" disabled={!!busy} onClick={() => void action('codex', 'connect')}>Повторить вход</Button>}
        <details className="connection-help"><summary>Не получается войти?</summary><p>OpenAI может попросить разрешить вход по коду в настройках безопасности ChatGPT.</p><a href="https://learn.chatgpt.com/docs/auth" target="_blank" rel="noopener noreferrer">Инструкция OpenAI</a></details>
        <div className="dialog-actions"><Button variant="ghost" disabled={!!busy} onClick={() => void action('codex', 'disconnect')}>Отменить вход</Button></div>
      </>}
      {(activeDialog === 'openai' || activeDialog === 'claude') && <form className="provider-key-form" onSubmit={event => { event.preventDefault(); void action(activeDialog, 'key', apiKey.trim()) }}>
        {activeDialog === 'openai' && <>
          <label className="field-label" htmlFor="provider-service">Сервис</label>
          <select id="provider-service" value={endpoints.includes(baseUrl.replace(/\/+$/, '')) ? baseUrl.replace(/\/+$/, '') : ''} onChange={event => { setBaseUrl(event.target.value); setApiKey('') }}>
            {endpoints.map((url, index) => <option key={url} value={url}>{endpointNames[index]}</option>)}
            <option value="">Другой сервер</option>
          </select>
          <label className="field-label" htmlFor="provider-base">Адрес API (Base URL)</label>
          <input id="provider-base" type="url" value={baseUrl} onChange={event => { setBaseUrl(event.target.value); setApiKey('') }} maxLength={500} required />
        </>}
        <label className="field-label" htmlFor="provider-api-key">API-ключ</label>
        <PasswordInput id="provider-api-key" description="ключ API" value={apiKey} autoComplete="off" spellCheck={false} maxLength={512} onChange={event => setApiKey(event.target.value)} />
        {activeDialog === 'openai' && baseUrl.startsWith('http://') && <p className="field-hint">Для локального сервера без авторизации оставьте ключ пустым. Адрес должен быть разрешён владельцем LectureVault.</p>}
        {activeDialog === 'openai' && baseUrl.replace(/\/+$/, '') === endpoints[1] && <><label className="field-label" htmlFor="api-workspace">Anthropic Workspace ID · при необходимости</label><input id="api-workspace" value={workspace} maxLength={100} onChange={event => setWorkspace(event.target.value)}/></>}
        <div className="dialog-actions"><Button type="button" variant="ghost" onClick={closeDialog}>Отмена</Button><Button size="sm" disabled={(activeDialog === 'claude' ? !apiKey.trim() : !baseUrl.trim()) || !!busy} type="submit">Сохранить подключение</Button></div>
      </form>}
      {error && !reauth && <ErrorNotice message={error}/>}
    </Dialog>
    <Dialog open={reauth} onOpenChange={value => { setReauth(value); if (!value) { setPassword(''); pending.current = null } }} title="Подтвердите пароль" description="Для изменения подключения введите пароль LectureVault.">
      <form className="auth-form" onSubmit={confirmPassword}><label className="field-label" htmlFor="reauth-password">Пароль LectureVault</label><PasswordInput id="reauth-password" description="пароль LectureVault" value={password} onChange={event => setPassword(event.target.value)} autoComplete="current-password" required />{error && <ErrorNotice message={error}/>}<Button disabled={!!busy} type="submit">Продолжить</Button></form>
    </Dialog>
  </section>
}

export function ProviderOptions({ value, hasPdf, onChange, onRefresh, onAvailabilityChange }: {
  value: GenerationOptions
  hasPdf: boolean
  onRefresh: () => void
  onChange: (changes: Partial<GenerationOptions>) => void
  onAvailabilityChange: (available: boolean) => void
}) {
  const location = useLocation()
  const [catalog, setCatalog] = useState<Catalog>()
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    void api<Catalog>('/providers').then(result => { if (active) setCatalog(result) })
      .catch(error => { if (active) setError(error.message) })
    return () => { active = false }
  }, [])
  const providers = catalog?.providers ?? []
  const preferred = catalog?.preferredProvider ?? null
  const provider = providers.find(item => item.id === value.provider)
  const model = provider?.models.find(item => item.id === value.model)
  function selectProvider(id: ProviderId) {
    const next = providers.find(item => item.id === id)
    onChange({
      provider: id, model: next?.models[0]?.id ?? '', effort: 'medium', priorityAtSelection: preferred,
      apiBase: next?.id !== 'shared' ? next?.baseUrl : undefined,
      sharedTarget: next?.id === 'shared' ? next.sharedTarget : undefined,
    })
  }
  useEffect(() => {
    if (!catalog) return
    // Keep an explicit per-draft choice when visiting settings, unless the account preference changed.
    if (value.priorityAtSelection !== preferred) {
      const previous = !preferred && value.priorityAtSelection === undefined && value.model && provider?.connected
      const next = previous ? value.provider : initialProvider(catalog)
      if (value.provider !== next) selectProvider(next)
      else onChange({ priorityAtSelection: preferred })
      return
    }
    if (!provider?.connected) return
    if (provider.id === 'shared') {
      if (!model || value.sharedTarget !== provider.sharedTarget) selectProvider('shared')
      return
    }
    const next = model ?? (!value.model ? provider.models[0] : undefined)
    if (!next) return
    const effort = !next.efforts.length || next.efforts.includes(value.effort) ? value.effort
      : next.efforts.includes('medium') ? 'medium' : next.efforts[0] as GenerationOptions['effort']
    if (value.model !== next.id || value.apiBase !== provider.baseUrl || value.effort !== effort) {
      onChange({ apiBase: provider.baseUrl, model: next.id, effort })
    }
  }, [catalog, provider, model, value, onChange])
  const manual = provider?.connected && !provider.models.length && provider.id !== 'codex' && provider.id !== 'shared'
  const ready = !!provider?.connected && value.priorityAtSelection === preferred && (!!model || (!!manual && !!value.model.trim()))
    && (provider.id !== 'shared' || (!!value.sharedTarget && value.sharedTarget === provider.sharedTarget))
  useEffect(() => { onAvailabilityChange(ready) }, [ready, onAvailabilityChange])
  const settingsState = { fromGeneration: true, generationSearch: location.search }
  return <div className="provider-options">
    <div className="provider-picker">
      <div className="field-label-row">
        <label className="field-label" htmlFor="generation-provider">Провайдер</label>
        {provider?.connected && <ConnectionLink state={settingsState}/>}
      </div>
      <select id="generation-provider" disabled={!catalog} value={value.provider}
        onChange={event => selectProvider(event.target.value as ProviderId)}>
        {!provider && <option value={value.provider} disabled>{catalog ? PROVIDER_NAMES[value.provider] + ' · недоступно' : 'Проверяем подключения…'}</option>}
        {providers.map(item => <option key={item.id} value={item.id}>{item.name}{item.id === 'shared' && !item.connected && ' · недоступна'}</option>)}
      </select>
      {provider?.id === 'shared' && <div className="field-hint">
        <SharedDetails provider={provider}/>
      </div>}
      {catalog && !provider?.connected && <p className="field-hint provider-links">
        {value.provider === 'shared' && !provider && 'Бесплатная модель недоступна.'}
        {value.provider !== 'shared' && !providers.some(p => p.connected) && 'Для генерации нужен аккаунт или API-ключ.'}
        <Link className="inline-action" to="/settings#connections" state={settingsState}>Подключить в настройках</Link>
        {value.provider === 'shared' && <button type="button" className="inline-action" onClick={onRefresh}>Обновить статус</button>}
      </p>}
      {provider?.id !== 'shared' && provider?.baseUrl && <p className="field-hint">{provider.baseUrl}</p>}
    </div>
    {provider?.connected && provider.id !== 'shared' && <div className="provider-model-effort"><div><label className="field-label" htmlFor="generation-model">Модель</label>
      {manual ? <input id="generation-model" maxLength={180} value={value.model} placeholder="Идентификатор модели" onChange={event => onChange({ apiBase: provider.baseUrl, model: event.target.value })} /> :
      <select id="generation-model" value={value.model} onChange={event => {
        const next = provider.models.find(item => item.id === event.target.value)
        if (next) onChange({ model: next.id, effort: next.efforts.includes(value.effort) ? value.effort : (next.efforts[0] as GenerationOptions['effort']) || 'medium' })
      }}>{value.model && !model && <option value={value.model} disabled>{value.model} · нет в списке</option>}
        {provider.models.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select>}
      {!manual && value.model && !model && <p className="field-hint">Сохранённая модель недоступна. Выберите модель из списка.</p>}
      {provider.catalogError && <p className="field-hint">{provider.catalogError} {manual && 'Введите идентификатор вручную.'}</p>}</div>
      {!!model?.efforts.length && <div><label className="field-label" htmlFor="generation-effort">Глубина рассуждения</label><select id="generation-effort" value={value.effort} onChange={event => onChange({ effort: event.target.value as GenerationOptions['effort'] })}>{model.efforts.map(effort => <option key={effort} value={effort}>{{low:'Низкая',medium:'Средняя',high:'Высокая',xhigh:'Максимальная'}[effort]}</option>)}</select></div>}</div>}
    {hasPdf && ready && <p className="field-hint" role="status">{model?.supportsImages
      ? 'Модель получит текст и изображения страниц PDF.'
      : 'Из PDF модель получит только текст. Для сканов выберите модель с поддержкой изображений.'}</p>}
    {error && <ErrorNotice message={error}>
      <Button type="button" size="sm" variant="outline" onClick={onRefresh}>Повторить</Button>
    </ErrorNotice>}
  </div>
}
