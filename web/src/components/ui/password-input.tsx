import { useEffect, useState, type ComponentProps } from 'react'
import { Eye } from 'lucide-react'

type Props = Omit<ComponentProps<'input'>, 'type'> & { description?: string }

export function PasswordInput({ description = 'пароль', ...input }: Props) {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    if (input.value === '') setVisible(false)
  }, [input.value])
  const label = (visible ? 'Скрыть ' : 'Показать ') + description
  return <div className="password-input">
    <input {...input} type={visible ? 'text' : 'password'} />
    <button className="icon-action" type="button" aria-label={label} title={label} aria-controls={input.id}
      onMouseDown={event => event.preventDefault()} onClick={() => setVisible(value => !value)}>
      <Eye size={18} aria-hidden="true">
        {visible && <path d="M3 3L21 21" />}
      </Eye>
    </button>
  </div>
}
