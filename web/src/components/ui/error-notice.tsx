import { CircleAlert, type LucideIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { cn } from '../../lib/utils'

type Props = {
  id?: string
  className?: string
  icon?: LucideIcon
  message: string
  detail?: ReactNode
  children?: ReactNode
  announce?: boolean
}

export function ErrorNotice({ id, className, icon: Icon = CircleAlert, message, detail, children, announce = true }: Props) {
  return <div id={id} className={cn('error-notice', className)} role={announce ? 'alert' : undefined}>
    <div className="notice-body">
      <Icon size={17} aria-hidden="true"/>
      <div>
        <div className="notice-message">{message}</div>
        {detail}
      </div>
    </div>
    {children && <div className="notice-actions">{children}</div>}
  </div>
}
