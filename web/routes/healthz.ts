import { createFileRoute } from '@tanstack/react-router'
import { proxy } from '../lib/proxy.server'
export const Route=createFileRoute('/healthz')({server:{handlers:{GET:proxy}}})
