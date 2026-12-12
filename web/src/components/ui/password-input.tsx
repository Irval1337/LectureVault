import { useEffect, useState, type ComponentProps } from 'react'
import { Eye, EyeOff } from 'lucide-react'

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
      {visible ? <EyeOff size={17} /> : <Eye size={17} />}
    </button>
  </div>
}
