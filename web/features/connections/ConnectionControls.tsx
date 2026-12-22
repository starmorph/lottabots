import {useRef, useState} from 'react'
import type {ButtonHTMLAttributes, ReactNode} from 'react'
import {ConnectionActionError} from './contracts'
import type {WorkspaceConnection} from './contracts'

const STATUS = { not_connected: 'Not connected', connecting: 'Connecting', connected: 'Connected', reconnect_required: 'Reconnect required', unsupported_auth: 'Unsupported authentication', error: 'Connection error' }
export function Button({ children, primary, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { primary?: boolean }) {
  return <button type="button" className={`cn-button${primary ? ' cn-primary' : ''}`} {...props}>{children}</button>
}
export function Status({ connection }: { connection: WorkspaceConnection }) {
  return <span className="cn-status" data-status={connection.status}><span aria-hidden="true" />{STATUS[connection.status] ?? 'Unknown status'}</span>
}
export function Notice({ children, error = false }: { children: ReactNode; error?: boolean }) {
  return <p className={`cn-notice${error ? ' cn-error' : ''}`} role={error ? 'alert' : 'status'}>{children}</p>
}
export function useAction() {
  const inFlight = useRef(false)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState<ConnectionActionError | null>(null)
  const [notice, setNotice] = useState('')
  const run = async (label: string, action: () => Promise<void>, success?: string) => {
    if (inFlight.current) return false
    inFlight.current = true; setBusy(label); setError(null); setNotice('')
    try { await action(); if (success) setNotice(success); return true } catch (cause) {
      setError(cause instanceof ConnectionActionError ? cause : new ConnectionActionError('The result could not be confirmed. Refresh status before trying again.', 'unconfirmed'))
      return false
    } finally { inFlight.current = false; setBusy('') }
  }
  return { busy, error, notice, run, clear: () => { setError(null); setNotice('') } }
}
