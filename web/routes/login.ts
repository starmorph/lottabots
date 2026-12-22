import { createFileRoute } from '@tanstack/react-router'
import { proxy } from '../lib/proxy.server'
export const Route=createFileRoute('/login')({server:{handlers:{POST:proxy}}})
