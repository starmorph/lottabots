import {
  ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Camera, Check, ChevronDown, CircleAlert, Copy,
  Download, Ellipsis, Expand, Eye, FileText, LayoutGrid, Menu, Monitor,
  LogOut, UsersRound, Clock3, Moon, PanelRight, Paperclip, Pause, Plug, Plus, Search, Settings2,
  Square, Sun, Type, UserRound, X, SmilePlus, Reply, Share,
} from 'lucide-react'

const icons = {
  apps: LayoutGrid, arrow: ArrowRight, back: ArrowLeft, attach: Paperclip, camera: Camera,
  check: Check, close: X, copy: Copy, down: ArrowDown, chevron: ChevronDown,
  download: Download, error: CircleAlert, expand: Expand, eye: Eye,
  file: FileText, menu: Menu, more: Ellipsis, moon: Moon, panel: PanelRight,
  pause: Pause, plug: Plug, plus: Plus, screen: Monitor, search: Search,
  send: ArrowUp, settings: Settings2, share: Share, stop: Square, sun: Sun, type: Type,
  reaction: SmilePlus, reply: Reply, user: UserRound, logout: LogOut, handoff: UsersRound, clock: Clock3,
} as const

export type IconName = keyof typeof icons

/** Decorative icons share one library and weight; the enclosing control owns its label. */
export function Icon({name,size=18}:{name:IconName;size?:number}) {
  const Component = icons[name]
  return <Component size={size} fill={name==='stop'?'currentColor':'none'} strokeWidth={name==='stop'?0:1.75} aria-hidden="true" focusable="false" />
}
