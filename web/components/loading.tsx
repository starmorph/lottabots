import type {ReactNode} from 'react'
import './loading.css'

/** Decorative motion paired with a visible label. Never implies measured progress. */
export function LoadingIndicator({size=16}:{size?:number}){
 return <svg className="loading-indicator" width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2" opacity=".2"/><path d="M12 3a9 9 0 0 1 9 9" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/></svg>
}
export function LoadingLabel({children}:{children:ReactNode}){
 return <span className="loading-label"><LoadingIndicator/>{children}</span>
}
